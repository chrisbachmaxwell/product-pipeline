/**
 * Incident #286 regression (L147): OVERSELL_EXPOSURE for ONABIGSUR-U001.
 * Shopify was at 0 and eBay listing 147729460856 was still in the active
 * census. The catalog row was 'active', so the --end-at-zero sweep selected
 * it, but nothing ended the listing.
 *
 * An out-of-stock eBay listing stays live (and in the active census) at
 * available quantity 0. The sweep planned quantity alignment, saw eBay 0 =
 * Shopify 0, and skipped the row as PLAN_NO_DRIFT. No per-SKU code was
 * logged, and the next fast sweep skipped the row on a remembered 0 belief.
 * An Inventory-model listing in the same state was also refused earlier
 * (LISTING_DRAFT_UNAVAILABLE): its exact offer reports OUT_OF_STOCK while
 * Trading reports the listing active, so `lifecycleAligned` is false.
 *
 * The sell-out policy is END for a live listing (L64). eBay already showing
 * 0 is not "aligned" while the listing is still live.
 *
 * The catalog runs for real. Its row drives the real sweep, draft-basis gate
 * and manifest against a real on-disk migration store. The Trading adapter
 * runs over a network-free transport. No provider calls.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMigrationStore,
  deriveScopeKey,
  type IntegrationScope,
} from '../migration-store/index.js';
import { LISTING_DRAFT_SCOPE } from '../listing-control-config.js';
import { createTradingAlignDispatchAdapter } from '../price-inventory-admin/trading-dispatch-adapter.js';
import { buildPriceInventoryAdminProgram } from '../price-inventory-admin/program.js';
import type { PriceInventoryDispatchAdapter } from '../price-inventory-admin/dispatch-adapter.js';
import { openQuantityBeliefStore } from '../price-inventory-admin/quantity-beliefs.js';
import type { ListingWorkspaceDto } from './listing-workspace-reader.js';
import {
  buildLiveListingCatalogSnapshot,
  type CapturedEbayInventoryItem,
  type CapturedEbayOffer,
  type CapturedShopifyVariant,
  type LiveListingCatalogRow,
  type LiveListingCatalogSnapshot,
} from './live-listing-catalog.js';

const MIGRATION_SCOPE: IntegrationScope = {
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
};
const SKU = 'ONABIGSUR-U001';
const LISTING_ID = '147729460856';
const OFFER_ID = '9911223344';
const OBSERVED = '2026-12-14T18:00:00.000Z';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sell-out-oos-'));
  fs.chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

function variant(overrides: Partial<CapturedShopifyVariant> = {}): CapturedShopifyVariant {
  return {
    productId: 'gid://shopify/Product/10310708221',
    variantId: 'gid://shopify/ProductVariant/55396000881',
    sku: SKU,
    title: 'Used Camera Lens *USED*',
    variantTitle: 'Default Title',
    productStatus: 'ACTIVE',
    productTags: [],
    primaryImageUrl: null,
    imageCount: 1,
    available: 0,
    price: { amount: '499.00', currency: 'USD' },
    ...overrides,
  };
}

const outOfStockOffer: CapturedEbayOffer = {
  offerId: OFFER_ID, sku: SKU, status: 'PUBLISHED',
  listingId: LISTING_ID, listingStatus: 'OUT_OF_STOCK',
};

function catalog(
  shopify: CapturedShopifyVariant,
  ebayInventoryItems: CapturedEbayInventoryItem[] = [],
  ebayOffers: CapturedEbayOffer[] = [],
): LiveListingCatalogSnapshot {
  const variants = [shopify];
  return buildLiveListingCatalogSnapshot({
    observedAtUtc: OBSERVED,
    shopifyVariants: variants,
    ebayActiveListings: [{ listingId: LISTING_ID, sku: SKU }],
    ebayInventoryItems,
    ebayOffers,
    coverage: {
      shopify: {
        source: 'shopify-admin-graphql',
        storeDomain: 'usedcameragear.myshopify.com',
        shopId: 'gid://shopify/Shop/86254518563',
        observedAtUtc: OBSERVED,
        paginationComplete: true,
        variantPageCount: 1,
        totalVariantsCaptured: 1,
        positiveStockVariants: shopify.available !== null && shopify.available > 0 ? 1 : 0,
        excludedZeroInventory: shopify.available !== null && shopify.available <= 0 ? 1 : 0,
        excludedUnknownInventory: shopify.available === null ? 1 : 0,
        productStatusCounts: { ACTIVE: 1 },
      },
      ebay: {
        source: 'ebay-trading-api+ebay-inventory-api',
        marketplaceId: 'EBAY_US',
        sellerAccountVerified: true,
        observedAtUtc: OBSERVED,
        trading: { paginationComplete: true, pageCount: 1, activeListingCount: 1 },
        inventory: {
          inventoryItemsComplete: true, inventoryItemPageCount: 1,
          inventoryItemCount: ebayInventoryItems.length,
          offersComplete: true, offerPageCount: ebayOffers.length > 0 ? 1 : 0,
          offerCount: ebayOffers.length,
          unpublishedArtifactsChecked: true,
        },
      },
    },
  });
}

function joinedRow(snapshot: LiveListingCatalogSnapshot): LiveListingCatalogRow {
  const rows = snapshot.rows.filter((row) => row.ebay.listingId === LISTING_ID);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

type EbayState = Readonly<{
  live: boolean;
  /** eBay's available quantity on the live listing (0 = out of stock). */
  available: number;
  /** Offer listingStatus for the inventory model; null = Trading model. */
  offerListingStatus: string | null;
}>;

