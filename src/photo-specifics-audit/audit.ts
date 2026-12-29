/** Preview only. The audit accepts observations and has no save, dispatch or repair operation. */
import { preparePhotoSpecifics, checkedGtin, type PhotoInput } from '../server/photo-specifics.js';
import { parseEbayCategorySchema } from '../server/ebay-category-aspects.js';
import type { EbayCategorySchema } from '../server/filter-category-aspects.js';
import type { EnrichedListingDetail, ListingIdentifiers } from '../server/enriched-listing-detail.js';
import type { ShopifyProductContent } from '../server/shopify-product-content.js';
import type { LiveListingCatalogRow, LiveListingCatalogSnapshot } from '../server/live-listing-catalog.js';
import { MAX_LIVE_LISTING_SNAPSHOT_AGE_MS } from '../server/live-listing-catalog.js';
import { LISTING_DRAFT_SCOPE } from '../listing-control-config.js';

export const validSku = (s: unknown): s is string => typeof s === 'string' && s.trim() === s
  && /^[A-Za-z0-9][A-Za-z0-9 ._+/-]{0,127}$/u.test(s);
const validId = (s: unknown): s is string => typeof s === 'string' && /^[1-9][0-9]{0,18}$/u.test(s);
const denied = (sku: string, listingId: string | null, reason: string) => ({
  sku, listingId, status: 'review', additions: {}, review: [reason],
});

type Observation = PhotoInput & {
  listingId: string;
  identifiers?: Partial<ListingIdentifiers>;
  inventoryIdentifiers?: Partial<ListingIdentifiers>;
  inventoryAspects?: PhotoInput['existing'];
};

function identifiersAgree(row: Observation) {
  const parts = [row.identifiers, row.inventoryIdentifiers];
  const gtin = checkedGtin(row.upc);
  const fold = (x: string) => x.trim().toLowerCase();
  const mpn = (x: string) => fold(x).replace(/-(?:ob|disp)$/u, '');
  if (parts[0]?.epid && parts[1]?.epid && parts[0].epid !== parts[1].epid) return false;
  for (const ids of parts) {
    if (!ids) continue;
    if (ids.brand && (!row.brand || fold(ids.brand) !== fold(row.brand))) return false;
    if (ids.mpn && (!row.mpn || mpn(ids.mpn) !== mpn(row.mpn))) return false;
    for (const code of [...(ids.upc ?? []), ...(ids.ean ?? [])]) {
      if (!gtin || gtin !== checkedGtin(code)) return false;
    }
  }
  return true;
}

function preview(row: Observation, schema: EbayCategorySchema) {
  const { sku, listingId, categoryId } = row;
  if (!identifiersAgree(row)) return denied(sku, listingId, 'Check the eBay product identifiers against Shopify.');
  // GetItem shows what is on the listing. An Inventory-only value must not
  // be overwritten just because the buyer-visible aspect is absent.
  const existing = new Map(Object.entries(row.existing).map(([k, values]) => [k.toLowerCase(), values]));
  for (const [name, values] of Object.entries(row.inventoryAspects ?? {})) {
    const visible = existing.get(name.toLowerCase());
    if (!visible || visible.length !== values.length || !values.every(v => visible.includes(v))) {
      return denied(sku, listingId, 'Compare the saved inventory specifics with the visible eBay listing.');
    }
  }
  const { modelId, additions, review, notes } = preparePhotoSpecifics(row, schema);
  const blocked = review.length > 0;
  // Project a small report. Never emit listing titles, HTML, existing
  // values, provider responses, customer information or credentials.
  return {
    sku, listingId, categoryId, modelId,
    status: blocked ? 'review' : Object.keys(additions).length ? 'suggestions' : notes.length ? 'review' : 'no-additions',
    additions: blocked ? {} : additions, review, notes,
  };
}

export function auditSnapshot(snapshot: unknown) {
  const rows = (snapshot as { rows?: (Observation & { taxonomy: unknown })[] } | null)?.rows;
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error('Invalid snapshot');
  const skus = new Set<string>();
  const ids = new Set<string>();
  return rows.map(row => {
    if (!validSku(row.sku) || !validId(row.listingId) || skus.has(row.sku) || ids.has(row.listingId)
      || typeof row.categoryId !== 'string' || !/^[1-9][0-9]{0,9}$/u.test(row.categoryId)
      || typeof row.title !== 'string' || !row.title.trim() || row.title.length > 512
      || ![row.brand, row.mpn, row.upc, row.descriptionHtml].every(v => v === null || typeof v === 'string')
      || !row.existing || typeof row.existing !== 'object' || Array.isArray(row.existing)
      || Object.values(row.existing).some(v => !Array.isArray(v) || v.some(x => typeof x !== 'string'))) {
      throw new Error('Invalid snapshot row');
    }
    skus.add(row.sku);
    ids.add(row.listingId);
    return preview(row, parseEbayCategorySchema(row.categoryId, row.taxonomy));
  });
}

