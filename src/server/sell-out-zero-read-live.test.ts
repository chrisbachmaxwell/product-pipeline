/**
 * Incident #266 regression (L146): a sold-out item whose LIVE eBay listing
 * already reads available quantity 0 must still be ENDED by the
 * --end-at-zero sweep.
 *
 * Before the fix the alignment manifest compared eBay's quantity read ("0")
 * with Shopify's ("0"), denied PLAN_NO_DRIFT, and the sweep counted the row
 * as skippedNoDrift on every pass: no END dispatch, no ledger row, no skip
 * code in the "[Inventory Alignment]" summary, and a quantity belief of 0
 * that then kept the row out of every suspected-only sweep. eBay reports 0
 * on listings that stay buyable (L64), so the sell-out action is END
 * whatever the quantity read says.
 *
 * Everything runs against a real on-disk migration store, a real belief
 * store, and the real bounded Trading adapter over a captured, network-free
 * transport.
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
import { deriveAlignmentManifest } from '../price-inventory-admin/manifest.js';
import { createTradingAlignDispatchAdapter } from '../price-inventory-admin/trading-dispatch-adapter.js';
import { buildPriceInventoryAdminProgram } from '../price-inventory-admin/program.js';
import type { PriceInventoryDispatchAdapter } from '../price-inventory-admin/dispatch-adapter.js';
import { openQuantityBeliefStore } from '../price-inventory-admin/quantity-beliefs.js';
import { deriveListingDraftBasis } from './listing-draft-service.js';
import type { ListingWorkspaceDto } from './listing-workspace-reader.js';
import type { LiveListingCatalogSnapshot } from './live-listing-catalog.js';

const MIGRATION_SCOPE: IntegrationScope = {
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
};
const CATALOG_ID = 'shopify-variant:gid://shopify/ProductVariant/55396000777777';
const VARIANT_GID = 'gid://shopify/ProductVariant/55396000777777';
const PRODUCT_GID = 'gid://shopify/Product/10310708333333';
const SKU = 'ZERO-READ-U515';
const LISTING_ID = '146052671888';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** One live legacy Trading-managed listing (no Inventory item, no Offer). */
function tradingWorkspace(
  shopifyAvailable: number | null,
  ebayAvailable: number,
  ebayActive = true,
): ListingWorkspaceDto {
  return {
    schemaVersion: 1,
    evidence: {
      catalogObservedAtUtc: '2026-10-09T02:59:00.000Z',
      detailObservedAtUtc: '2026-10-09T03:00:01.000Z',
      freshness: 'live', backgroundRefreshSeconds: 60,
      remoteReadPerformed: true, externalWritesPerformed: 0,
    },
    catalog: {
      id: CATALOG_ID,
      shopify: {
        productId: PRODUCT_GID, variantId: VARIANT_GID, sku: SKU, title: 'Used book',
        variantTitle: 'Default', productStatus: 'ARCHIVED', primaryImageUrl: null,
        imageCount: 1, available: shopifyAvailable,
        price: { amount: '349.95', currency: 'USD' },
      },
      ebay: {
        sku: SKU, state: 'active', listingId: LISTING_ID, offerId: null,
        url: `https://www.ebay.com/itm/${LISTING_ID}`,
        activeMatchCount: 1, inventoryItemCount: 0,
        offerCount: 0, unpublishedArtifactCount: 0,
      },
      lifecycleStatus: 'active',
      lastVerifiedAtUtc: '2026-10-09T02:59:00.000Z',
      audit: { verified: true, evidenceState: 'live_verified', unresolvedCount: 0,
        attentionReasons: [], recoverySupported: false, currentRemoteStateVerified: true },
    },
    mapping: {
      state: 'mapped', joinKey: 'exact_raw_sku',
      shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID,
      inventorySku: SKU, offerId: null, listingId: LISTING_ID,
      managementModel: 'legacy_trading',
      ownership: { listing: 'unverified', mapping: 'unverified',
        price: 'marketplace_connect', inventory: 'marketplace_connect' },
      editMode: 'read_only',
    },
    ebayDetail: {
      schemaVersion: 1,
      evidence: { source: 'ebay-trading-get-item',
        observedAtUtc: '2026-10-09T03:00:01.000Z', complete: true,
        remoteReadPerformed: true, externalWritesPerformed: 0, requestCount: 2 },
      identity: { sellerId: 'usedcameragear', marketplaceId: 'EBAY_US', mappingState: 'mapped',
        shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID, sku: SKU,
        listingId: LISTING_ID,
        publicListingUrl: `https://www.ebay.com/itm/${LISTING_ID}`, offerId: null },
      actual: {
        lifecycle: { status: ebayActive ? 'ACTIVE' : 'COMPLETED', active: ebayActive,
          format: 'FIXED_PRICE', duration: 'GTC', startAtUtc: null, endAtUtc: null },
        content: { title: 'Used book', descriptionHtml: '<p>Used</p>',
          imageUrls: ['https://i.ebayimg.com/images/g/xyz/s-l1600.jpg'] },
        category: { primary: { id: '3323', name: 'Lenses' }, secondary: null, storeCategories: [] },
        condition: { id: '3000', name: 'Used', description: 'Excellent', descriptors: [] },
        aspects: { Brand: ['Canon'] },
        identifiers: { brand: 'Canon', mpn: null, upc: [], ean: [], isbn: [], epid: null },
        commerce: { price: { value: '349.95', currency: 'USD' }, totalQuantity: 1,
          soldQuantity: 0, availableQuantity: ebayAvailable,
          availableQuantityBasis: 'reported', bestOfferEnabled: false },
        policies: { fulfillmentPolicyId: '6055555000', paymentPolicyId: '6066666000',
          returnPolicyId: '6077777000', paymentMethods: [], shippingType: null,
          domesticServices: [], internationalServices: [], returnsAccepted: true,
          returnPeriod: null, returnShippingCostPayer: null },
        location: { publicLocation: 'Utah', countryCode: 'US' },
      },
      management: { model: 'legacy_trading', controlApi: 'trading', joinKey: 'exact_raw_sku',
        exactBindings: { seller: true, listing: true, sku: true, inventoryItem: false,
          offer: false, offerToListing: false }, lifecycleAligned: true,
        inventoryItem: null, offer: null },
    },
  };
}

