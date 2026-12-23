import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type {
  AuthoritativeListingItem,
  AuthoritativeListingsResponse,
} from './hooks/useAuthoritativeListings';
import {
  canClearEbayDraft,
  formatElapsed,
  publishProgressTitle,
  formatListingPrice,
  formatListingQuantity,
  formatVerifiedAt,
  isHistoricalBackfillProtected,
  isLiveCatalogResponse,
  isMigrationPolicyAvailable,
  LISTING_FILTERS,
  listingActionLabel,
  listingAttentionText,
  listingRelistRequest,
  listingFilterOptions,
  listingSkuLabel,
  listingStatusLabel,
  listingStatusTone,
  verifiedEbayListingUrl,
  verifiedListingImageUrl,
  verifiedShopifyProductUrl,
} from './operator-ui';
import { isListingWorkspaceResponse } from './hooks/useListingWorkspace';

const listing = (overrides: Partial<AuthoritativeListingItem> = {}): AuthoritativeListingItem => ({
  id: 'shopify-variant:gid://shopify/ProductVariant/1',
  shopify: {
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
    sku: 'CAN3570-U119',
    title: 'Canon 35-70mm',
    variantTitle: 'Default Title',
    productStatus: 'ACTIVE',
    primaryImageUrl: 'https://cdn.shopify.com/example.jpg',
    imageCount: 6,
    available: 1,
    price: { amount: '39.95', currency: 'USD' },
  },
  ebay: {
    sku: 'CAN3570-U119',
    state: 'active',
    listingId: '147502608418',
    offerId: null,
    url: 'https://www.ebay.com/itm/147502608418',
    activeMatchCount: 1,
    inventoryItemCount: 0,
    offerCount: 0,
    unpublishedArtifactCount: 0,
  },
  lifecycleStatus: 'active',
  lastVerifiedAtUtc: '2026-08-13T17:30:00.000Z',
  audit: {
    verified: true,
    evidenceState: 'live_verified',
    unresolvedCount: 0,
    attentionReasons: [],
    recoverySupported: false,
    currentRemoteStateVerified: true,
  },
  ...overrides,
});

const response = (
  overrides: Partial<AuthoritativeListingsResponse> = {},
): AuthoritativeListingsResponse => ({
  schemaVersion: 3,
  data: [listing()],
  total: 1,
  limit: 25,
  offset: 0,
  source: 'shopify-admin-graphql+ebay-active-listings',
  evidenceKind: 'live_read',
  authoritative: true,
  remoteReadPerformed: true,
  externalWritesPerformed: 0,
  observedAtUtc: '2026-08-13T17:30:00.000Z',
  summary: { active: 1, notListed: 0, attention: 0, unknown: 0, totalInStock: 1, totalVisible: 1 },
  coverage: {
    shopify: {
      source: 'shopify-admin-graphql',
      storeDomain: 'usedcameragear.myshopify.com',
      shopId: 'gid://shopify/Shop/1',
      observedAtUtc: '2026-08-13T17:30:00.000Z',
      paginationComplete: true,
      variantPageCount: 1,
      totalVariantsCaptured: 1,
      positiveStockVariants: 1,
      excludedZeroInventory: 0,
      excludedUnknownInventory: 0,
      productStatusCounts: { ACTIVE: 1 },
    },
    ebay: {
      source: 'ebay-trading-api+ebay-inventory-api',
      marketplaceId: 'EBAY_US',
      sellerAccountVerified: true,
      observedAtUtc: '2026-08-13T17:30:00.000Z',
      trading: { paginationComplete: true, pageCount: 1, activeListingCount: 1 },
      inventory: {
        inventoryItemsComplete: true,
        inventoryItemPageCount: 1,
        inventoryItemCount: 0,
        offersComplete: true,
        offerPageCount: 1,
        offerCount: 0,
        unpublishedArtifactsChecked: true,
      },
    },
    join: {
      key: 'exact_raw_sku',
      missingShopifySkuCount: 0,
      duplicateShopifySkuCount: 0,
      shopifyNearCollisionCount: 0,
      ebayNearCollisionCount: 0,
      ambiguousActiveMatchCount: 0,
      unpublishedArtifactSkuCount: 0,
      zeroStockActiveShopifyCount: 0,
      unmatchedEbaySkuCount: 0,
      unmatchedEbayListingCount: 0,
    },
  },
  freshness: { state: 'fresh', ageMs: 0, maxAgeMs: 300_000 },
  ...overrides,
});

