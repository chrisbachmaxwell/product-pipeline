import { describe, expect, it, vi } from 'vitest';
import {
  buildLiveListingCatalogSnapshot,
  projectLiveListingCatalogPage,
  type CapturedEbayActiveListing,
  type CapturedEbayInventoryItem,
  type CapturedEbayOffer,
  type CapturedShopifyVariant,
  LIVE_LISTING_CATALOG_TESTING,
} from './live-listing-catalog.js';
import {
  createLiveListingCatalogCache,
  createTransientEbayTokenProvider,
  exchangeRuntimeEbayToken,
  hasUnresolvedLiveListingRefreshFailure,
  LIVE_LISTING_CATALOG_SOURCE_TESTING,
  LISTING_CATALOG_FAILURE_CODES,
  type RuntimeAuthMaterial,
} from './live-listing-catalog-source.js';

const observedAtUtc = '2026-08-13T20:00:00.000Z';

function variant(overrides: Partial<CapturedShopifyVariant> = {}): CapturedShopifyVariant {
  return {
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
    sku: 'SAFE-SKU',
    title: 'Camera',
    variantTitle: 'Default Title',
    productStatus: 'ACTIVE',
    productTags: [],
    primaryImageUrl: null,
    imageCount: 0,
    available: 1,
    price: { amount: '10.00', currency: 'USD' },
    ...overrides,
  };
}

function active(listingId = '100', sku = 'SAFE-SKU'): CapturedEbayActiveListing {
  return { listingId, sku };
}

function item(sku = 'SAFE-SKU'): CapturedEbayInventoryItem {
  return { sku };
}

function offer(overrides: Partial<CapturedEbayOffer> = {}): CapturedEbayOffer {
  return {
    offerId: 'OFFER-1',
    sku: 'SAFE-SKU',
    status: 'PUBLISHED',
    listingId: '100',
    listingStatus: 'ACTIVE',
    ...overrides,
  };
}

function snapshot(input: Readonly<{
  variants?: CapturedShopifyVariant[];
  active?: CapturedEbayActiveListing[];
  items?: CapturedEbayInventoryItem[];
  offers?: CapturedEbayOffer[];
}> = {}) {
  const variants = input.variants ?? [variant()];
  const activeListings = input.active ?? [];
  const items = input.items ?? [];
  const offers = input.offers ?? [];
  return buildLiveListingCatalogSnapshot({
    observedAtUtc,
    shopifyVariants: variants,
    ebayActiveListings: activeListings,
    ebayInventoryItems: items,
    ebayOffers: offers,
    coverage: {
      shopify: {
        source: 'shopify-admin-graphql',
        storeDomain: 'usedcameragear.myshopify.com',
        shopId: 'gid://shopify/Shop/86254518563',
        observedAtUtc,
        paginationComplete: true,
        variantPageCount: 1,
        totalVariantsCaptured: variants.length,
        positiveStockVariants: variants.filter((entry) =>
          entry.available !== null && entry.available > 0).length,
        excludedZeroInventory: variants.filter((entry) =>
          entry.available !== null && entry.available <= 0).length,
        excludedUnknownInventory: variants.filter((entry) => entry.available === null).length,
        productStatusCounts: { ACTIVE: variants.length },
      },
      ebay: {
        source: 'ebay-trading-api+ebay-inventory-api',
        marketplaceId: 'EBAY_US',
        sellerAccountVerified: true,
        observedAtUtc,
        trading: {
          paginationComplete: true,
          pageCount: activeListings.length > 0 ? 1 : 0,
          activeListingCount: new Set(activeListings.map((entry) => entry.listingId)).size,
        },
        inventory: {
          inventoryItemsComplete: true,
          inventoryItemPageCount: 1,
          inventoryItemCount: items.length,
          offersComplete: true,
          offerPageCount: items.length,
          offerCount: offers.length,
          unpublishedArtifactsChecked: true,
        },
      },
    },
  });
}

