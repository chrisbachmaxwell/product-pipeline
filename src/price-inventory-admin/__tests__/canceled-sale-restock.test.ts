import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LISTING_DRAFT_SCOPE } from '../../listing-control-config.js';
import { buildListingLifecycleAdminProgram } from '../../listing-lifecycle-admin/program.js';
import { createMigrationStore, deriveScopeKey, openMigrationStoreReadOnly } from '../../migration-store/index.js';
import { buildLiveListingCatalogSnapshot } from '../../server/live-listing-catalog.js';
import type { RestockApproval } from '../../shared/restock-offer.js';
import { createPriceInventoryDispatchAdapter } from '../dispatch-adapter.js';
import { buildPriceInventoryAdminProgram } from '../program.js';
import { openQuantityBeliefStore } from '../quantity-beliefs.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const scope = LISTING_DRAFT_SCOPE;
const variantId = 'gid://shopify/ProductVariant/55220011';
const target: RestockApproval = {
  catalogId: 'shopify-variant:' + variantId, sku: 'PACK-U001', offerId: '223344',
  listingId: '147000000001', status: 'UNPUBLISHED', listingStatus: 'ENDED',
  quantity: 1, price: '185.15', actorDigest: 'a'.repeat(64),
};

async function setup(opts: {
  published?: boolean;
  lifecyclePaused?: boolean;
  inventoryPaused?: boolean;
  hold?: boolean;
  delayed?: boolean;
  partialSummary?: boolean;
  providerPrice?: string;
  stale?: boolean;
  uncertain?: 'quantity' | 'after-quantity' | 'publish' | 'active';
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relist-offer-'));
  roots.push(root);
  const databasePath = path.join(root, 'state.sqlite');
  const beliefPath = path.join(root, 'belief.sqlite');
  const approved: RestockApproval = opts.published
    ? { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' } : target;
  const { sku, offerId, listingId, price } = approved;
  const newId = opts.published ? listingId : '147000000002';
  let time = Date.parse('2026-12-15T19:00:00.000Z');
  const now = () => new Date(time++);
  createMigrationStore({ databasePath, scope, createdAtUtc: now().toISOString() }).close();
  const args = ['--migration-store', databasePath, '--confirm-scope', deriveScopeKey(scope)];
  const output: Record<string, unknown>[] = [];
  const write = (s: string) => { output.push(JSON.parse(s)); };
  const io = { stdout: write, stderr: write, setExitCode: () => undefined };
  const evidence = 'sha256:' + '2'.repeat(64);
  if (!opts.inventoryPaused) {
    await buildPriceInventoryAdminProgram({ now, io }).parseAsync(['establish-ownership',
      ...args, '--responsibility', 'inventory', '--baseline-evidence', evidence,
      '--mc-disabled-evidence', 'sha256:' + '3'.repeat(64)], { from: 'user' });
    expect(output.at(-1)?.status).toBe('established');
  }
  if (!opts.lifecyclePaused) {
    await buildListingLifecycleAdminProgram({ now, io }).parseAsync(['establish-ownership',
      ...args, '--responsibility', 'listingEndRelist', '--evidence-digest', evidence], { from: 'user' });
    expect(output.at(-1)?.status).toBe('established');
  }

  const writes: string[] = [];
  let available = 0;
  let live = false;
  let waitingForQuantity = !!opts.delayed;
  let waitingForActive = !!opts.delayed;
  // Real command + provider adapter. The only eBay transport is this fixture.
  const adapter = createPriceInventoryDispatchAdapter({
    getAccessToken: async () => 'fixture',
    fetchImpl: async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      const isDetail = pathname.endsWith('/offer/' + offerId);
      if (init?.method === 'GET' && (pathname.endsWith('/offer') || isDetail)) {
        if (live && opts.uncertain === 'active') throw new Error('timeout');
        if (live && waitingForActive) {
          waitingForActive = false;
          throw new Error('readback delayed');
        }
        if (!live && available && waitingForQuantity) {
          waitingForQuantity = false;
          throw new Error('quantity delayed');
        }
        const sparse = opts.partialSummary && !isDetail;
        const offer = {
          sku, offerId, format: 'FIXED_PRICE', marketplaceId: 'EBAY_US',
          status: live ? 'PUBLISHED' : approved.status, availableQuantity: available,
          pricingSummary: sparse ? undefined : { price: { value: opts.providerPrice ?? price, currency: 'USD' } },
          listing: sparse && !live && !opts.published && !String(url).includes('marketplace_id=EBAY_US')
            ? undefined : {
            listingId: live ? newId : listingId, soldQuantity: 1,
            listingStatus: live ? 'ACTIVE' : approved.listingStatus,
          },
        };
        return Response.json(isDetail ? offer : { total: 1, size: 1, limit: 100, offers: [offer] });
      }
      if (init?.method === 'GET' && pathname.endsWith('/inventory_item/' + sku)) {
        return Response.json({ sku, availability: { shipToLocationAvailability: {
          quantity: opts.uncertain === 'after-quantity' ? 0 : available,
        } } });
      }
      writes.push(pathname);
      if (pathname.endsWith('/bulk_update_price_quantity')) {
        const [request] = JSON.parse(String(init?.body)).requests;
        expect(request).toEqual({ sku, shipToLocationAvailability: { quantity: 1 },
          offers: [{ offerId, availableQuantity: 1 }] });
        available = 1;
        if (opts.uncertain === 'quantity') throw new Error('timeout');
        live = !!opts.published;
        return Response.json({ responses: [{ statusCode: 200 }] });
      }
      if (pathname.endsWith('/offer/' + offerId + '/publish')) {
        live = true;
        if (opts.uncertain === 'publish') throw new Error('timeout');
        return Response.json({ listingId: newId });
      }
      throw new Error('unexpected call');
    },
  });
  const getSnapshot = async () => {
    const observedAtUtc = new Date(time - (opts.stale ? 600_000 : 1)).toISOString();
    const active = opts.published ? [{ listingId, sku }] : [];
    return buildLiveListingCatalogSnapshot({
      observedAtUtc,
      shopifyVariants: [{
        variantId, sku, productId: 'gid://shopify/Product/112211', productStatus: 'ACTIVE',
        title: 'Used camera backpack', variantTitle: 'Default Title', primaryImageUrl: null,
        productTags: opts.hold ? ['no-ebay'] : [], imageCount: 1,
        available: 1, price: { amount: price, currency: 'USD' },
      }],
      ebayActiveListings: active, ebayInventoryItems: [{ sku }],
      ebayOffers: [{ sku, offerId, listingId, status: approved.status, listingStatus: approved.listingStatus }],
      coverage: {
        shopify: {
          storeDomain: scope.shopifyStoreDomain, shopId: 'gid://shopify/Shop/86254518563',
          source: 'shopify-admin-graphql', observedAtUtc, paginationComplete: true, variantPageCount: 1,
          totalVariantsCaptured: 1, positiveStockVariants: 1, excludedZeroInventory: 0,
          excludedUnknownInventory: 0, productStatusCounts: { ACTIVE: 1 },
        },
        ebay: {
          source: 'ebay-trading-api+ebay-inventory-api', sellerAccountVerified: true,
          observedAtUtc, marketplaceId: 'EBAY_US',
          trading: { paginationComplete: true, activeListingCount: active.length, pageCount: 1 },
          inventory: {
            inventoryItemsComplete: true, inventoryItemPageCount: 1, inventoryItemCount: 1,
            offersComplete: true, offerPageCount: 1, offerCount: 1, unpublishedArtifactsChecked: true,
          },
        },
      },
    });
  };
  const run = async (changes: Partial<RestockApproval> | null = {}) => {
    await buildPriceInventoryAdminProgram({
      io, now, getSnapshot, createAdapter: () => adapter, waitForReadback: async () => undefined,
      createTradingAdapter: () => { throw new Error('no Trading fallback'); },
    }).parseAsync(['align-sweep', ...args, '--field', 'quantity', '--confirm-sweep',
      '--belief-store', beliefPath, '--relist-on-restock', '--end-at-zero', '--suspected-only',
      ...(changes === null ? [] : ['--restock-target', JSON.stringify({ ...approved, ...changes })]),
    ], { from: 'user' });
    const db = openMigrationStoreReadOnly({ databasePath, expectedScope: scope });
    try { db.verifyAuditChain(); } finally { db.close(); }
    return output.at(-1)!;
  };
  return {
    run, writes, newId,
    markEnded: () => {
      const beliefs = openQuantityBeliefStore(beliefPath);
      beliefs.recordEnded({ sku, listingId, endedAtUtc: now().toISOString() });
      beliefs.close();
    },
    resetProviderAfterExpiry: () => { time += 3_600_000; live = false; available = 0; },
  };
}

describe('relisting a restocked eBay sale', () => {
  it.each([false, true])('restores the exact offer without an end marker, published=%s', async published => {
    const world = await setup({ published });
    expect(await world.run(null)).toMatchObject({ relisted: 0, aligned: 0 });
    expect(world.writes).toEqual([]);
    expect(await world.run()).toMatchObject({
      command: 'restock-offer', status: 'verified', listingId: world.newId, offerId: target.offerId,
    });
    expect(world.writes).toEqual([
      '/sell/inventory/v1/bulk_update_price_quantity',
      ...published ? [] : ['/sell/inventory/v1/offer/' + target.offerId + '/publish'],
    ]);
    expect(await world.run()).toMatchObject({ code: 'RESTOCK_OFFER_STATUS' });
    expect(world.writes).toHaveLength(published ? 1 : 2);
  });

  it('restores a retained sale when the SKU summary omits terms and the price has trailing zeros', async () => {
    const world = await setup({ partialSummary: true, providerPrice: '185.1500' });
    expect(await world.run()).toMatchObject({ status: 'verified', listingId: world.newId });
    expect(world.writes).toHaveLength(2);
  });

  it('reports a verified price difference in cents without changing the offer or publishing', async () => {
    const world = await setup({ partialSummary: true, providerPrice: '199.95' });
    expect(await world.run()).toMatchObject({
      status: 'denied', code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 19995,
    });
    expect(world.writes).toEqual([]);
  });

  it('rechecks lagging eBay reads without repeating either write', async () => {
    const world = await setup({ delayed: true });
    expect(await world.run()).toMatchObject({ status: 'verified' });
    expect(world.writes).toHaveLength(2);
  });

  it('uses the same verified dispatch for a marker belonging to this listing', async () => {
    const world = await setup();
    world.markEnded();
    expect(await world.run(null)).toMatchObject({ relisted: 1 });
    expect(await world.run(null)).toMatchObject({ relisted: 0 });
    expect(world.writes).toHaveLength(2);
  });

  it('rejects an altered approval before any provider write', async () => {
    const world = await setup();
    for (const change of [{ offerId: '44' }, { listingId: '56' }, { price: '1' }, { quantity: 9 },
      { sku: 'OTHER' }, { actorDigest: '' }, { listingStatus: 'OUT_OF_STOCK' as const }]) {
      expect(await world.run(change)).toMatchObject({ code: 'RESTOCK_TARGET_CHANGED' });
    }
    expect(world.writes).toEqual([]);
  });

  it.each([{ inventoryPaused: true }, { lifecyclePaused: true }, { hold: true }, { stale: true }])(
    'fails closed with %j', async opts => {
      const world = await setup(opts);
      expect(await world.run()).toMatchObject({ status: 'denied' });
      expect(world.writes).toEqual([]);
    });

  it.each(['quantity', 'after-quantity', 'publish', 'active'] as const)(
    'blocks another attempt after an uncertain %s result, even after approval expiry', async uncertain => {
      const world = await setup({ uncertain });
      expect(await world.run()).toMatchObject({ status: 'pending' });
      const count = uncertain === 'quantity' || uncertain === 'after-quantity' ? 1 : 2;
      expect(world.writes).toHaveLength(count);
      world.resetProviderAfterExpiry();
      expect(await world.run({ actorDigest: 'b'.repeat(64) })).toMatchObject({ code: 'REALIGN_INTENT_IN_FLIGHT' });
      world.markEnded();
      expect(await world.run(null)).toMatchObject({ failed: 1, relisted: 0 });
      expect(world.writes).toHaveLength(count);
    });
});