export type Readers = {
  catalog: () => Promise<LiveListingCatalogSnapshot>;
  details: (row: LiveListingCatalogRow) => Promise<{ shopify: ShopifyProductContent; ebay: EnrichedListingDetail }>;
  taxonomy: (categoryId: string) => Promise<EbayCategorySchema>;
  pause: () => Promise<void>;
};

function eligibleRow(snapshot: LiveListingCatalogSnapshot, sku: string) {
  const { shopify, ebay } = snapshot.coverage;
  const fresh = (stamp: string) => {
    const age = Date.now() - Date.parse(stamp);
    return age >= 0 && age <= MAX_LIVE_LISTING_SNAPSHOT_AGE_MS;
  };
  const matches = snapshot.rows.filter(r => r.shopify?.sku === sku || r.ebay.sku === sku);
  const row = matches[0];
  if (!shopify.paginationComplete || shopify.storeDomain !== LISTING_DRAFT_SCOPE.shopifyStoreDomain
    || !ebay.sellerAccountVerified || ebay.marketplaceId !== LISTING_DRAFT_SCOPE.ebayMarketplaceId
    || !ebay.trading.paginationComplete || !ebay.inventory.inventoryItemsComplete || !ebay.inventory.offersComplete
    || !ebay.inventory.unpublishedArtifactsChecked || !fresh(shopify.observedAtUtc) || !fresh(ebay.observedAtUtc)
    || !fresh(snapshot.observedAtUtc) || matches.length !== 1 || row?.lifecycleStatus !== 'active'
    || row.shopify?.sku !== sku || row.ebay.sku !== sku || row.ebay.activeMatchCount !== 1
    || !validId(row.ebay.listingId) || row.lastVerifiedAtUtc !== snapshot.observedAtUtc || !row.audit.verified
    || !row.audit.currentRemoteStateVerified || row.audit.evidenceState !== 'live_verified'
    || row.audit.attentionReasons.length || row.ebay.unpublishedArtifactCount || row.heldFromEbay
    || row.shopify.productStatus !== 'ACTIVE' || (row.shopify.available ?? 0) <= 0) return null;
  return row;
}

export async function auditLive(skus: readonly string[], readers: Readers) {
  if (!skus.length || skus.length > 10 || !skus.every(validSku) || new Set(skus).size !== skus.length) {
    throw new Error('Specify 1 to 10 exact SKUs');
  }
  const snapshot = await readers.catalog();
  const rows = [];
  for (const sku of skus) {
    if (rows.length) await readers.pause();
    const row = eligibleRow(snapshot, sku);
    if (!row?.shopify || !row.ebay.listingId) {
      rows.push(denied(sku, null, 'No unique active listing with verified fresh Shopify and eBay evidence.'));
      continue;
    }
    const listingId = row.ebay.listingId;
    try {
      const { shopify, ebay } = await readers.details(row);
      const { actual, identity, management, evidence } = ebay;
      const categoryId = actual.category.primary.id;
      if (shopify.variantSku !== sku || !evidence.complete || !evidence.remoteReadPerformed
        || identity.sellerId !== LISTING_DRAFT_SCOPE.ebaySellerId || identity.marketplaceId !== LISTING_DRAFT_SCOPE.ebayMarketplaceId
        || identity.sku !== sku || identity.listingId !== listingId || identity.offerId !== row.ebay.offerId
        || identity.shopifyProductId !== row.shopify.productId || identity.shopifyVariantId !== row.shopify.variantId
        || !actual.lifecycle.active || !actual.content.title || !management.lifecycleAligned
        || (row.ebay.offerId !== null && (!management.exactBindings.offerToListing
          || management.offer?.primaryCategoryId !== categoryId || management.inventoryItem?.sku !== sku))) {
        rows.push(denied(sku, listingId, 'Check the current Shopify variant and eBay listing identity.'));
        continue;
      }
      rows.push(preview({
        sku, listingId, categoryId, variantSku: shopify.variantSku, title: row.shopify.title,
        brand: shopify.brand, mpn: shopify.mpn, upc: shopify.upc, descriptionHtml: shopify.descriptionHtml,
        draftTitle: actual.content.title, existing: actual.aspects, identifiers: actual.identifiers,
        inventoryIdentifiers: management.inventoryItem?.identifiers, inventoryAspects: management.inventoryItem?.aspects,
      }, await readers.taxonomy(categoryId)));
    } catch {
      rows.push(denied(sku, listingId, 'Could not verify details for this listing.'));
    }
  }
  return rows;
}