describe('live listing catalog truth reducer', () => {
  it('rejects an empty Trading census when Inventory still sees a published active listing', () => {
    const missedActiveOffers = LIVE_LISTING_CATALOG_SOURCE_TESTING.tradingMissedActiveOffers;
    expect(missedActiveOffers(0, [offer()])).toBe(true);
    expect(missedActiveOffers(1, [offer()])).toBe(false);
    expect(missedActiveOffers(0, [offer({ listingStatus: 'OUT_OF_STOCK' })])).toBe(false);
    expect(missedActiveOffers(0, [offer({ listingId: null })])).toBe(false);
    expect(missedActiveOffers(0, [])).toBe(false);
  });

  it.each([
    ['not_listed', [], [], []],
    ['attention', [], [item()], []],
    ['attention', [], [], [offer({ listingId: null, status: 'UNPUBLISHED', listingStatus: null })]],
    ['active', [active()], [], []],
    ['active', [active()], [item()], [offer()]],
    ['attention', [active()], [item()], [offer(), offer({ offerId: 'OFFER-2', listingId: null, status: 'UNPUBLISHED' })]],
    ['attention', [active()], [item()], []],
    ['attention', [active()], [item()], [offer({ status: 'UNPUBLISHED', listingStatus: null })]],
    ['attention', [active()], [item()], [offer({ listingStatus: null })]],
    ['attention', [active('100'), active('101')], [], []],
  ] as const)('classifies %s for the exact active/artifact matrix', (expected, activeRows, items, offers) => {
    expect(snapshot({ active: [...activeRows], items: [...items], offers: [...offers] }).rows[0])
      .toMatchObject({ lifecycleStatus: expected });
  });

  it('reports Inventory offer states on rows flagged for leftover eBay data', () => {
    const { rows: [row] } = snapshot({ items: [item()], offers: [
      offer({ listingStatus: 'ENDED' }),
      offer({ offerId: 'OFFER-2', status: 'UNPUBLISHED', listingId: null, listingStatus: null }),
    ] });
    expect(row?.ebay).toMatchObject({
      inventoryItemCount: 1,
      offerCount: 2,
      artifactOfferStates: ['PUBLISHED / ENDED', 'UNPUBLISHED'],
    });
  });

  it('binds only one exact new unpublished offer without previous listing history', () => {
    const draft = offer({ offerId: '267000000011', status: 'UNPUBLISHED', listingId: null, listingStatus: null });
    const variants = [variant({ available: 0, productStatus: 'ARCHIVED' })];
    expect(snapshot({ variants, offers: [draft] }).rows[0]?.ebay.offerId).toBe(draft.offerId);
    expect(snapshot({ variants, offers: [{ ...draft, listingId: '100' }] }).rows[0]?.ebay.offerId).toBeNull();
    expect(snapshot({ variants, offers: [draft, { ...draft, offerId: '267000000012' }] }).rows[0]?.ebay.offerId).toBeNull();
  });

  it('recognizes a published but out-of-stock offer without clearing a conflicting active status', () => {
    const variants = [variant({ available: 0 })];
    const items = [item()];
    expect(snapshot({ variants, items, offers: [offer({ listingStatus: 'OUT_OF_STOCK' })] }).rows[0])
      .toMatchObject({ lifecycleStatus: 'sold_out', readyToList: false });
    expect(snapshot({ variants, items, offers: [offer({ listingStatus: 'ACTIVE' })] }).rows[0])
      .toMatchObject({ lifecycleStatus: 'attention', readyToList: false });
  });

  it.each(['ENDED', 'OUT_OF_STOCK'])('recognizes a sold-out SKU with a retained %s offer without clearing its inventory data', (listingStatus) => {
    const offers = [offer({ status: 'UNPUBLISHED', listingStatus })];
    const items = [item()];
    const built = snapshot({ variants: [variant({ available: 0, productStatus: 'ARCHIVED' })], items, offers });
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'sold_out', readyToList: false,
      ebay: { listingId: null, inventoryItemCount: 1, offerCount: 1, unpublishedArtifactCount: 2 },
      audit: { attentionReasons: [] },
    });
    expect(built.summary).toMatchObject({ soldOut: 1, attention: 0, readyToList: 0 });
    const page = { limit: 10, offset: 0, nowEpochMs: Date.parse(observedAtUtc) };
    expect(projectLiveListingCatalogPage(built, { ...page, status: 'attention' }).total).toBe(0);
    expect(projectLiveListingCatalogPage(built, { ...page, status: 'sold_out' }).total).toBe(1);
    expect(snapshot({ variants: [variant({ available: 1 })], items, offers }).rows[0])
      .toMatchObject({ lifecycleStatus: 'attention', readyToList: false });
    expect(snapshot({ variants: [variant({ available: null })], items, offers }).rows[0])
      .toMatchObject({ lifecycleStatus: 'attention', readyToList: false });
    expect(snapshot({
      variants: [variant({ available: 0 })], items,
      offers: [offer({ status: 'UNPUBLISHED', listingId: null, listingStatus })],
    }).rows[0]).toMatchObject({ lifecycleStatus: 'attention' });
    expect(snapshot({ variants: [variant({ available: 0 })], items, offers, active: [active('100', 'OTHER')] }).rows)
      .toContainEqual(expect.objectContaining({ shopify: expect.anything(), lifecycleStatus: 'attention' }));
  });

  describe('operator restock of an existing offer', () => {
    const prior = offer({ offerId: '2101', status: 'UNPUBLISHED', listingStatus: 'ENDED' });
    const restocked = { items: [item()], offers: [prior] };

    it('matches a Seller Hub relist by exact SKU even when eBay assigns a new item number', () => {
      const original = snapshot(restocked).rows[0]!;
      const relisted = active('222');
      const restored = offer({ ...prior, listingId: '222', status: 'PUBLISHED', listingStatus: 'ACTIVE' });
      for (const input of [
        { active: [relisted], items: [item()], offers: [restored] },
        { active: [relisted] },
      ]) {
        const next = snapshot(input);
        expect(next.rows).toHaveLength(1);
        expect(next.rows[0]).toMatchObject({
          id: original.id, lifecycleStatus: 'active', readyToList: false,
          ebay: { listingId: '222', sku: original.shopify!.sku, activeMatchCount: 1 },
        });
        expect(next.rows[0]?.ebay.restockOffer).toBeUndefined();
      }
      // A second active listing or a conflicting old inventory offer prevents automatic linking.
      for (const activeRows of [[relisted], [relisted, active('333')]]) {
        const conflict = snapshot({ ...restocked, active: activeRows }).rows[0]!;
        expect(conflict).toMatchObject({ id: original.id, lifecycleStatus: 'attention', readyToList: false });
        expect(conflict.ebay.restockOffer).toBeUndefined();
      }
    });

    it.each([
      ['UNPUBLISHED', 'ENDED', false],
      ['UNPUBLISHED', 'OUT_OF_STOCK', false],
      ['PUBLISHED', 'OUT_OF_STOCK', false],
      ['PUBLISHED', 'OUT_OF_STOCK', true],
    ] as const)('binds %s / %s (Trading match %s) without enabling draft creation', (status, listingStatus, live) => {
      const built = snapshot({
        ...restocked, active: live ? [active()] : [], offers: [{ ...prior, status, listingStatus }],
      });
      expect(built.rows[0]).toMatchObject({
        lifecycleStatus: 'attention', readyToList: false,
        audit: { attentionReasons: ['ebay_unpublished_artifact'] },
        ebay: {
          offerId: live ? '2101' : null, listingId: live ? '100' : null,
          restockOffer: { offerId: '2101', listingId: '100', status, listingStatus },
        },
      });
      for (const refreshFailed of [false, true]) {
        const page = projectLiveListingCatalogPage(built, {
          limit: 10, offset: 0, refreshFailed,
          nowEpochMs: Date.parse(observedAtUtc) + (refreshFailed ? 0 : 86_400_000),
        });
        expect(page.data[0]?.ebay.restockOffer).toBeUndefined();
      }
    });

    it('excludes unavailable, held, ambiguous or invalid Shopify targets', () => {
      for (const overrides of [
        { productStatus: 'ARCHIVED' }, { productStatus: 'DRAFT' }, { productTags: ['no-ebay'] },
        { available: 0 }, { available: null }, { available: Number.MAX_SAFE_INTEGER + 1 },
        { price: { amount: '0.00', currency: 'USD' } },
        { price: { amount: '1.023', currency: 'USD' } },
        { price: { amount: '10', currency: 'CAD' } },
      ]) {
        expect(snapshot({ ...restocked, variants: [variant(overrides)] }).rows[0]?.ebay.restockOffer)
          .toBeUndefined();
      }
      for (const sku of ['SAFE-SKU', 'safe-sku']) {
        const variants = [variant(), variant({ sku, variantId: 'gid://shopify/ProductVariant/2' })];
        expect(snapshot({ ...restocked, variants }).rows.some((row) => row.ebay.restockOffer)).toBe(false);
      }
      const archived = variant({ productStatus: 'ARCHIVED', variantId: 'gid://shopify/ProductVariant/2' });
      expect(snapshot({ ...restocked, variants: [variant(), archived] }).rows[0]?.ebay.restockOffer).toBeUndefined();
      expect(snapshot({ ...restocked, variants: [variant(), { ...archived, available: 0 }] })
        .rows[0]?.ebay.restockOffer?.offerId).toBe('2101');
    });

    it('never relists an ended offer alongside a live slash variant', () => {
      const built = snapshot({ ...restocked, active: [active('101', 'SAFE/SKU')] });
      const row = built.rows.find((entry) => entry.shopify)!;
      expect(row.audit.attentionReasons).toContain('ebay_sku_near_collision');
      expect(row.ebay.restockOffer).toBeUndefined();
      expect(row.readyToList).toBe(false);
    });

    it('refuses drafts, unknown history, extra offers and conflicting listings on any SKU', () => {
      const published = { ...prior, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' };
      for (const data of [
        { items: [] }, { offers: [] }, { offers: [{ ...prior, offerId: 'invalid' }] },
        { offers: [{ ...prior, listingId: null, listingStatus: null }] },
        { offers: [{ ...prior, listingId: 'bad' }] }, { offers: [{ ...prior, listingStatus: null }] },
        { offers: [{ ...prior, status: 'PUBLISHED' }] },
        { offers: [prior, offer({ offerId: '2102', listingId: '101' })] },
        { offers: [prior, offer({ offerId: '2102', sku: 'OTHER' })] },
        { active: [active()] }, { active: [active('100', 'OTHER')] },
        { active: [active('101')], offers: [published] },
        { active: [active(), active('100', 'OTHER')], offers: [published] },
        { active: [active(), active('101')], offers: [published] },
      ]) {
        expect(snapshot({ ...restocked, ...data }).rows[0]?.ebay.restockOffer).toBeUndefined();
      }
    });
  });

  it('marks missing, duplicate, nonactive, same-source, and cross-source near-collision SKUs attention', () => {
    const missing = snapshot({ variants: [variant({ sku: '   ' })] }).rows[0]!;
    expect(missing.audit.attentionReasons).toContain('shopify_sku_missing');

    const duplicate = snapshot({ variants: [
      variant(),
      variant({ variantId: 'gid://shopify/ProductVariant/2' }),
    ] });
    expect(duplicate.rows.every((row) => row.audit.attentionReasons.includes('shopify_sku_duplicate')))
      .toBe(true);

    const near = snapshot({ active: [active('100', 'safe-sku')] }).rows[0]!;
    expect(near.audit.attentionReasons).toContain('ebay_sku_near_collision');

    const shopifyOnlyNear = snapshot({ variants: [
      variant({ sku: 'ABC' }),
      variant({ variantId: 'gid://shopify/ProductVariant/2', sku: 'abc' }),
    ] });
    expect(shopifyOnlyNear.rows.every((row) =>
      row.audit.attentionReasons.includes('shopify_sku_near_collision'))).toBe(true);
    expect(shopifyOnlyNear.rows.every((row) =>
      !row.audit.attentionReasons.includes('ebay_sku_near_collision'))).toBe(true);
    expect(shopifyOnlyNear.coverage.join.ebayNearCollisionCount).toBe(0);

    const draft = snapshot({ variants: [variant({ productStatus: 'DRAFT' })] }).rows[0]!;
    expect(draft.audit.attentionReasons).toContain('shopify_product_not_active');
  });

  it.each([
    ['CAM-X/B-OB', 'CAM-XB-OB'],
    ['CAM-X/B-OB', 'CAM-X-B-OB'],
    ['CAM-XB-OB', 'CAM-X/B-OB'],
    ['CAM-X-B-OB', 'CAM-X/B-OB'],
  ])('keeps a changed SKU %s out of the queue without claiming eBay label %s', (sku, label) => {
    const built = snapshot({
      variants: [variant({ sku, price: { amount: '549.95', currency: 'USD' } })],
      active: [active('101', label)],
    });
    const page = projectLiveListingCatalogPage(built, {
      ready: true, offset: 0, limit: 10, nowEpochMs: Date.parse(observedAtUtc),
    });
    expect(page).toMatchObject({ total: 0, data: [], summary: { readyToList: 0, active: 0 } });
    expect(built.coverage.join.ebayNearCollisionCount).toBe(1);
    expect(built.rows.find((row) => row.shopify)).toMatchObject({
      lifecycleStatus: 'attention', readyToList: false,
      ebay: { activeMatchCount: 0, listingId: null, offerId: null },
      audit: { attentionReasons: ['ebay_sku_near_collision'] },
    });
    expect(built.rows.find((row) => !row.shopify)?.ebay.listingId).toBe('101');
  });

  it('keeps exact listings linked across price changes and never merges punctuation variants', () => {
    const activeListings = [active('100', 'CAM-X/B-OB'), active('101', 'CAM-XB-OB')];
    for (const available of [0, 1]) {
      const built = snapshot({
        active: activeListings,
        variants: [variant({ sku: 'CAM-X/B-OB', available, price: { amount: '2499.95', currency: 'USD' } })],
      });
      expect(built.rows.find((row) => row.shopify)).toMatchObject({
        lifecycleStatus: 'active', readyToList: false,
        ebay: { activeMatchCount: 1, listingId: '100' }, audit: { attentionReasons: [] },
      });
    }
    expect(snapshot({ variants: [variant({ sku: 'CAM-X-B-OB' })], active: [active('101', 'CAM-XB-OB')] })
      .summary.readyToList).toBe(1);
  });

  it('flags an unsupported new SKU even when no eBay match is visible', () => {
    for (const sku of ['CAM-X/B-OB', 'CAM X', 'X'.repeat(51)]) {
      const built = snapshot({ variants: [variant({ sku })] });
      expect(built.rows[0]).toMatchObject({
        lifecycleStatus: 'attention', readyToList: false,
        audit: { attentionReasons: ['shopify_sku_unsupported'] },
      });
    }
  });

  it('fails closed on repeated stable IDs and count mismatches', () => {
    expect(() => snapshot({ active: [active(), active()] })).toThrow();
    expect(() => snapshot({ offers: [offer(), offer()] })).toThrow();
  });

  it('keeps a KNOWN zero-stock active row fully active so alignment can write the 0', () => {
    // Sold out is the most important drift state there is: this row is
    // exactly the one the sweep must be able to align to 0 on eBay. Marking
    // it 'attention' excluded it from the sweep's active-only filter and
    // from eligibleBasis, so sold-out items stayed available on eBay
    // (observed in production 2026-09-08).
    const built = snapshot({
      variants: [variant({ available: 0 })],
      active: [active()],
    });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'active',
      shopify: { available: 0 },
      audit: { attentionReasons: [] },
    });
    expect(built.coverage.join.zeroStockActiveShopifyCount).toBe(1);
  });

  it('keeps an ARCHIVED sold-out product with one live eBay listing fully syncable', () => {
    // This store archives a product when it sells. Flagging non-active
    // status unconditionally excluded exactly the just-sold rows from the
    // sweep, so eBay kept offering stock Shopify no longer had (production
    // 2026-09-08, SKU 6473A003-U639: archived at 0, eBay still selling 1).
    const built = snapshot({
      variants: [variant({ available: 0, productStatus: 'ARCHIVED' })],
      active: [active()],
    });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'active',
      audit: { attentionReasons: [] },
    });
  });

  it('gives the sellable twin sole ownership of the listing when an ARCHIVED twin shares the SKU', () => {
    // With both twins joined to the one listing, the archived twin's zero
    // ends it while the sellable twin's stock relists it — an end/relist
    // tug-of-war observed in production 2026-09-15 on SKU 16938039-U024
    // (three listing ids in 24 hours). The archived twin must lose its
    // eBay join whenever a sellable variant holds the same SKU; the
    // just-sold zeroing role (2026-09-08) applies only to a lone holder.
    const built = snapshot({
      variants: [
        variant({ variantId: 'gid://shopify/ProductVariant/1', available: 1 }),
        variant({
          variantId: 'gid://shopify/ProductVariant/2',
          productId: 'gid://shopify/Product/2',
          available: 0,
          productStatus: 'ARCHIVED',
        }),
      ],
      active: [active()],
    });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'active',
      shopify: { available: 1, productStatus: 'ACTIVE' },
      ebay: { listingId: '100' },
      audit: { attentionReasons: [] },
    });
  });

  it('still flags a non-active product that has no live eBay listing', () => {
    // Without a listing there is nothing to maintain, and the flag keeps
    // draft/archived products out of the not-listed create-candidate bucket.
    const built = snapshot({
      variants: [variant({ available: 2, productStatus: 'DRAFT' })],
      active: [],
    });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'attention',
      audit: { attentionReasons: ['shopify_product_not_active'] },
    });
  });

  it('still flags an active row whose Shopify inventory is UNKNOWN', () => {
    // null is ignorance, not knowledge of zero: there is no value that could
    // be safely written to eBay, so this row genuinely needs attention.
    const built = snapshot({
      variants: [variant({ available: null })],
      active: [active()],
    });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'attention',
      audit: { attentionReasons: ['shopify_inventory_not_positive'] },
    });
    expect(built.coverage.join.zeroStockActiveShopifyCount).toBe(1);
  });

  it('marks ANY active in-stock unlisted row readyToList — no tag required', () => {
    // Operator's rule (2026-09-10): if an item goes active in Shopify it
    // should be on eBay. The earlier `ready`-tag gate is gone.
    const built = snapshot({ variants: [
      variant({ productTags: ['lens'] }),
      variant({ variantId: 'gid://shopify/ProductVariant/2', sku: 'UNTAGGED' }),
    ] });
    const first = built.rows.find((row) => row.shopify?.sku === 'SAFE-SKU')!;
    const second = built.rows.find((row) => row.shopify?.sku === 'UNTAGGED')!;
    expect(first).toMatchObject({ lifecycleStatus: 'not_listed', readyToList: true });
    expect(second).toMatchObject({ lifecycleStatus: 'not_listed', readyToList: true });
    expect(built.summary.readyToList).toBe(2);
  });

  it('recognizes condition-new as a complete eBay condition for a ready product', () => {
    const built = snapshot({ variants: [variant({
      title: 'Brand New Camera Accessory',
      productTags: ['condition-new'],
    })] });
    expect(built.rows[0]).toMatchObject({
      lifecycleStatus: 'not_listed',
      readyToList: true,
    });
    expect(built.rows[0]).not.toHaveProperty('readyToListGaps');
  });

  it('keeps a no-ebay tagged product out of the ready queue until the tag is removed', () => {
    const held = snapshot({ variants: [variant({ productTags: ['lens', 'no-ebay'] })] });
    expect(held.rows[0]).toMatchObject({ lifecycleStatus: 'not_listed', readyToList: false, heldFromEbay: true });
    expect(held.summary.readyToList).toBe(0);
    const released = snapshot({ variants: [variant({ productTags: ['lens'] })] });
    expect(released.rows[0]).toMatchObject({ readyToList: true });
    expect(released.rows[0]).not.toHaveProperty('heldFromEbay');
  });

  it('never marks a ready-tagged row without positive known stock readyToList', () => {
    const zero = snapshot({ variants: [variant({ productTags: ['ready'], available: 0 })] });
    expect(zero.rows.some((row) => row.readyToList === true)).toBe(false);
    expect(zero.summary.readyToList).toBe(0);
    const unknownStock = snapshot({ variants: [variant({ productTags: ['ready'], available: null })] });
    expect(unknownStock.rows.some((row) => row.readyToList === true)).toBe(false);
    expect(unknownStock.summary.readyToList).toBe(0);
  });

  it('never marks a ready-tagged row that is already live on eBay readyToList', () => {
    const built = snapshot({
      variants: [variant({ productTags: ['ready'] })],
      active: [active()],
      items: [item()],
      offers: [offer()],
    });
    expect(built.rows[0]).toMatchObject({ lifecycleStatus: 'active', readyToList: false });
    expect(built.summary.readyToList).toBe(0);
  });

  it('never marks a ready-tagged row with eBay artifacts, a non-active product, or an ambiguous SKU readyToList', () => {
    const artifactOnly = snapshot({
      variants: [variant({ productTags: ['ready'] })],
      items: [item()],
    });
    expect(artifactOnly.rows[0]).toMatchObject({ readyToList: false });
    const draft = snapshot({ variants: [variant({ productTags: ['ready'], productStatus: 'DRAFT' })] });
    expect(draft.rows[0]).toMatchObject({ readyToList: false });
    const duplicate = snapshot({ variants: [
      variant({ productTags: ['ready'] }),
      variant({ variantId: 'gid://shopify/ProductVariant/2', productTags: ['ready'] }),
    ] });
    expect(duplicate.rows.some((row) => row.readyToList === true)).toBe(false);
    expect(duplicate.summary.readyToList).toBe(0);
  });

  it('serves only readyToList rows under the ready filter and zeroes the queue when stale', () => {
    const built = snapshot({ variants: [
      variant({ productTags: ['ready'] }),
      variant({ variantId: 'gid://shopify/ProductVariant/2', sku: 'UNTAGGED', available: 0 }),
    ] });
    const page = projectLiveListingCatalogPage(built, {
      limit: 50, offset: 0, ready: true, nowEpochMs: Date.parse(observedAtUtc),
    });
    expect(page.total).toBe(1);
    expect(page.data[0]).toMatchObject({ readyToList: true, shopify: { sku: 'SAFE-SKU' } });
    expect(page.summary.readyToList).toBe(1);
    const stale = projectLiveListingCatalogPage(built, {
      limit: 50, offset: 0, ready: true, nowEpochMs: Date.parse(observedAtUtc) + 10 * 60_000,
    });
    expect(stale.total).toBe(0);
    expect(stale.summary.readyToList).toBe(0);
  });

  it('adds unmatched and SKU-less active eBay listings to the union as attention', () => {
    const built = snapshot({
      variants: [variant()],
      active: [active('200', 'EBAY-ONLY'), active('201', '')],
    });
    expect(built.rows).toHaveLength(3);
    expect(built.rows.filter((row) => row.shopify === null)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'ebay-listing:200:sku:EBAY-ONLY',
        audit: expect.objectContaining({
          attentionReasons: ['ebay_active_without_shopify_variant'],
        }),
      }),
      expect.objectContaining({
        id: 'ebay-listing:201:sku:(missing)',
        audit: expect.objectContaining({ attentionReasons: ['ebay_active_without_sku'] }),
      }),
    ]));
    expect(built.coverage.join).toMatchObject({
      unmatchedEbaySkuCount: 1,
      unmatchedEbayListingCount: 2,
    });
  });

  it('never treats missing Shopify and eBay SKUs as a mapping', () => {
    const built = snapshot({
      variants: [variant({ sku: '' })],
      active: [active('201', '')],
    });
    const shopifyRow = built.rows.find((row) => row.shopify !== null)!;
    const ebayRow = built.rows.find((row) => row.shopify === null)!;
    expect(shopifyRow).toMatchObject({
      lifecycleStatus: 'attention',
      ebay: { activeMatchCount: 0, listingId: null },
    });
    expect(ebayRow).toMatchObject({
      id: 'ebay-listing:201:sku:(missing)',
      lifecycleStatus: 'attention',
    });
  });

  it('uses a unique stable row ID for each unmatched SKU in one variation listing', () => {
    const built = snapshot({
      active: [active('202', 'EBAY-A'), active('202', 'EBAY-B')],
    });
    const ebayOnly = built.rows.filter((row) => row.shopify === null);
    expect(ebayOnly.map((row) => row.id)).toEqual([
      'ebay-listing:202:sku:EBAY-A',
      'ebay-listing:202:sku:EBAY-B',
    ]);
    expect(new Set(built.rows.map((row) => row.id)).size).toBe(built.rows.length);
    expect(built.coverage.join).toMatchObject({
      unmatchedEbaySkuCount: 2,
      unmatchedEbayListingCount: 1,
    });
  });

  it('returns full summary independent of page/filter and supports exact row IDs', () => {
    const built = snapshot({ variants: [
      variant(),
      variant({ variantId: 'gid://shopify/ProductVariant/2', sku: 'SECOND' }),
    ] });
    const page = projectLiveListingCatalogPage(built, {
      limit: 1,
      offset: 0,
      status: 'not_listed',
      id: 'shopify-variant:gid://shopify/ProductVariant/2',
      nowEpochMs: Date.parse(observedAtUtc),
    });
    expect(page).toMatchObject({
      schemaVersion: 3,
      total: 1,
      summary: { notListed: 2, totalInStock: 2, totalVisible: 2, unknown: 0 },
      authoritative: true,
      evidenceKind: 'live_read',
      remoteReadPerformed: true,
      externalWritesPerformed: 0,
    });
  });

  it('downgrades every stale row to unknown and never presents stale active or not-listed truth', () => {
    const built = snapshot({ active: [active()] });
    const page = projectLiveListingCatalogPage(built, {
      limit: 100,
      offset: 0,
      nowEpochMs: Date.parse(observedAtUtc) + 300_001,
      maxAgeMs: 300_000,
    });
    expect(page).toMatchObject({
      authoritative: false,
      freshness: { state: 'stale', ageMs: 300_001, maxAgeMs: 300_000 },
      summary: { active: 0, notListed: 0, attention: 0, unknown: 1 },
    });
    expect(page.data[0]).toMatchObject({
      lifecycleStatus: 'unknown',
      ebay: { state: 'unknown' },
      audit: {
        verified: false,
        evidenceState: 'stale',
        currentRemoteStateVerified: false,
        attentionReasons: ['source_snapshot_stale'],
      },
    });
  });

  it('immediately downgrades rows to unknown after a known refresh failure', () => {
    const built = snapshot({ active: [active()] });
    const page = projectLiveListingCatalogPage(built, {
      limit: 100,
      offset: 0,
      nowEpochMs: Date.parse(observedAtUtc) + 1_000,
      refreshFailed: true,
    });
    expect(page).toMatchObject({
      authoritative: false,
      freshness: { state: 'refresh_failed', ageMs: 1_000 },
      summary: { active: 0, notListed: 0, attention: 0, unknown: 1 },
      data: [{
        lifecycleStatus: 'unknown',
        audit: { attentionReasons: ['source_refresh_failed'] },
      }],
    });
  });
});