describe('stocked listings operator UI', () => {
  it('uses one compact filter for the operator listing states', () => {
    expect(LISTING_FILTERS).toEqual([
      { label: 'All', value: 'all' },
      { label: 'Fix needed', value: 'attention' },
      { label: 'Not on eBay', value: 'not_listed' },
      { label: 'On eBay', value: 'active' },
      { label: 'Sold out', value: 'sold_out' },
      { label: 'Checking', value: 'unknown' },
    ]);
    expect(listingFilterOptions(response().summary)).toEqual([
      { label: 'All (1)', value: 'all' },
      { label: 'Fix needed (0)', value: 'attention' },
      { label: 'Not on eBay (0)', value: 'not_listed' },
      { label: 'On eBay (1)', value: 'active' },
      { label: 'Sold out (0)', value: 'sold_out' },
      { label: 'Checking (0)', value: 'unknown' },
    ]);
  });

  it('keeps truthful temporal labels and review-only actions', () => {
    expect(listingStatusLabel('active')).toBe('On eBay');
    expect(listingStatusLabel('not_listed')).toBe('Not on eBay');
    expect(listingStatusLabel('unknown')).toBe('Checking…');
    expect(listingStatusLabel('attention')).toBe('Fix needed');
    expect(listingStatusLabel('sold_out')).toBe('Sold out · offer retained');
    expect(listingActionLabel('active')).toBe('View');
    expect(listingActionLabel('not_listed')).toBe('Review');
    expect(listingActionLabel('attention')).toBe('Details');
    expect(listingStatusTone('attention')).toBe('critical');
    expect(verifiedEbayListingUrl('147502608418', 'https://www.ebay.com/itm/147502608418')).toBe(
      'https://www.ebay.com/itm/147502608418',
    );
    expect(verifiedEbayListingUrl('147502608418', 'https://evil.test/itm/147502608418')).toBeNull();
  });

  it('formats source price, inventory, SKU, and update time without inventing values', () => {
    expect(formatListingPrice(listing().shopify?.price ?? null)).toBe('$39.95');
    expect(listing().shopify?.available).toBe(1);
    expect(listingSkuLabel('')).toBe('Missing SKU');
    expect(formatVerifiedAt('not-a-date')).toBe('Update unavailable');
    expect(formatVerifiedAt('2026-08-13T17:30:00.000Z')).toMatch(/^Updated /);
    expect(formatListingQuantity(null)).toBe('—');
  });

  it('supports eBay-only rows and rejects stale-state lies', () => {
    const ebayOnly = listing({
      id: 'ebay-listing:147502608418:sku:CAN3570-U119',
      shopify: null,
      lifecycleStatus: 'attention',
      ebay: { ...listing().ebay, state: 'attention' },
      audit: {
        ...listing().audit,
        unresolvedCount: 1,
        attentionReasons: ['ebay_active_without_shopify_variant'],
      },
    });
    expect(isLiveCatalogResponse(response({
      data: [ebayOnly],
      summary: { active: 0, notListed: 0, attention: 1, unknown: 0, totalInStock: 1, totalVisible: 1 },
    }))).toBe(true);
    expect(isLiveCatalogResponse(response({
      authoritative: false,
      freshness: { state: 'stale', ageMs: 300_001, maxAgeMs: 300_000 },
    }))).toBe(false);

    const refreshFailedRow = listing({
      lifecycleStatus: 'unknown',
      ebay: { ...listing().ebay, state: 'unknown' },
      audit: {
        ...listing().audit,
        verified: false,
        evidenceState: 'stale',
        unresolvedCount: 1,
        attentionReasons: ['source_refresh_failed'],
        currentRemoteStateVerified: false,
      },
    });
    expect(isLiveCatalogResponse(response({
      authoritative: false,
      freshness: { state: 'refresh_failed', ageMs: 1_000, maxAgeMs: 300_000 },
      data: [refreshFailedRow],
      summary: {
        active: 0, notListed: 0, attention: 0, unknown: 1,
        totalInStock: 1, totalVisible: 1,
      },
    }))).toBe(true);
    expect(listingAttentionText(refreshFailedRow)).toBe('Current state unavailable');
  });

  it('shows an unsupported create SKU as a review issue and keeps the catalog readable', () => {
    const row = listing({
      lifecycleStatus: 'attention',
      shopify: { ...listing().shopify!, sku: 'TEST/B-OB' },
      ebay: { ...listing().ebay, sku: 'TEST/B-OB', state: 'attention', listingId: null, url: null, activeMatchCount: 0 },
      audit: { ...listing().audit, unresolvedCount: 1, attentionReasons: ['shopify_sku_unsupported'] },
    });
    expect(isLiveCatalogResponse(response({
      data: [row], summary: { ...response().summary, active: 0, attention: 1 },
    }))).toBe(true);
    expect(listingAttentionText(row)).toContain('Check the eBay custom label');
    expect(canClearEbayDraft(row)).toBe(false);
  });

  it('shows the first authoritative reason for attention', () => {
    expect(listingAttentionText(listing())).toBeNull();
    expect(listingAttentionText(listing({
      lifecycleStatus: 'attention',
      ebay: { ...listing().ebay, state: 'attention', activeMatchCount: 2 },
      audit: {
        ...listing().audit,
        unresolvedCount: 1,
        attentionReasons: ['ebay_multiple_active_matches'],
      },
    }))).toBe('More than one eBay listing uses this SKU');
    expect(listingAttentionText(listing({
      lifecycleStatus: 'attention',
      ebay: { ...listing().ebay, state: 'attention', unpublishedArtifactCount: 1 },
      audit: {
        ...listing().audit,
        unresolvedCount: 1,
        attentionReasons: ['ebay_unpublished_artifact'],
      },
    }))).toBe('Leftover eBay draft data to clean up');
  });

  it('binds the relist action to an exact restocked offer and never treats it as cleanup', () => {
    const target = {
      listingId: '147502608418', offerId: '1234', status: 'UNPUBLISHED', listingStatus: 'ENDED',
    } as const;
    const restocked = listing({
      lifecycleStatus: 'attention', readyToList: false,
      shopify: { ...listing().shopify!, productTags: [] },
      audit: { ...listing().audit, unresolvedCount: 1, attentionReasons: ['ebay_unpublished_artifact'] },
      ebay: {
        ...listing().ebay, state: 'attention', listingId: null, url: null, activeMatchCount: 0,
        inventoryItemCount: 1, offerCount: 1, unpublishedArtifactCount: 2,
        artifactOfferStates: ['UNPUBLISHED / ENDED'], restockOffer: target,
      },
    });
    expect(listingRelistRequest(restocked)).toEqual({
      catalogId: restocked.id, sku: 'CAN3570-U119', ...target, price: '39.95', quantity: 1,
    });
    expect(listingAttentionText(restocked)).toBe('Previous eBay listing ended');
    expect(canClearEbayDraft(restocked)).toBe(false);
    const { ebay, shopify, audit } = restocked;
    const published = {
      ...restocked, ebay: {
        ...ebay, listingId: target.listingId, offerId: target.offerId, activeMatchCount: 1,
        artifactOfferStates: ['PUBLISHED / OUT_OF_STOCK'],
        restockOffer: { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' } as const,
      },
    };
    expect(listingRelistRequest(published)).toMatchObject({ status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' });
    expect(canClearEbayDraft(published)).toBe(false);

    for (const blocked of [
      { ...restocked, heldFromEbay: true },
      { ...restocked, shopify: { ...shopify!, productTags: ['no-ebay'] } },
      { ...restocked, shopify: { ...shopify!, available: 0 } },
      { ...restocked, audit: { ...audit, verified: false } },
      { ...restocked, ebay: { ...ebay, restockOffer: undefined } },
      { ...restocked, ebay: { ...ebay, offerCount: 2 } },
      { ...published, ebay: { ...published.ebay, offerId: '9999' } },
      { ...published, ebay: { ...published.ebay, listingId: '9999' } },
    ]) {
      expect(listingRelistRequest(blocked)).toBeNull();
      expect(canClearEbayDraft(blocked)).toBe(false);
    }

    const draft = { ...restocked, ebay: {
      ...ebay, offerId: '1234', artifactOfferStates: ['UNPUBLISHED'], restockOffer: undefined,
    } };
    expect(listingRelistRequest(draft)).toBeNull();
    expect(canClearEbayDraft(draft)).toBe(true);
    expect(canClearEbayDraft({ ...draft, ebay: {
      ...draft.ebay, offerId: null, offerCount: 0, artifactOfferStates: [], unpublishedArtifactCount: 1,
    } })).toBe(true);
  });

  it('accepts a sold-out active row beside leftover eBay data, never a stocked one (L133)', () => {
    const soldOut = (available: number) => listing({
      shopify: { ...listing().shopify!, available },
      ebay: { ...listing().ebay, inventoryItemCount: 1, offerCount: 1, unpublishedArtifactCount: 2 },
    });
    const zeroStockCoverage = {
      ...response().coverage,
      shopify: { ...response().coverage.shopify, positiveStockVariants: 0, excludedZeroInventory: 1 },
    };
    expect(isLiveCatalogResponse(response({
      data: [soldOut(0)],
      summary: { ...response().summary, totalInStock: 0 },
      coverage: zeroStockCoverage,
    }))).toBe(true);
    expect(isLiveCatalogResponse(response({ data: [soldOut(1)] }))).toBe(false);
  });

  it('fails closed on malformed, incomplete, empty, or inconsistent catalog responses', () => {
    expect(isLiveCatalogResponse(response())).toBe(true);
    expect(isLiveCatalogResponse(response({ data: [], total: 0 }))).toBe(true);
    expect(isLiveCatalogResponse(response({
      data: [],
      total: 0,
      summary: { active: 0, notListed: 0, attention: 0, unknown: 0, totalInStock: 0, totalVisible: 0 },
      coverage: {
        ...response().coverage,
        shopify: { ...response().coverage.shopify, positiveStockVariants: 0 },
      },
    }))).toBe(true);
    expect(isLiveCatalogResponse(response({
      summary: { active: 1, notListed: 1, attention: 0, unknown: 0, totalInStock: 1, totalVisible: 1 },
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      coverage: {
        ...response().coverage,
        ebay: {
          ...response().coverage.ebay,
          inventory: {
            ...response().coverage.ebay.inventory,
            offersComplete: false as true,
          },
        },
      },
    }))).toBe(false);
    const stockItem = listing().shopify;
    expect(stockItem).not.toBeNull();
    expect(isLiveCatalogResponse(response({
      data: [listing({ shopify: { ...stockItem!, available: 0 } })],
      coverage: {
        ...response().coverage,
        shopify: { ...response().coverage.shopify, positiveStockVariants: 0 },
      },
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({ ebay: { ...listing().ebay, activeMatchCount: Number.NaN } })],
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({ ebay: { ...listing().ebay, unpublishedArtifactCount: 1 } })],
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({
        ebay: {
          ...listing().ebay,
          inventoryItemCount: 1,
          offerCount: 0,
          offerId: null,
        },
      })],
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({
        ebay: {
          ...listing().ebay,
          inventoryItemCount: 99,
          offerCount: 99,
          offerId: 'offer-99',
        },
      })],
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({
        ebay: {
          ...listing().ebay,
          inventoryItemCount: 1,
          offerCount: 1,
          offerId: '234942877011',
        },
      })],
    }))).toBe(true);
    expect(isLiveCatalogResponse(response({
      data: [listing(), listing()],
      total: 2,
      summary: { active: 2, notListed: 0, attention: 0, unknown: 0, totalInStock: 2, totalVisible: 2 },
      coverage: {
        ...response().coverage,
        shopify: { ...response().coverage.shopify, positiveStockVariants: 2 },
      },
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({
        lifecycleStatus: 'attention',
        ebay: { ...listing().ebay, state: 'attention' },
        audit: {
          ...listing().audit,
          unresolvedCount: 1,
          attentionReasons: ['unknown_reason' as 'ebay_unpublished_artifact'],
        },
      })],
      summary: { active: 0, notListed: 0, attention: 1, unknown: 0, totalInStock: 1, totalVisible: 1 },
    }))).toBe(false);
    expect(isLiveCatalogResponse(response({
      data: [listing({
        lifecycleStatus: 'not_listed',
        ebay: {
          ...listing().ebay,
          state: 'not_listed',
          listingId: null,
          offerId: null,
          url: null,
          activeMatchCount: 0,
          offerCount: 1,
          unpublishedArtifactCount: 1,
        },
      })],
      summary: { active: 0, notListed: 1, attention: 0, unknown: 0, totalInStock: 1, totalVisible: 1 },
    }))).toBe(false);
  });

  it('queries exact IDs, marks placeholder rows as stale, and treats exact-ID misses as unavailable', () => {
    const hookSource = readFileSync(
      fileURLToPath(new URL('./hooks/useAuthoritativeListings.ts', import.meta.url)),
      'utf8',
    );
    expect(hookSource).toContain("searchParams.set('id', params.id)");
    expect(hookSource).toContain('query.data && listing');
    // placeholderData is permitted ONLY together with a truthful staleness
    // marker: while previous rows are shown during a search/filter/page
    // load, the Listings page must say so instead of presenting them as the
    // current result (the hazard the previous outright ban protected
    // against, without the blank-spinner-per-keystroke it caused).
    if (/keepPreviousData|placeholderData/.test(hookSource)) {
      const listingsSource = readFileSync(
        fileURLToPath(new URL('./pages/Listings.tsx', import.meta.url)),
        'utf8',
      );
      expect(listingsSource).toContain('isPlaceholderData');
    }
  });

  it('keeps the desktop and mobile listings paths and limits Home and Listings to approved actions', () => {
    const listingsSource = readFileSync(
      fileURLToPath(new URL('./pages/Listings.tsx', import.meta.url)),
      'utf8',
    );
    expect(listingsSource).toContain('operator-listings-desktop');
    expect(listingsSource).toContain('operator-listings-mobile');
    expect(listingsSource).toContain("content: 'Review next'");
    expect(listingsSource).toContain('row.ebay.inventoryItemCount === 0');
    expect(listingsSource).toContain('row.ebay.offerCount === 0');
    expect(listingsSource).toContain('row.ebay.unpublishedArtifactCount === 0');
    const home = readFileSync(fileURLToPath(new URL('./pages/Dashboard.tsx', import.meta.url)), 'utf8');
    const priceSync = readFileSync(fileURLToPath(new URL('./hooks/usePriceResync.tsx', import.meta.url)), 'utf8');
    const posts = (source: string) => [...source.matchAll(/apiClient\.post[^(]*\(\s*'([^']+)'/g)]
      .map((match) => match[1]);
    expect(posts(listingsSource)).toEqual(['/listing-publish-all']);
    expect(posts(home)).toEqual([]);
    for (const page of [home, listingsSource]) {
      expect(page).toContain('usePriceResync()');
      expect(page).toContain('prices.action');
      expect(page).toContain('prices.banner');
      expect(page).not.toMatch(/\buseMutation\b|\bfetch\s*\(|apiClient\.(put|delete)/);
    }
    expect(posts(priceSync)).toEqual(['/listing-publish']);
    expect(priceSync).toContain("'/listing-publish', { resyncPrices: true }, { retrySession: false }");
    expect(priceSync).not.toMatch(/\bfetch\s*\(|apiClient\.(put|delete)/);
    expect(listingsSource).not.toMatch(/>\s*Refresh\s*</);
  });

  it('renders compact unavailable states instead of empty success claims', () => {
    for (const page of ['Dashboard', 'Listings', 'ListingDetail', 'Issues', 'Settings']) {
      const pageSource = readFileSync(
        fileURLToPath(new URL(`./pages/${page}.tsx`, import.meta.url)),
        'utf8',
      );
      // An explicit not-current state (any honest wording), never an empty
      // page that reads as success.
      expect(pageSource).toMatch(/unavailable|Checking|not finished|Waiting for/i);
    }
  });

  it('renders only verified HTTPS image hosts', () => {
    expect(verifiedListingImageUrl('https://cdn.shopify.com/example.jpg')).toBe(
      'https://cdn.shopify.com/example.jpg',
    );
    expect(verifiedListingImageUrl('http://cdn.shopify.com/example.jpg')).toBeNull();
    expect(verifiedListingImageUrl('https://cdn.shopify.com.evil.test/example.jpg')).toBeNull();
    expect(verifiedListingImageUrl(null)).toBeNull();
  });

  it('keeps migration safety badges fail closed', () => {
    expect(isMigrationPolicyAvailable({
      phase: 'marketplace-connect-incumbent',
      effectiveMode: 'shadow-read-only',
      historicalBackfillAllowed: false,
    })).toBe(true);
    expect(isMigrationPolicyAvailable({ historicalBackfillAllowed: false })).toBe(false);
    expect(isHistoricalBackfillProtected({ historicalBackfillAllowed: false })).toBe(true);
    expect(isHistoricalBackfillProtected(undefined)).toBe(false);
  });

  // MigrationSafety.tsx was removed in the 2026-09-10 simplification: it was
  // unreachable from every route, and its copy described the pre-cutover
  // shadow phase.

  it('validates the listing workspace identity and remains read only', () => {
    const catalog = listing();
    const workspace = {
      schemaVersion: 1,
      evidence: {
        catalogObservedAtUtc: '2026-08-13T17:30:00.000Z',
        detailObservedAtUtc: null,
        freshness: 'live',
        backgroundRefreshSeconds: 60,
        remoteReadPerformed: false,
        externalWritesPerformed: 0,
      },
      catalog: {
        ...catalog,
        lifecycleStatus: 'not_listed',
        ebay: {
          ...catalog.ebay,
          state: 'not_listed',
          listingId: null,
          offerId: null,
          url: null,
          activeMatchCount: 0,
        },
      },
      mapping: {
        state: 'shopify_only',
        joinKey: 'exact_raw_sku',
        shopifyProductId: catalog.shopify?.productId ?? null,
        shopifyVariantId: catalog.shopify?.variantId ?? null,
        inventorySku: catalog.shopify?.sku ?? null,
        offerId: null,
        listingId: null,
        managementModel: 'none',
        ownership: {
          listing: 'unverified',
          mapping: 'unverified',
          price: 'marketplace_connect',
          inventory: 'marketplace_connect',
        },
        editMode: 'read_only',
      },
      ebayDetail: null,
    };
    expect(isListingWorkspaceResponse(workspace, catalog.id)).toBe(true);
    expect(isListingWorkspaceResponse({
      ...workspace,
      mapping: { ...workspace.mapping, editMode: 'write' },
    }, catalog.id)).toBe(false);
    expect(verifiedShopifyProductUrl('gid://shopify/Product/123')).toBe(
      'https://admin.shopify.com/store/usedcameragear/products/123',
    );
    expect(verifiedShopifyProductUrl('gid://shopify/Order/123')).toBeNull();
  });

  it('accepts a SKU-less eBay exception without inventing remote detail', () => {
    const catalog = listing({
      id: 'ebay-listing:147502608418:sku:(missing)',
      shopify: null,
      ebay: {
        ...listing().ebay,
        sku: '',
        state: 'attention',
        offerId: null,
      },
      lifecycleStatus: 'attention',
      audit: {
        ...listing().audit,
        unresolvedCount: 1,
        attentionReasons: ['ebay_active_without_sku'],
      },
    });
    const workspace = {
      schemaVersion: 1,
      evidence: {
        catalogObservedAtUtc: '2026-08-13T17:30:00.000Z',
        detailObservedAtUtc: null,
        freshness: 'live',
        backgroundRefreshSeconds: 60,
        remoteReadPerformed: false,
        externalWritesPerformed: 0,
      },
      catalog,
      mapping: {
        state: 'ebay_only_unmapped',
        joinKey: 'exact_raw_sku',
        shopifyProductId: null,
        shopifyVariantId: null,
        inventorySku: null,
        offerId: null,
        listingId: '147502608418',
        managementModel: 'none',
        ownership: {
          listing: 'unverified',
          mapping: 'unverified',
          price: 'marketplace_connect',
          inventory: 'marketplace_connect',
        },
        editMode: 'read_only',
      },
      ebayDetail: null,
    };
    expect(isListingWorkspaceResponse(workspace, catalog.id)).toBe(true);
    expect(isListingWorkspaceResponse({
      ...workspace,
      mapping: { ...workspace.mapping, listingId: '999999999999' },
    }, catalog.id)).toBe(false);
  });

  it('labels price and inventory as synced from Shopify', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./pages/ListingDetail.tsx', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('Owner unverified');
    expect(source).toContain('Price · synced from Shopify');
    expect(source).toContain('Quantity · synced from Shopify');
    expect(source).not.toMatch(/<Badge[^>]*>Marketplace Connect<\/Badge>/u);
  });
});

describe('formatElapsed', () => {
  it('shows seconds, then minutes with padded seconds', () => {
    const now = Date.parse('2026-10-07T18:10:00Z');
    expect(formatElapsed('2026-10-07T18:09:15Z', now)).toBe('45s');
    expect(formatElapsed('2026-10-07T18:06:55Z', now)).toBe('3m 05s');
    expect(formatElapsed('not a date', now)).toBe('');
  });
});


describe('publish progress', () => {
  it('separates loading and scheduled checks from the publish count, including an older server response', () => {
    const loading = { items: [], totalReady: 0, currentSku: null };
    expect(publishProgressTitle(loading)).toBe('Preparing the publish queue');
    for (const status of [{ ...loading, maintenanceSku: 'HASSTUB32-U001' }, { ...loading, currentSku: 'HASSTUB32-U001' }]) {
      expect(publishProgressTitle(status)).toBe('Checking a previous eBay attempt — HASSTUB32-U001');
    }
  });

  it('only numbers items in the ready batch', () => {
    expect(publishProgressTitle({ items: [], totalReady: 2, currentSku: 'CAN70210-U762' }))
      .toBe('Item 1 of 2 — CAN70210-U762');
    expect(publishProgressTitle({ items: [{}], totalReady: 2, currentSku: null })).toBe('1 of 2 items processed');
    expect(publishProgressTitle({ items: [{}], totalReady: 2, currentSku: '2187-U148' }))
      .toBe('Item 2 of 2 — 2187-U148');
  });
});