function noDriftCode(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function sweepHarness(options: { endAtZero: boolean; suspectedOnly?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sell-out-zero-read-'));
  fs.chmodSync(root, 0o700);
  roots.push(root);
  const migrationStore = path.join(root, 'migration-state.sqlite');
  const beliefStore = path.join(root, 'quantity-beliefs.sqlite');
  createMigrationStore({
    databasePath: migrationStore,
    scope: MIGRATION_SCOPE,
    createdAtUtc: '2026-08-01T00:00:00.000Z',
  }).close();
  // The stale belief the pre-fix sweep left behind: "eBay agreed at 0".
  const seeded = openQuantityBeliefStore(beliefStore);
  seeded.record({
    sku: SKU, listingId: LISTING_ID, quantity: 0,
    source: 'observed_no_drift', observedAtUtc: '2026-12-01T16:00:00.000Z',
  });
  seeded.close();

  let current = tradingWorkspace(0, 0);
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const callName = (init?.headers as Record<string, string>)['X-EBAY-API-CALL-NAME'] ?? '';
    calls.push(callName);
    if (callName === 'EndFixedPriceItem') current = tradingWorkspace(0, 0, false);
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><${callName}Response xmlns="urn:ebay:apis:eBLBaseComponents">`
      + `<Ack>Success</Ack></${callName}Response>`,
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    );
  };
  const unexpected = async (): Promise<never> => {
    throw new Error('inventory adapter must not be called for a trading target');
  };
  const inventoryAdapter: PriceInventoryDispatchAdapter = Object.freeze({
    updateOfferPrice: unexpected,
    updateOfferQuantity: unexpected,
    withdrawOffer: unexpected,
    getOfferBySku: async () => null,
    publishOffer: unexpected,
  });
  const stdout: string[] = [];
  const run = async (argv: string[]): Promise<void> => {
    await buildPriceInventoryAdminProgram({
      readWorkspace: async () => current,
      createAdapter: () => inventoryAdapter,
      createTradingAdapter: () => createTradingAlignDispatchAdapter({
        fetchImpl: fakeFetch,
        getAccessToken: async () => 'test-iaf-token',
      }),
      getSnapshot: async () =>
        ({ rows: [current.catalog] }) as unknown as LiveListingCatalogSnapshot,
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
    '--belief-store', beliefStore,
    ...(options.suspectedOnly ? ['--suspected-only'] : []),
    ...(options.endAtZero ? ['--end-at-zero'] : []),
  ]);
  const summary = JSON.parse(stdout.at(-1)!) as Record<string, unknown>;
  const beliefs = openQuantityBeliefStore(beliefStore);
  const ended = beliefs.endedFor(SKU);
  beliefs.close();
  return { summary, calls, ended };
}

describe('sell-out guard on a live listing whose eBay quantity already reads 0 (incidents #266 and #280, L146)', () => {
  it('plans an END only for the exact sold-out, live, reads-zero shape', () => {
    const live = deriveListingDraftBasis(tradingWorkspace(0, 0));
    expect(live.source.quantity).toBe('0');
    expect(live.observed.quantity).toBe('0');
    // The one-action plan/dispatch ceremony keeps the strict no-drift rule.
    expect(noDriftCode(() => deriveAlignmentManifest({ basis: live, field: 'quantity' })))
      .toBe('PLAN_NO_DRIFT');
    // The --end-at-zero sweep treats it as sell-out drift: before 0, after 0.
    const end = deriveAlignmentManifest({ basis: live, field: 'quantity', sellOutEnd: true });
    expect(end.manifest).toMatchObject({ before: '0', after: '0', field: 'quantity' });

    // Narrowness: equal NON-zero stock is still no drift, and price never relaxes.
    const inStock = deriveListingDraftBasis(tradingWorkspace(2, 2));
    expect(noDriftCode(() => deriveAlignmentManifest({
      basis: inStock, field: 'quantity', sellOutEnd: true,
    }))).toBe('PLAN_NO_DRIFT');
    expect(noDriftCode(() => deriveAlignmentManifest({
      basis: live, field: 'price', sellOutEnd: true,
    }))).toBe('PLAN_NO_DRIFT');
    // Uncounted Shopify stock is never a sell-out.
    expect(() => deriveAlignmentManifest({
      basis: deriveListingDraftBasis(tradingWorkspace(null, 0)),
      field: 'quantity', sellOutEnd: true,
    })).toThrow();
  });

  it('the --end-at-zero sweep ENDS the live listing instead of counting it no-drift', async () => {
    const { summary, calls, ended } = await sweepHarness({ endAtZero: true });
    expect(summary).toMatchObject({ status: 'swept', aligned: 1, failed: 0, skippedNoDrift: 0 });
    expect((summary.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      sku: SKU,
      dispatchMode: 'ended_at_zero',
      resolution: 'resolved_existing',
      providerDispatchReported: true,
    });
    expect(calls).toEqual(['EndFixedPriceItem']);
    // Restock can relist it automatically.
    expect(ended).toMatchObject({ sku: SKU, listingId: LISTING_ID });
  });

  it('a stale belief of 0 does not hide the row from a suspected-only --end-at-zero sweep', async () => {
    const { summary, calls } = await sweepHarness({ endAtZero: true, suspectedOnly: true });
    expect(summary).toMatchObject({ candidates: 1, aligned: 1, failed: 0 });
    expect(calls).toEqual(['EndFixedPriceItem']);
  });

  it('without --end-at-zero the sweep still writes nothing for an aligned zero', async () => {
    const { summary, calls, ended } = await sweepHarness({ endAtZero: false });
    expect(summary).toMatchObject({ aligned: 0, failed: 0, skippedNoDrift: 1 });
    expect(calls).toEqual([]);
    expect(ended).toBeNull();
  });
});