describe('archived duplicate-SKU holders (2026-09-14)', () => {
  it('does not flag a sellable variant whose only SKU twin is ARCHIVED', () => {
    const { duplicateExactSkus } = LIVE_LISTING_CATALOG_TESTING;
    expect(duplicateExactSkus([
      { sku: 'A-1', productStatus: 'ACTIVE' },
      { sku: 'A-1', productStatus: 'ARCHIVED' },
    ])).toEqual(new Set());
    expect(duplicateExactSkus([
      { sku: 'A-1', productStatus: 'ACTIVE' },
      { sku: 'A-1', productStatus: 'ACTIVE' },
    ])).toEqual(new Set(['A-1']));
    // DRAFT products can be activated any moment: they still count.
    expect(duplicateExactSkus([
      { sku: 'A-1', productStatus: 'ACTIVE' },
      { sku: 'A-1', productStatus: 'DRAFT' },
    ])).toEqual(new Set(['A-1']));
  });
});

describe('live catalog caching boundaries', () => {
  it('single-flights captures, reuses within TTL, and recaptures only after expiry', async () => {
    let now = 0;
    let captures = 0;
    const built = snapshot();
    const cache = createLiveListingCatalogCache(async () => {
      captures += 1;
      await Promise.resolve();
      return built;
    }, { now: () => now, ttlMs: 60_000 });
    const [first, second] = await Promise.all([cache(), cache()]);
    expect(first).toBe(second);
    expect(captures).toBe(1);
    await cache();
    expect(captures).toBe(1);
    now = 60_001;
    await cache();
    expect(captures).toBe(2);
  });

  it('refreshIfStale coalesces event bursts and refreshes once past the window', async () => {
    let now = 0;
    let captures = 0;
    const cache = createLiveListingCatalogCache(async () => {
      captures += 1;
      await Promise.resolve();
      return snapshot();
    }, { now: () => now, ttlMs: 300_000 });
    // A burst of webhook events within the freshness window costs ONE capture.
    await cache.refreshIfStale(30_000);
    await cache.refreshIfStale(30_000);
    await cache.refreshIfStale(30_000);
    expect(captures).toBe(1);
    // Past the window, the next event refreshes even though the TTL has not expired.
    now = 30_001;
    await cache.refreshIfStale(30_000);
    expect(captures).toBe(2);
  });

  it('never caches failed captures', async () => {
    let attempts = 0;
    const cache = createLiveListingCatalogCache(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('unavailable');
      return snapshot();
    });
    await expect(cache()).rejects.toThrow('unavailable');
    await expect(cache()).resolves.toBeDefined();
    expect(attempts).toBe(2);
  });

  it('retains the last successful snapshot after an explicit refresh failure', async () => {
    let attempts = 0;
    const built = snapshot();
    const cache = createLiveListingCatalogCache(async () => {
      attempts += 1;
      if (attempts === 1) return built;
      throw new Error('refresh unavailable');
    });
    await expect(cache()).resolves.toBe(built);
    expect(cache.status()).toMatchObject({
      hasSuccessfulSnapshot: true,
      observedAtUtc,
      refreshInFlight: false,
    });
    await expect(cache.refresh()).rejects.toThrow('refresh unavailable');
    expect(cache.status()).toMatchObject({
      hasSuccessfulSnapshot: true,
      observedAtUtc,
      refreshInFlight: false,
    });
    expect(hasUnresolvedLiveListingRefreshFailure(cache.status())).toBe(true);
  });

  it('returns the last successful snapshot when an expired-cache refresh fails', async () => {
    let now = 0;
    let attempts = 0;
    const built = snapshot();
    const cache = createLiveListingCatalogCache(async () => {
      attempts += 1;
      if (attempts === 1) return built;
      throw new Error('refresh unavailable');
    }, { now: () => now, ttlMs: 60_000 });
    await expect(cache()).resolves.toBe(built);
    now = 60_001;
    await expect(cache()).resolves.toBe(built);
    expect(attempts).toBe(2);
  });

  it('clears the unresolved refresh-failure state only after a complete success', async () => {
    let attempts = 0;
    const built = snapshot();
    const cache = createLiveListingCatalogCache(async () => {
      attempts += 1;
      if (attempts === 2) throw new Error('refresh unavailable');
      return built;
    });
    await cache.refresh();
    await expect(cache.refresh()).rejects.toThrow('refresh unavailable');
    expect(hasUnresolvedLiveListingRefreshFailure(cache.status())).toBe(true);
    await cache.refresh();
    expect(hasUnresolvedLiveListingRefreshFailure(cache.status())).toBe(false);
  });

  it('single-flights transient token refresh and never returns auth material except access authority', async () => {
    let now = 0;
    let refreshes = 0;
    const auth: RuntimeAuthMaterial = {
      shopifyAccessToken: 'shop-secret',
      ebayRefreshToken: 'refresh-secret',
      ebayAppId: 'app-secret',
      ebayCertId: 'cert-secret',
    };
    const provider = createTransientEbayTokenProvider({
      loadAuth: async () => auth,
      exchange: async () => {
        refreshes += 1;
        await Promise.resolve();
        return { accessToken: 'transient-access', expiresIn: 7_200 };
      },
      now: () => now,
    });
    await expect(Promise.all([provider(), provider()])).resolves.toEqual([
      'transient-access', 'transient-access',
    ]);
    expect(refreshes).toBe(1);
    now = 7_200_000 - 299_000;
    await provider();
    expect(refreshes).toBe(2);
  });
});