/** The workspace the sweep reads for one catalog row, from eBay state. */
function workspaceFor(row: LiveListingCatalogRow, ebay: EbayState): ListingWorkspaceDto {
  const shopify = row.shopify!;
  const inventoryModel = row.ebay.offerId !== null;
  const offer = inventoryModel ? {
    offerId: OFFER_ID, sku: SKU, marketplaceId: 'EBAY_US',
    status: ebay.live ? 'PUBLISHED' : 'UNPUBLISHED',
    listingStatus: ebay.live ? ebay.offerListingStatus ?? 'ACTIVE' : 'ENDED',
    listingOnHold: false, soldQuantity: 1, format: 'FIXED_PRICE', duration: 'GTC',
    descriptionHtml: null, primaryCategoryId: '3323', secondaryCategoryId: null,
    storeCategoryNames: [], price: { value: '499.00', currency: 'USD' },
    availableQuantity: ebay.available, quantityLimitPerBuyer: null, bestOfferEnabled: false,
    autoAcceptPrice: null, autoDeclinePrice: null,
    fulfillmentPolicyId: '6055555000', paymentPolicyId: '6066666000',
    returnPolicyId: '6077777000', merchantLocationKey: 'warehouse-1',
    includeCatalogProductDetails: null,
  } : null;
  const offerActive = offer !== null
    && offer.status === 'PUBLISHED' && offer.listingStatus === 'ACTIVE';
  return {
    schemaVersion: 1,
    evidence: {
      catalogObservedAtUtc: OBSERVED,
      detailObservedAtUtc: '2026-12-14T18:00:01.000Z',
      freshness: 'live', backgroundRefreshSeconds: 60,
      remoteReadPerformed: true, externalWritesPerformed: 0,
    },
    catalog: row as unknown as ListingWorkspaceDto['catalog'],
    mapping: {
      state: 'mapped', joinKey: 'exact_raw_sku',
      shopifyProductId: shopify.productId, shopifyVariantId: shopify.variantId,
      inventorySku: SKU, offerId: row.ebay.offerId, listingId: LISTING_ID,
      managementModel: inventoryModel ? 'inventory_offer' : 'legacy_trading',
      ownership: { listing: 'unverified', mapping: 'unverified',
        price: 'marketplace_connect', inventory: 'marketplace_connect' },
      editMode: 'read_only',
    },
    ebayDetail: {
      schemaVersion: 1,
      evidence: {
        source: inventoryModel ? 'ebay-trading-get-item+ebay-inventory-detail' : 'ebay-trading-get-item',
        observedAtUtc: '2026-12-14T18:00:01.000Z', complete: true,
        remoteReadPerformed: true, externalWritesPerformed: 0,
        requestCount: inventoryModel ? 4 : 2,
      },
      identity: { sellerId: 'usedcameragear', marketplaceId: 'EBAY_US', mappingState: 'mapped',
        shopifyProductId: shopify.productId, shopifyVariantId: shopify.variantId, sku: SKU,
        listingId: LISTING_ID,
        publicListingUrl: `https://www.ebay.com/itm/${LISTING_ID}`,
        offerId: row.ebay.offerId },
      actual: {
        lifecycle: { status: ebay.live ? 'ACTIVE' : 'COMPLETED', active: ebay.live,
          format: 'FIXED_PRICE', duration: 'GTC', startAtUtc: null, endAtUtc: null },
        content: { title: shopify.title, descriptionHtml: '<p>Used</p>',
          imageUrls: ['https://i.ebayimg.com/images/g/xyz/s-l1600.jpg'] },
        category: { primary: { id: '3323', name: 'Lenses' }, secondary: null,
          storeCategories: [] },
        condition: { id: '3000', name: 'Used', description: 'Excellent', descriptors: [] },
        aspects: { Brand: ['Canon'] },
        identifiers: { brand: 'Canon', mpn: null, upc: [], ean: [], isbn: [], epid: null },
        commerce: { price: { value: '499.00', currency: 'USD' }, totalQuantity: 1,
          soldQuantity: 1 - ebay.available, availableQuantity: ebay.available,
          availableQuantityBasis: 'total_minus_sold', bestOfferEnabled: false },
        policies: { fulfillmentPolicyId: '6055555000', paymentPolicyId: '6066666000',
          returnPolicyId: '6077777000', paymentMethods: [], shippingType: null,
          domesticServices: [], internationalServices: [], returnsAccepted: true,
          returnPeriod: null, returnShippingCostPayer: null },
        location: { publicLocation: 'Utah', countryCode: 'US' },
      },
      management: inventoryModel ? {
        model: 'inventory_offer', controlApi: 'inventory', joinKey: 'exact_raw_sku',
        exactBindings: { seller: true, listing: true, sku: true, inventoryItem: true,
          offer: true, offerToListing: true },
        lifecycleAligned: ebay.live === offerActive,
        inventoryItem: { sku: SKU },
        offer,
      } : {
        model: 'legacy_trading', controlApi: 'trading', joinKey: 'exact_raw_sku',
        exactBindings: { seller: true, listing: true, sku: true, inventoryItem: false,
          offer: false, offerToListing: false }, lifecycleAligned: true,
        inventoryItem: null, offer: null,
      },
    },
  } as unknown as ListingWorkspaceDto;
}

