#!/usr/bin/env node
import { readFileSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSnapshot, auditLive, validSku, type Readers } from './audit.js';

// No credential or runtime catalog access in snapshot mode. A fresh
// capture and direct GetItem reads avoid the editor's disk/TTL fallbacks.
async function liveReaders(): Promise<Readers> {
  const { captureLiveListingCatalog, getRuntimeEbayReadToken, getRuntimeShopifyReadToken } =
    await import('../server/live-listing-catalog-source.js');
  const { createShopifyProductContentReader } = await import('../server/shopify-product-content.js');
  const { createEnrichedListingDetailReader, EBAY_LISTING_DETAIL_MARKETPLACE_ID, EBAY_LISTING_DETAIL_SELLER_ID } =
    await import('../server/enriched-listing-detail.js');
  const { getEbayCategorySchema } = await import('../server/ebay-category-aspects.js');
  const readShopify = createShopifyProductContentReader({ getAccessToken: getRuntimeShopifyReadToken });
  const readEbay = createEnrichedListingDetailReader();
  return {
    catalog: captureLiveListingCatalog,
    taxonomy: getEbayCategorySchema,
    pause: () => new Promise(resolve => setTimeout(resolve, 1_000)),
    async details({ shopify, ebay }) {
      if (!shopify || !ebay.listingId) throw new Error('Missing exact listing');
      const content = await readShopify(shopify.productId, shopify.variantId);
      const detail = await readEbay({
        sellerId: EBAY_LISTING_DETAIL_SELLER_ID, marketplaceId: EBAY_LISTING_DETAIL_MARKETPLACE_ID,
        accessToken: await getRuntimeEbayReadToken(), sku: ebay.sku, listingId: ebay.listingId,
        mappingState: 'mapped', shopifyProductId: shopify.productId, shopifyVariantId: shopify.variantId,
        management: ebay.offerId === null ? { model: 'legacy_trading' } : { model: 'inventory_offer', offerId: ebay.offerId },
      });
      return { shopify: content, ebay: detail };
    },
  };
}

export async function runAudit(args: readonly string[], connect = liveReaders) {
  const header = { previewOnly: true, externalWritesPerformed: 0, apply: false };
  if (args.length === 2 && args[0] === '--snapshot' && !args[1]!.startsWith('-')) {
    const file = lstatSync(args[1]!);
    if (!file.isFile() || file.size > 32 * 1024 * 1024) throw new Error('Invalid snapshot file');
    return { ...header, mode: 'snapshot', rows: auditSnapshot(JSON.parse(readFileSync(args[1]!, 'utf8'))) };
  }
  const skus = args.filter((_, i) => i > 0 && i % 2 === 0);
  if (args[0] !== '--live' || args.length !== 1 + skus.length * 2 || !skus.length || skus.length > 10
    || args.some((arg, i) => i % 2 === 1 && arg !== '--sku') || !skus.every(validSku)
    || new Set(skus).size !== skus.length) throw new Error('Invalid audit arguments');
  return { ...header, mode: 'live', rows: await auditLive(skus, await connect()) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runAudit(process.argv.slice(2)).then(report => {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }).catch(() => {
    process.stderr.write('Audit unavailable. Use --snapshot file.json or --live --sku EXACT [--sku EXACT ...].\n');
    process.exitCode = 1;
  });
}