describe('strict live source parsers', () => {
  const originalFetch = globalThis.fetch;

  const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const xmlResponse = (body: string) => new Response(body, { status: 200 });
  const shopifyPreflight = {
    data: {
      shop: {
        id: 'gid://shopify/Shop/86254518563',
        myshopifyDomain: 'usedcameragear.myshopify.com',
        currencyCode: 'USD',
      },
      currentAppInstallation: {
        accessScopes: [{ handle: 'read_products' }, { handle: 'read_inventory' }],
      },
    },
  };
  const shopifyNode = (
    id: number,
    sku: string,
    inventoryQuantity: number | null = 1,
  ) => ({
    id: `gid://shopify/ProductVariant/${id}`,
    sku,
    title: 'Default',
    price: '1.00',
    inventoryQuantity,
    updatedAt: observedAtUtc,
    image: null,
    product: {
      id: `gid://shopify/Product/${id}`,
      title: `Product ${id}`,
      status: 'ACTIVE',
      updatedAt: observedAtUtc,
      mediaCount: { count: 0 },
      featuredMedia: null,
    },
  });

  it('logs only a fixed allowlisted phase code and keeps upstream details redacted', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.catalogPhase(
        'SHOPIFY_CAPTURE_FAILED',
        async () => { throw new Error('Bearer secret-value at /private/url'); },
      )).rejects.toThrow('Live listing catalog is unavailable');
      const output = log.mock.calls.flat().join(' ');
      expect(output).toContain('LISTING_CATALOG_SHOPIFY_CAPTURE_FAILED');
      expect(output).not.toMatch(/secret-value|private\/url|Bearer/i);
      expect(LISTING_CATALOG_FAILURE_CODES).toEqual([
        'AUTH_READ_FAILED',
        'TOKEN_REFRESH_FAILED',
        'SHOPIFY_CAPTURE_FAILED',
        'TRADING_CAPTURE_FAILED',
        'INVENTORY_CAPTURE_FAILED',
        'PROJECTION_FAILED',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('captures complete multi-page Shopify variants including nonpositive inventory', async () => {
    globalThis.fetch = (async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as {
        operationName: string;
        variables?: { after?: string | null };
      };
      if (request.operationName === 'RuntimeListingCatalogPreflight') {
        return jsonResponse(shopifyPreflight);
      }
      const after = request.variables?.after ?? null;
      return jsonResponse({ data: { productVariants: after === null ? {
        nodes: [shopifyNode(1, 'FIRST')],
        pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
      } : {
        nodes: [shopifyNode(2, 'NEGATIVE', -1), shopifyNode(3, 'SECOND')],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority');
      expect(result.variants.map((entry) => entry.sku)).toEqual(['FIRST', 'NEGATIVE', 'SECOND']);
      expect(result.coverage).toMatchObject({
        variantPageCount: 2,
        totalVariantsCaptured: 3,
        positiveStockVariants: 2,
        excludedZeroInventory: 1,
        excludedUnknownInventory: 0,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('captures lowercased bounded product tags and drops junk without denying the capture', async () => {
    globalThis.fetch = (async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { operationName: string };
      if (request.operationName === 'RuntimeListingCatalogPreflight') {
        return jsonResponse(shopifyPreflight);
      }
      const node = shopifyNode(1, 'TAGGED');
      return jsonResponse({ data: { productVariants: {
        nodes: [{ ...node, product: { ...node.product, tags: [
          '  Ready  ', 'LENS', 'ok_tag-1',
          'bad<script>', 'x'.repeat(41), '', 42, null, 'émoji-tag',
          ...Array.from({ length: 30 }, (_ignored, index) => `bulk-${index}`),
        ] } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority');
      const tags = result.variants[0]!.productTags ?? [];
      expect(tags.slice(0, 3)).toEqual(['ready', 'lens', 'ok_tag-1']);
      expect(tags).toHaveLength(20);
      expect(tags.join(' ')).not.toMatch(/[<>é]|x{41}/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('captures an empty tag list when the product carries no tags', async () => {
    globalThis.fetch = (async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { operationName: string };
      if (request.operationName === 'RuntimeListingCatalogPreflight') {
        return jsonResponse(shopifyPreflight);
      }
      return jsonResponse({ data: { productVariants: {
        nodes: [shopifyNode(1, 'PLAIN')],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority');
      expect(result.variants[0]!.productTags).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails Shopify capture on duplicate pagination identity, overlong SKU, and page-cap exhaustion', async () => {
    const run = async (mode: 'duplicate-id' | 'overlong-sku' | 'page-cap') => {
      let variantPage = 0;
      globalThis.fetch = (async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { operationName: string };
        if (request.operationName === 'RuntimeListingCatalogPreflight') {
          return jsonResponse(shopifyPreflight);
        }
        variantPage += 1;
        if (mode === 'overlong-sku') {
          return jsonResponse({ data: { productVariants: {
            nodes: [shopifyNode(1, 'X'.repeat(129))],
            pageInfo: { hasNextPage: false, endCursor: null },
          } } });
        }
        if (mode === 'duplicate-id') {
          return jsonResponse({ data: { productVariants: {
            nodes: [shopifyNode(1, `PAGE-${variantPage}`)],
            pageInfo: variantPage === 1
              ? { hasNextPage: true, endCursor: 'cursor-1' }
              : { hasNextPage: false, endCursor: null },
          } } });
        }
        return jsonResponse({ data: { productVariants: {
          nodes: [shopifyNode(variantPage, `PAGE-${variantPage}`)],
          pageInfo: { hasNextPage: true, endCursor: `cursor-${variantPage}` },
        } } });
      }) as typeof fetch;
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
    };
    try {
      await run('duplicate-id');
      await run('overlong-sku');
      await run('page-cap');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('retains negative Shopify inventory and reports it as nonpositive', async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      const body = call === 1
        ? { data: {
            shop: { id: 'gid://shopify/Shop/86254518563', myshopifyDomain: 'usedcameragear.myshopify.com', currencyCode: 'USD' },
            currentAppInstallation: { accessScopes: [{ handle: 'read_products' }, { handle: 'read_inventory' }] },
          } }
        : { data: { productVariants: {
            nodes: [{
              id: 'gid://shopify/ProductVariant/1', sku: 'NEGATIVE', title: 'Default',
              price: '1.00', inventoryQuantity: -2, updatedAt: observedAtUtc, image: null,
              product: { id: 'gid://shopify/Product/1', title: 'Negative', status: 'ACTIVE', updatedAt: observedAtUtc, mediaCount: { count: 0 }, featuredMedia: null },
            }],
            pageInfo: { hasNextPage: false, endCursor: null },
          } } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority');
      expect(result.variants).toEqual([expect.objectContaining({ sku: 'NEGATIVE', available: -2 })]);
      expect(result.coverage).toMatchObject({ totalVariantsCaptured: 1, excludedZeroInventory: 1 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    ['Warning', undefined],
    ['Failure', undefined],
    ['Success', { ShortMessage: 'partial' }],
  ])('rejects Trading Ack=%s and any Errors element', async (ack, errors) => {
    globalThis.fetch = (async () => new Response(
      `<?xml version="1.0"?><GetUserResponse><Ack>${ack}</Ack>${errors ? '<Errors><ShortMessage>partial</ShortMessage></Errors>' : ''}</GetUserResponse>`,
      { status: 200 },
    )) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.tradingCall(
        'authority', 'GetUser', '<GetUserRequest/>',
      )).rejects.toThrow('Live listing catalog is unavailable');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each(['usedcam-0', 'other-seller'])(
    'rejects wrong or stale Trading seller identity %s',
    async (sellerId) => {
      LIVE_LISTING_CATALOG_SOURCE_TESTING.resetSellerVerificationForTests();
      globalThis.fetch = (async () => new Response(
        `<?xml version="1.0"?><GetUserResponse><Ack>Success</Ack><User><UserID>${sellerId}</UserID></User></GetUserResponse>`,
        { status: 200 },
      )) as typeof fetch;
      try {
        await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority'))
          .rejects.toThrow('Live listing catalog is unavailable');
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  it('proceeds with a loud warning when GetUser is rate-limited (eBay 518) but denies every other GetUser failure', async () => {
    // 518 exhausted-quota on the identity pre-check must not take the whole
    // catalog down (it did, live, on 2026-09-10) — the census itself runs.
    LIVE_LISTING_CATALOG_SOURCE_TESTING.resetSellerVerificationForTests();
    let getUserCalls = 0;
    globalThis.fetch = (async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      if (headers['X-EBAY-API-CALL-NAME'] === 'GetUser') {
        getUserCalls += 1;
        return xmlResponse('<?xml version="1.0"?><GetUserResponse><Ack>Failure</Ack><Errors><ShortMessage>Call usage limit has been reached.</ShortMessage><ErrorCode>518</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetUserResponse>');
      }
      return xmlResponse('<?xml version="1.0"?><GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>100</ItemID><SKU>FIRST</SKU></Item></ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>');
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority'))
        .resolves.toMatchObject({ activeListingCount: 1 });
      expect(getUserCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Any non-518 GetUser failure still fails the capture closed.
    LIVE_LISTING_CATALOG_SOURCE_TESTING.resetSellerVerificationForTests();
    globalThis.fetch = (async () => xmlResponse(
      '<?xml version="1.0"?><GetUserResponse><Ack>Failure</Ack><Errors><ErrorCode>931</ErrorCode></Errors></GetUserResponse>',
    )) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('verifies the seller identity once per interval, not on every capture', async () => {
    LIVE_LISTING_CATALOG_SOURCE_TESTING.resetSellerVerificationForTests();
    let getUserCalls = 0;
    globalThis.fetch = (async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      if (headers['X-EBAY-API-CALL-NAME'] === 'GetUser') {
        getUserCalls += 1;
        return xmlResponse('<?xml version="1.0"?><GetUserResponse><Ack>Success</Ack><User><UserID>usedcameragear</UserID></User></GetUserResponse>');
      }
      return xmlResponse('<?xml version="1.0"?><GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>100</ItemID><SKU>FIRST</SKU></Item></ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>');
    }) as typeof fetch;
    try {
      await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority');
      await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority');
      expect(getUserCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      LIVE_LISTING_CATALOG_SOURCE_TESTING.resetSellerVerificationForTests();
    }
  });

  it('captures a complete multi-page Trading active-listing census', async () => {
    LIVE_LISTING_CATALOG_SOURCE_TESTING.resetSellerVerificationForTests();
    globalThis.fetch = (async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      if (headers['X-EBAY-API-CALL-NAME'] === 'GetUser') {
        return xmlResponse('<?xml version="1.0"?><GetUserResponse><Ack>Success</Ack><User><UserID>usedcameragear</UserID></User></GetUserResponse>');
      }
      const page = Number(String(init?.body).match(/<PageNumber>(\d+)<\/PageNumber>/)?.[1]);
      const listingId = page === 1 ? '100' : '101';
      const sku = page === 1 ? 'FIRST' : 'SECOND';
      return xmlResponse(`<?xml version="1.0"?><GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>${listingId}</ItemID><SKU>${sku}</SKU></Item></ItemArray><PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages><TotalNumberOfEntries>2</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`);
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority'))
        .resolves.toEqual({
          listings: [{ listingId: '100', sku: 'FIRST' }, { listingId: '101', sku: 'SECOND' }],
          pageCount: 2,
          activeListingCount: 2,
        });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects repeated Trading listing IDs and inconsistent pagination totals', async () => {
    for (const mode of ['duplicate', 'drift'] as const) {
      globalThis.fetch = (async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        if (headers['X-EBAY-API-CALL-NAME'] === 'GetUser') {
          return xmlResponse('<?xml version="1.0"?><GetUserResponse><Ack>Success</Ack><User><UserID>usedcameragear</UserID></User></GetUserResponse>');
        }
        const page = Number(String(init?.body).match(/<PageNumber>(\d+)<\/PageNumber>/)?.[1]);
        const totalEntries = mode === 'drift' && page === 2 ? 3 : 2;
        const listingId = mode === 'duplicate' ? '100' : String(99 + page);
        return xmlResponse(`<?xml version="1.0"?><GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>${listingId}</ItemID><SKU>SKU-${page}</SKU></Item></ItemArray><PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages><TotalNumberOfEntries>${totalEntries}</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`);
      }) as typeof fetch;
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureTrading('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
    }
    globalThis.fetch = originalFetch;
  });

  it('captures complete Inventory items and per-SKU Offers across pages', async () => {
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      const offset = Number(url.searchParams.get('offset'));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse(offset === 0 ? {
          total: 2,
          inventoryItems: [{ sku: 'FIRST' }],
          next: 'https://api.ebay.com/sell/inventory/v1/inventory_item?limit=200&offset=1',
        } : { total: 2, inventoryItems: [{ sku: 'SECOND' }] });
      }
      const sku = url.searchParams.get('sku');
      if (sku === 'SECOND') return jsonResponse({ total: 0, offers: [] });
      return jsonResponse(offset === 0 ? {
        total: 2,
        offers: [{
          offerId: 'OFFER-1', sku: 'FIRST', marketplaceId: 'EBAY_US', status: 'PUBLISHED',
          listing: { listingId: '100', listingStatus: 'ACTIVE' },
        }],
        next: 'https://api.ebay.com/sell/inventory/v1/offer?sku=FIRST&marketplace_id=EBAY_US&limit=25&offset=1',
      } : {
        total: 2,
        offers: [{
          offerId: 'OFFER-2', sku: 'FIRST', marketplaceId: 'EBAY_US', status: 'UNPUBLISHED',
        }],
      });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority');
      expect(result).toMatchObject({ itemPages: 2, offerPages: 3 });
      expect(result.items).toEqual([{ sku: 'FIRST' }, { sku: 'SECOND' }]);
      expect(result.offers.map((entry) => entry.offerId)).toEqual(['OFFER-1', 'OFFER-2']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reads independent per-SKU Offers with a bounded pool and preserves item order', async () => {
    let inFlight = 0;
    let maximumInFlight = 0;
    const skus = Array.from({ length: 8 }, (_, index) => `SKU-${index}`);
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse({
          total: skus.length,
          inventoryItems: skus.map((sku) => ({ sku })),
        });
      }
      const sku = String(url.searchParams.get('sku'));
      const index = Number(sku.replace('SKU-', ''));
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      await new Promise((resolve) => { setTimeout(resolve, (8 - index) * 2); });
      inFlight -= 1;
      return jsonResponse({
        total: 1,
        offers: [{ offerId: `OFFER-${index}`, sku, marketplaceId: 'EBAY_US' }],
      });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority');
      expect(maximumInFlight).toBe(4);
      expect(result.offerPages).toBe(skus.length);
      expect(result.offers.map((entry) => entry.offerId))
        .toEqual(skus.map((_, index) => `OFFER-${index}`));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects duplicate Offer ids returned by different concurrent SKU reads', async () => {
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse({
          total: 2,
          inventoryItems: [{ sku: 'FIRST' }, { sku: 'SECOND' }],
        });
      }
      const sku = String(url.searchParams.get('sku'));
      return jsonResponse({
        total: 1,
        offers: [{ offerId: 'DUPLICATE', sku, marketplaceId: 'EBAY_US' }],
      });
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('quiesces every concurrent Offer worker before a failed capture returns', async () => {
    const requested: string[] = [];
    let inFlight = 0;
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse({
          total: 8,
          inventoryItems: Array.from({ length: 8 }, (_, index) => ({ sku: `SKU-${index}` })),
        });
      }
      const sku = String(url.searchParams.get('sku'));
      const offset = Number(url.searchParams.get('offset'));
      requested.push(`${sku}:${offset}`);
      // A non-transient refusal (a 503 is now retried, incident #228).
      if (sku === 'SKU-0') return new Response('{}', { status: 400 });
      inFlight += 1;
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      inFlight -= 1;
      return jsonResponse({
        total: 50,
        offers: Array.from({ length: 25 }, (_, index) => ({
          offerId: `${sku}-${offset + index}`,
          sku,
          marketplaceId: 'EBAY_US',
        })),
        next: `https://api.ebay.com/sell/inventory/v1/offer?sku=${sku}&marketplace_id=EBAY_US&limit=25&offset=${offset + 25}`,
      });
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
      expect(requested.sort()).toEqual(['SKU-0:0', 'SKU-1:0', 'SKU-2:0', 'SKU-3:0']);
      expect(inFlight).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reads the offers for every SKU when the inventory grows to 501 items', async () => {
    const skus = Array.from({ length: 501 }, (_, index) => `SKU-${index}`);
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        const offset = Number(url.searchParams.get('offset'));
        const inventoryItems = skus.slice(offset, offset + 200).map((sku) => ({ sku }));
        const nextOffset = offset + inventoryItems.length;
        return jsonResponse({
          total: skus.length,
          inventoryItems,
          ...(nextOffset < skus.length ? {
            next: `https://api.ebay.com/sell/inventory/v1/inventory_item?limit=200&offset=${nextOffset}`,
          } : {}),
        });
      }
      const sku = url.searchParams.get('sku');
      return jsonResponse({ total: 1, offers: [{ offerId: sku, sku, marketplaceId: 'EBAY_US' }] });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority');
      expect(result.itemPages).toBe(3);
      expect(result.offerPages).toBe(skus.length);
      expect(result.offers.map((offer) => offer.sku)).toEqual(skus);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('limits continuation reads to 500 shared pages across SKU workers', async () => {
    let continuationReads = 0;
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse({ total: 2, inventoryItems: [{ sku: 'FIRST' }, { sku: 'SECOND' }] });
      }
      const sku = url.searchParams.get('sku');
      const offset = Number(url.searchParams.get('offset'));
      if (offset > 0) continuationReads += 1;
      url.searchParams.set('offset', String(offset + 1));
      return jsonResponse({
        total: 252,
        offers: [{ offerId: `${sku}-${offset}`, sku, marketplaceId: 'EBAY_US' }],
        ...(offset < 251 ? { next: url.toString() } : {}),
      });
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
      expect(continuationReads).toBe(500);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps one shared 10,000 declared-Offer bound across concurrent workers', async () => {
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse({
          total: 2,
          inventoryItems: [{ sku: 'FIRST' }, { sku: 'SECOND' }],
        });
      }
      const sku = String(url.searchParams.get('sku'));
      const offset = Number(url.searchParams.get('offset'));
      return jsonResponse({
        total: 6_000,
        offers: Array.from({ length: 25 }, (_, index) => ({
          offerId: `${sku}-${offset + index}`,
          sku,
          marketplaceId: 'EBAY_US',
        })),
        next: `https://api.ebay.com/sell/inventory/v1/offer?sku=${sku}&marketplace_id=EBAY_US&limit=25&offset=${offset + 25}`,
      });
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('treats eBay exact 404 / 25713 for a proven inventory SKU as zero offers', async () => {
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/inventory_item')) {
        return jsonResponse({ total: 1, inventoryItems: [{ sku: 'ITEM-WITHOUT-OFFER' }] });
      }
      return new Response(JSON.stringify({
        errors: [{
          errorId: 25713,
          domain: 'API_INVENTORY',
          category: 'Request',
          message: 'provider text is deliberately ignored',
        }],
      }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority');
      expect(result).toMatchObject({ itemPages: 1, offerPages: 1 });
      expect(result.items).toEqual([{ sku: 'ITEM-WITHOUT-OFFER' }]);
      expect(result.offers).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    [400, 25713, 'API_INVENTORY', 'Request'],
    [404, 25710, 'API_INVENTORY', 'Request'],
    [404, 25713, 'OTHER_DOMAIN', 'Request'],
    [404, 25713, 'API_INVENTORY', 'Application'],
  ] as const)(
    'rejects a near-miss empty-offer response: %s / %s / %s / %s',
    async (status, errorId, domain, category) => {
      globalThis.fetch = (async (rawUrl) => {
        const url = new URL(String(rawUrl));
        if (url.pathname.endsWith('/inventory_item')) {
          return jsonResponse({ total: 1, inventoryItems: [{ sku: 'STRICT-SKU' }] });
        }
        return new Response(JSON.stringify({
          errors: [{ errorId, domain, category }],
        }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority'))
          .rejects.toThrow('Live listing catalog is unavailable');
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  it('filters only exact-absent collection entries for unambiguous SKUs', async () => {
    const skus = ['ABSENT', 'PRESENT', 'FAILED', 'LISTED', 'OFFERED', 'UNCOUNTED', 'INACTIVE', 'DUPLICATE'];
    const calls: string[] = [];
    const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.filterExactAbsentInventoryGhosts({
      shopifyVariants: [
        ...skus.map((sku, index) => variant({ sku, variantId: `gid://shopify/ProductVariant/${index + 10}` })),
        variant({ sku: 'DUPLICATE', variantId: 'gid://shopify/ProductVariant/99' }),
      ].map((entry) => entry.sku === 'UNCOUNTED' ? { ...entry, available: null }
        : entry.sku === 'INACTIVE' ? { ...entry, productStatus: 'DRAFT' }
          : entry),
      ebayActiveListings: [active('200', 'LISTED')],
      inventoryItems: skus.map((sku) => item(sku)),
      ebayOffers: [offer({ offerId: 'OFFERED-1', sku: 'OFFERED', listingId: null })],
    }, async (sku) => {
      calls.push(sku);
      if (sku === 'FAILED') throw new Error('redacted provider failure');
      return sku !== 'ABSENT';
    }, async () => []);

    expect(calls.sort()).toEqual(['ABSENT', 'FAILED', 'PRESENT']);
    expect(result.map((entry) => entry.sku)).toEqual([
      'PRESENT', 'FAILED', 'LISTED', 'OFFERED', 'UNCOUNTED', 'INACTIVE', 'DUPLICATE',
    ]);
  });

  it('drops sold-out warnings only when the exact item is absent, with no offer or active listing', async () => {
    const variants = [
      variant({ sku: 'SOLD-OUT-CAMERA', available: 0, productStatus: 'ARCHIVED' }),
      variant({ sku: 'SOLD-OUT-BAG', available: 0, variantId: 'gid://shopify/ProductVariant/2' }),
      variant({ sku: 'REAL-ITEM', available: 0, variantId: 'gid://shopify/ProductVariant/3' }),
      variant({ sku: 'WITH-OFFER', available: 0, variantId: 'gid://shopify/ProductVariant/4' }),
      variant({ sku: 'WITH-LISTING', available: 0, variantId: 'gid://shopify/ProductVariant/5' }),
    ];
    const items = variants.map((entry) => item(entry.sku));
    const activeListings = [active('200', 'WITH-LISTING')];
    const offers = [offer({ sku: 'WITH-OFFER', status: 'UNPUBLISHED', listingId: null, listingStatus: null })];
    const exactRead = vi.fn(async () => true);
    const bulkRead = vi.fn(async (skus: readonly string[]) => skus.filter((sku) => sku !== 'REAL-ITEM'));

    expect(snapshot({ variants, items, active: activeListings, offers }).summary.attention).toBe(4);
    const filtered = await LIVE_LISTING_CATALOG_SOURCE_TESTING.filterExactAbsentInventoryGhosts({
      shopifyVariants: variants,
      ebayActiveListings: activeListings,
      inventoryItems: items,
      ebayOffers: offers,
    }, exactRead, bulkRead);
    const refreshed = snapshot({ variants, items: filtered, active: activeListings, offers });

    expect(exactRead).not.toHaveBeenCalled();
    expect(bulkRead).toHaveBeenCalledExactlyOnceWith(['SOLD-OUT-CAMERA', 'SOLD-OUT-BAG', 'REAL-ITEM']);
    expect(refreshed.rows.map((row) => row.shopify?.sku).sort()).toEqual(['REAL-ITEM', 'WITH-LISTING', 'WITH-OFFER']);
    expect(refreshed.summary).toMatchObject({ attention: 2, active: 1, readyToList: 0 });
  });

  it('keeps sold-out inventory entries when multiple Shopify variants share the SKU', async () => {
    const exactRead = vi.fn(async () => false);
    const bulkRead = vi.fn(async () => ['SHARED-SKU']);
    const items = [item('SHARED-SKU')];
    const filtered = await LIVE_LISTING_CATALOG_SOURCE_TESTING.filterExactAbsentInventoryGhosts({
      shopifyVariants: [
        variant({ sku: 'SHARED-SKU', available: 0, productStatus: 'ARCHIVED' }),
        variant({ sku: 'SHARED-SKU', available: 0, variantId: 'gid://shopify/ProductVariant/2' }),
      ],
      ebayActiveListings: [],
      inventoryItems: items,
      ebayOffers: [],
    }, exactRead, bulkRead);

    expect(exactRead).not.toHaveBeenCalled();
    expect(bulkRead).not.toHaveBeenCalled();
    expect(filtered).toEqual(items);
  });

  it('bounds exact collection-ghost probes to twenty with four in flight', async () => {
    const count = LIVE_LISTING_CATALOG_SOURCE_TESTING.EXACT_INVENTORY_GHOST_PROBE_LIMIT + 5;
    const skus = Array.from({ length: count }, (_, index) => `GHOST-${index}`);
    let calls = 0;
    let inFlight = 0;
    let maximumInFlight = 0;
    const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.filterExactAbsentInventoryGhosts({
      shopifyVariants: skus.map((sku, index) => variant({
        sku, variantId: `gid://shopify/ProductVariant/${index + 100}`,
      })),
      ebayActiveListings: [],
      inventoryItems: skus.map((sku) => item(sku)),
      ebayOffers: [],
    }, async () => {
      calls += 1;
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      await new Promise((resolve) => { setTimeout(resolve, 2); });
      inFlight -= 1;
      return false;
    }, async () => []);

    expect(calls).toBe(LIVE_LISTING_CATALOG_SOURCE_TESTING.EXACT_INVENTORY_GHOST_PROBE_LIMIT);
    expect(maximumInFlight).toBe(
      LIVE_LISTING_CATALOG_SOURCE_TESTING.EXACT_INVENTORY_GHOST_PROBE_CONCURRENCY,
    );
    expect(result.map((entry) => entry.sku)).toEqual(skus.slice(20));
  });

  it('checks all 456 eligible sold-out rows in bounded batches and keeps unknown results', async () => {
    const skus = Array.from({ length: 456 }, (_, index) => `SOLD-${index}`);
    const bulkRead = vi.fn(async (batch: readonly string[]) => {
      if (batch.includes('SOLD-25')) throw new Error('provider temporarily unavailable');
      return batch.filter((sku) => sku !== 'SOLD-455');
    });
    const remaining = await LIVE_LISTING_CATALOG_SOURCE_TESTING.filterExactAbsentInventoryGhosts({
      shopifyVariants: skus.map((sku, index) => variant({
        sku, variantId: `gid://shopify/ProductVariant/${index + 100}`, available: 0,
      })),
      ebayActiveListings: [],
      inventoryItems: skus.map((sku) => item(sku)),
      ebayOffers: [],
    }, async () => true, bulkRead);

    expect(bulkRead).toHaveBeenCalledTimes(19);
    expect(bulkRead.mock.calls.every(([batch]) => batch.length <= 25)).toBe(true);
    expect(bulkRead.mock.calls.flat(2)).toEqual(skus);
    expect(remaining.map(({ sku }) => sku)).toEqual([...skus.slice(25, 50), 'SOLD-455']);
  });

  it('accepts only an exact per-SKU Inventory not-found result from the bulk read', async () => {
    const itemNotFound = { errorId: 25702, domain: 'API_INVENTORY' };
    const request = vi.fn(async (_url: unknown, _init: unknown) => new Response(JSON.stringify({ responses: [
      { sku: 'ABSENT', statusCode: 404, errors: [itemNotFound] },
      { sku: 'PRESENT', statusCode: 200, inventoryItem: { sku: 'PRESENT' } },
      { sku: 'OTHER-ERROR', statusCode: 404, errors: [{ ...itemNotFound, errorId: 25710 }] },
    ] }), { status: 207 }));
    const skus = ['ABSENT', 'PRESENT', 'OTHER-ERROR'];
    try {
      globalThis.fetch = request as typeof fetch;
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.readAbsentInventoryItems('fixture-token', skus))
        .resolves.toEqual(['ABSENT']);
      expect(request).toHaveBeenCalledWith(
        'https://api.ebay.com/sell/inventory/v1/bulk_get_inventory_item',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ requests: skus.map((sku) => ({ sku })) }) }),
      );
      request.mockImplementationOnce(async () => jsonResponse({ responses: [
        { sku: 'ABSENT', statusCode: 404, errors: [itemNotFound] },
        { sku: 'PRESENT', statusCode: 200 },
        { sku: 'PRESENT', statusCode: 404, errors: [itemNotFound] },
      ] }));
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.readAbsentInventoryItems('fixture-token', skus))
        .rejects.toThrow('Live listing catalog is unavailable');
      request.mockResolvedValueOnce(new Response('{}', { status: 503 }));
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.readAbsentInventoryItems('fixture-token', skus))
        .rejects.toThrow('Live listing catalog is unavailable');
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('accepts exact Inventory 404 as absent and requires a matching SKU on success', async () => {
    try {
      globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.exactInventoryItemExists('authority', 'SKU-1'))
        .resolves.toBe(false);

      globalThis.fetch = (async () => jsonResponse({ sku: 'SKU-1' })) as typeof fetch;
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.exactInventoryItemExists('authority', 'SKU-1'))
        .resolves.toBe(true);

      globalThis.fetch = (async () => jsonResponse({ sku: 'OTHER' })) as typeof fetch;
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.exactInventoryItemExists('authority', 'SKU-1'))
        .rejects.toThrow('Live listing catalog is unavailable');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    ['partial-items', 'EBAY_US', 'OFFER-1'],
    ['wrong-marketplace', 'EBAY_GB', 'OFFER-1'],
    ['duplicate-offer', 'EBAY_US', 'OFFER-1'],
    ['wrong-next', 'EBAY_US', 'OFFER-1'],
  ] as const)('rejects incomplete or ambiguous Inventory coverage: %s', async (mode, marketplace, offerId) => {
    globalThis.fetch = (async (rawUrl) => {
      const url = new URL(String(rawUrl));
      const offset = Number(url.searchParams.get('offset'));
      if (url.pathname.endsWith('/inventory_item')) {
        if (mode === 'partial-items') return jsonResponse({ total: 2, inventoryItems: [{ sku: 'FIRST' }] });
        return jsonResponse({ total: 1, inventoryItems: [{ sku: 'FIRST' }] });
      }
      if (mode === 'wrong-next' && offset === 0) {
        return jsonResponse({
          total: 2,
          offers: [{ offerId, sku: 'FIRST', marketplaceId: marketplace }],
          next: 'https://api.ebay.com/sell/inventory/v1/offer?sku=OTHER&marketplace_id=EBAY_US&limit=25&offset=1',
        });
      }
      const id = mode === 'duplicate-offer' ? offerId : `OFFER-${offset + 1}`;
      const body = {
        total: mode === 'duplicate-offer' ? 2 : 1,
        offers: [{ offerId: id, sku: 'FIRST', marketplaceId: marketplace }],
        ...(mode === 'duplicate-offer' && offset === 0 ? {
          next: 'https://api.ebay.com/sell/inventory/v1/offer?sku=FIRST&marketplace_id=EBAY_US&limit=25&offset=1',
        } : {}),
      };
      return jsonResponse(body);
    }) as typeof fetch;
    try {
      await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority'))
        .rejects.toThrow('Live listing catalog is unavailable');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('requests exactly base and sell.inventory and validates the eBay token envelope', async () => {
    let capturedBody = '';
    const auth: RuntimeAuthMaterial = {
      shopifyAccessToken: 'shop-authority',
      ebayRefreshToken: 'refresh-authority',
      ebayAppId: 'app-id',
      ebayCertId: 'cert-id',
    };
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify({
        access_token: 'transient',
        expires_in: 7200,
        token_type: 'User Access Token',
      }), { status: 200 });
    }) as typeof fetch;
    await expect(exchangeRuntimeEbayToken(auth, fetchImpl)).resolves.toEqual({
      accessToken: 'transient', expiresIn: 7200,
    });
    const parsed = new URLSearchParams(capturedBody);
    expect(parsed.get('scope')?.split(' ')).toEqual([
      'https://api.ebay.com/oauth/api_scope',
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
    ]);
    expect(parsed.get('grant_type')).toBe('refresh_token');

    const wrongType = (async () => new Response(JSON.stringify({
      access_token: 'transient', expires_in: 7200, token_type: 'Bearer',
    }), { status: 200 })) as typeof fetch;
    await expect(exchangeRuntimeEbayToken(auth, wrongType)).rejects.toThrow(
      'Live listing catalog is unavailable',
    );
  });

  // Incident #228: Publish All skipped two ready items with
  // workspace_catalog_stale because the census failed and the forced re-read
  // failed too. A throttled or overloaded read is a "try again", not an
  // incomplete census; it is retried a bounded number of times.
  describe('transient census reads (incident #228)', () => {
    const throttled = () => jsonResponse({
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
    });
    const status = (code: number) => new Response('{}', { status: code });
    const withPause = async (body: () => Promise<void>) => {
      LIVE_LISTING_CATALOG_SOURCE_TESTING.setCensusRetryPauseForTests(0);
      try {
        await body();
      } finally {
        LIVE_LISTING_CATALOG_SOURCE_TESTING.setCensusRetryPauseForTests(null);
        globalThis.fetch = originalFetch;
      }
    };
    const shopifyWith = (variantPage: (call: number) => Response) => {
      let calls = 0;
      globalThis.fetch = (async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { operationName: string };
        if (request.operationName === 'RuntimeListingCatalogPreflight') return jsonResponse(shopifyPreflight);
        calls += 1;
        return variantPage(calls);
      }) as typeof fetch;
      return () => calls;
    };
    const page = () => jsonResponse({ data: { productVariants: {
      nodes: [shopifyNode(1, 'AFTER-THROTTLE')],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } });

    it('retries a Shopify page answered THROTTLED (200) or 429 and completes the census', async () => {
      await withPause(async () => {
        const calls = shopifyWith((call) => (call === 1 ? throttled() : call === 2 ? status(429) : page()));
        const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority');
        expect(result.variants.map((entry) => entry.sku)).toEqual(['AFTER-THROTTLE']);
        expect(calls()).toBe(3);
      });
    });

    it('still fails closed when Shopify stays throttled, after exactly the bounded attempts', async () => {
      await withPause(async () => {
        const calls = shopifyWith(() => throttled());
        await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority'))
          .rejects.toThrow('Live listing catalog is unavailable');
        expect(calls()).toBe(LIVE_LISTING_CATALOG_SOURCE_TESTING.CENSUS_READ_ATTEMPTS);
      });
    });

    it('never retries a non-throttle Shopify error or a 4xx', async () => {
      await withPause(async () => {
        const mixed = shopifyWith(() => jsonResponse({ errors: [
          { extensions: { code: 'THROTTLED' } }, { extensions: { code: 'ACCESS_DENIED' } },
        ] }));
        await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority')).rejects.toThrow();
        expect(mixed()).toBe(1);
        const forbidden = shopifyWith(() => status(403));
        await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureShopify('authority')).rejects.toThrow();
        expect(forbidden()).toBe(1);
      });
    });

    it('retries an eBay Inventory 429/503 but not a 400', async () => {
      await withPause(async () => {
        let offerCalls = 0;
        let itemCalls = 0;
        globalThis.fetch = (async (rawUrl) => {
          const url = new URL(String(rawUrl));
          if (url.pathname.endsWith('/inventory_item')) {
            itemCalls += 1;
            return itemCalls === 1 ? status(429)
              : jsonResponse({ total: 1, inventoryItems: [{ sku: 'RETRIED-SKU' }] });
          }
          offerCalls += 1;
          return offerCalls === 1 ? status(503) : jsonResponse({ total: 0, offers: [] });
        }) as typeof fetch;
        const result = await LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority');
        expect(result.items).toEqual([{ sku: 'RETRIED-SKU' }]);
        expect([itemCalls, offerCalls]).toEqual([2, 2]);

        let badCalls = 0;
        globalThis.fetch = (async () => {
          badCalls += 1;
          return status(400);
        }) as typeof fetch;
        await expect(LIVE_LISTING_CATALOG_SOURCE_TESTING.captureInventory('authority')).rejects.toThrow();
        expect(badCalls).toBe(1);
      });
    });
  });
});