/** One --end-at-zero sweep over `snapshot`; returns the summary and eBay calls. */
async function sweep(
  snapshot: LiveListingCatalogSnapshot,
  initial: EbayState,
  options: { endAtZero?: boolean; rememberedQuantity?: number } = {},
): Promise<{ summary: Record<string, unknown>; calls: string[] }> {
  const root = tempRoot();
  const migrationStore = path.join(root, 'migration-state.sqlite');
  createMigrationStore({
    databasePath: migrationStore,
    scope: MIGRATION_SCOPE,
    createdAtUtc: '2026-08-01T00:00:00.000Z',
  }).close();
  let beliefStore: string | null = null;
  if (options.rememberedQuantity !== undefined) {
    beliefStore = path.join(root, 'beliefs.sqlite');
    const beliefs = openQuantityBeliefStore(beliefStore);
    beliefs.record({
      sku: SKU, listingId: LISTING_ID, quantity: options.rememberedQuantity,
      source: 'observed_no_drift', observedAtUtc: OBSERVED,
    });
    beliefs.close();
  }

  let ebay = initial;
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const callName = (init?.headers as Record<string, string>)['X-EBAY-API-CALL-NAME'] ?? '';
    calls.push(callName);
    if (callName === 'EndFixedPriceItem') ebay = { ...ebay, live: false };
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><${callName}Response xmlns="urn:ebay:apis:eBLBaseComponents">`
      + `<Ack>Success</Ack></${callName}Response>`,
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    );
  };
  const unexpected = (name: string) => async (): Promise<never> => {
    calls.push(`unexpected:${name}`);
    throw new Error(`${name} must not be called`);
  };
  const inventoryAdapter: PriceInventoryDispatchAdapter = Object.freeze({
    updateOfferPrice: unexpected('updateOfferPrice'),
    updateOfferQuantity: unexpected('updateOfferQuantity'),
    withdrawOffer: async (input: { sku: string; offerId: string }) => {
      calls.push(`withdrawOffer:${input.sku}:${input.offerId}`);
      ebay = { ...ebay, live: false };
    },
    getOfferBySku: async () => null,
    publishOffer: unexpected('publishOffer'),
  });
  const stdout: string[] = [];
  const run = async (argv: string[]): Promise<void> => {
    await buildPriceInventoryAdminProgram({
      readWorkspace: async (catalogId) => {
        const row = snapshot.rows.find((candidate) => candidate.id === catalogId)!;
        return workspaceFor(row, ebay);
      },
      createAdapter: () => inventoryAdapter,
      createTradingAdapter: () => createTradingAlignDispatchAdapter({
        fetchImpl: fakeFetch,
        getAccessToken: async () => 'test-iaf-token',
      }),
      getSnapshot: async () => snapshot,
      io: { stdout: (line) => stdout.push(line), stderr: () => {}, setExitCode: () => {} },
    }).parseAsync(argv, { from: 'user' });
  };

  await run(['establish-ownership',
    '--migration-store', migrationStore,
    '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
    '--responsibility', 'inventory',
    '--baseline-evidence', `sha256:${'a'.repeat(64)}`,
    '--mc-disabled-evidence', `sha256:${'b'.repeat(64)}`,
  ]);
  await run(['align-sweep',
    '--migration-store', migrationStore,
    '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
    '--field', 'quantity',
    '--confirm-sweep',
    ...(options.endAtZero === false ? [] : ['--end-at-zero']),
    ...(beliefStore !== null ? ['--belief-store', beliefStore, '--suspected-only'] : []),
  ]);
  return { summary: JSON.parse(stdout.at(-1)!) as Record<string, unknown>, calls };
}

const OUT_OF_STOCK_TRADING: EbayState = { live: true, available: 0, offerListingStatus: null };
const OUT_OF_STOCK_INVENTORY: EbayState = {
  live: true, available: 0, offerListingStatus: 'OUT_OF_STOCK',
};

describe('sell-out guard on a live listing eBay already reports at 0 (incident #286, L147)', () => {
  it('ENDS a live Trading listing whose eBay available quantity is already 0', async () => {
    const snapshot = catalog(variant());
    expect(joinedRow(snapshot)).toMatchObject({ lifecycleStatus: 'active' });
    const { summary, calls } = await sweep(snapshot, OUT_OF_STOCK_TRADING);
    expect(summary).toMatchObject({ status: 'swept', aligned: 1, failed: 0, skippedNoDrift: 0 });
    expect((summary.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      sku: SKU,
      dispatchMode: 'ended_at_zero',
      resolution: 'resolved_existing',
      providerDispatchReported: true,
    });
    expect(calls).toEqual(['EndFixedPriceItem']);
  });

  it('a remembered eBay quantity of 0 never hides the live sold-out listing', async () => {
    const { summary, calls } = await sweep(catalog(variant()), OUT_OF_STOCK_TRADING, {
      rememberedQuantity: 0,
    });
    expect(summary).toMatchObject({ mode: 'suspected-only', candidates: 1, aligned: 1 });
    expect(calls).toEqual(['EndFixedPriceItem']);
  });

  it('WITHDRAWS the exact offer of a live Inventory listing reported OUT_OF_STOCK', async () => {
    const snapshot = catalog(variant(), [{ sku: SKU }], [outOfStockOffer]);
    const row = joinedRow(snapshot);
    expect(row).toMatchObject({ lifecycleStatus: 'active' });
    expect(row.ebay.offerId).toBe(OFFER_ID);
    const { summary, calls } = await sweep(snapshot, OUT_OF_STOCK_INVENTORY);
    expect(summary).toMatchObject({ status: 'swept', aligned: 1, failed: 0 });
    expect((summary.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      sku: SKU,
      dispatchMode: 'ended_at_zero',
      resolution: 'resolved_existing',
    });
    expect(calls).toEqual([`withdrawOffer:${SKU}:${OFFER_ID}`]);
  });

  it('without --end-at-zero, eBay at 0 stays no-drift and nothing is written', async () => {
    const { summary, calls } = await sweep(catalog(variant()), OUT_OF_STOCK_TRADING, {
      endAtZero: false,
    });
    expect(summary).toMatchObject({ aligned: 0, skippedNoDrift: 1, failed: 0 });
    expect(calls).toEqual([]);
  });

  it('an already-ended listing at 0 is no drift, never a second END', async () => {
    const { summary, calls } = await sweep(catalog(variant()), {
      live: false, available: 0, offerListingStatus: null,
    });
    expect(summary).toMatchObject({ aligned: 0, skippedNoDrift: 1, failed: 0 });
    expect(calls).toEqual([]);
  });

  it('a STOCKED row is never ended, and an out-of-stock offer still fails closed for it', async () => {
    const tradingStocked = await sweep(catalog(variant({ available: 1 })), {
      live: true, available: 1, offerListingStatus: null,
    });
    expect(tradingStocked.calls).toEqual([]);
    expect(tradingStocked.summary).toMatchObject({ aligned: 0, skippedNoDrift: 1 });

    // With stock the artifact flag stands, so the row is not even swept.
    const inventoryStocked = catalog(variant({ available: 1 }), [{ sku: SKU }], [outOfStockOffer]);
    expect(joinedRow(inventoryStocked).lifecycleStatus).toBe('attention');
    const { calls } = await sweep(inventoryStocked, { ...OUT_OF_STOCK_INVENTORY, available: 1 });
    expect(calls).toEqual([]);
  });

  it('an Inventory offer on hold still fails closed', async () => {
    const snapshot = catalog(variant(), [{ sku: SKU }], [outOfStockOffer]);
    const row = joinedRow(snapshot);
    const held = workspaceFor(row, OUT_OF_STOCK_INVENTORY);
    (held.ebayDetail!.management.offer as { listingOnHold: boolean | null }).listingOnHold = true;
    const { deriveListingDraftBasis } = await import('./listing-draft-service.js');
    expect(() => deriveListingDraftBasis(held)).toThrow();
    expect(() => deriveListingDraftBasis(workspaceFor(row, OUT_OF_STOCK_INVENTORY))).not.toThrow();
  });
});
