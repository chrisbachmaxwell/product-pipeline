import { deriveCondition } from '../shared/condition-tags.js';
import { hasEbayHoldTag } from '../shared/ebay-hold-tag.js';
import { canCreateListingSku } from '../shared/listing-create-sku.js';
import { parseRestockTarget, type RestockTarget } from '../shared/restock-offer.js';

export type LiveListingStatus = 'active' | 'not_listed' | 'sold_out' | 'attention' | 'unknown';

export type ListingAttentionReason =
  | 'shopify_product_not_active'
  | 'shopify_sku_missing'
  | 'shopify_sku_unsupported'
  | 'shopify_sku_duplicate'
  | 'shopify_sku_near_collision'
  | 'ebay_sku_near_collision'
  | 'ebay_multiple_active_matches'
  | 'ebay_unpublished_artifact'
  | 'ebay_inventory_coverage_unavailable'
  | 'ebay_active_without_shopify_variant'
  | 'ebay_active_without_sku'
  | 'shopify_inventory_not_positive'
  | 'source_snapshot_stale'
  | 'source_refresh_failed';

export type CapturedShopifyVariant = Readonly<{
  productId: string;
  variantId: string;
  sku: string;
  title: string;
  variantTitle: string;
  productStatus: string;
  /**
   * Sanitized operator tags (lowercased, bounded); `ready` marks the
   * operator's ready-to-list queue. Optional so pre-existing captures and
   * fixtures stay byte-identical; absent means no tags were observed.
   */
  productTags?: readonly string[];
  primaryImageUrl: string | null;
  imageCount: number;
  available: number | null;
  price: Readonly<{ amount: string; currency: string }>;
}>;

export type CapturedEbayActiveListing = Readonly<{
  listingId: string;
  sku: string;
  /**
   * Optional editor facets already present in the bulk Trading census
   * response. Keys are only set when the capture validated a value; they are
   * never required, so pre-existing captures and fixtures stay byte-identical.
   */
  primaryCategoryId?: string;
  primaryCategoryName?: string;
  fulfillmentPolicyId?: string;
  paymentPolicyId?: string;
  returnPolicyId?: string;
}>;

export type CapturedEbayInventoryItem = Readonly<{ sku: string }>;

export type CapturedEbayOffer = Readonly<{
  offerId: string;
  sku: string;
  status: string | null;
  listingId: string | null;
  listingStatus: string | null;
  /** Optional editor facets already present in the bulk getOffers response. */
  categoryId?: string;
  fulfillmentPolicyId?: string;
  paymentPolicyId?: string;
  returnPolicyId?: string;
  merchantLocationKey?: string;
}>;

/**
 * Per-active-listing editor facet observation aggregated by the listing
 * editor metadata endpoint. Deliberately kept OFF the catalog rows so the
 * row-serving consumers (/api/authoritative-listings, /api/listing-workspace)
 * remain byte-identical and never expose policy or location identifiers.
 */
export type ListingEditorFacetObservation = Readonly<{
  listingId: string;
  categoryId: string | null;
  categoryName: string | null;
  fulfillmentPolicyId: string | null;
  paymentPolicyId: string | null;
  returnPolicyId: string | null;
  merchantLocationKey: string | null;
}>;

export type LiveCatalogCoverage = Readonly<{
  shopify: Readonly<{
    source: 'shopify-admin-graphql';
    storeDomain: string;
    shopId: string;
    observedAtUtc: string;
    paginationComplete: true;
    variantPageCount: number;
    totalVariantsCaptured: number;
    positiveStockVariants: number;
    excludedZeroInventory: number;
    excludedUnknownInventory: number;
    productStatusCounts: Readonly<Record<string, number>>;
  }>;
  ebay: Readonly<{
    source: 'ebay-trading-api+ebay-inventory-api';
    marketplaceId: 'EBAY_US';
    sellerAccountVerified: true;
    observedAtUtc: string;
    trading: Readonly<{
      paginationComplete: true;
      pageCount: number;
      activeListingCount: number;
    }>;
    inventory: Readonly<{
      inventoryItemsComplete: true;
      inventoryItemPageCount: number;
      inventoryItemCount: number;
      offersComplete: true;
      offerPageCount: number;
      offerCount: number;
      unpublishedArtifactsChecked: true;
    }>;
  }>;
  join: Readonly<{
    key: 'exact_raw_sku';
    missingShopifySkuCount: number;
    duplicateShopifySkuCount: number;
    shopifyNearCollisionCount: number;
    ebayNearCollisionCount: number;
    ambiguousActiveMatchCount: number;
    unpublishedArtifactSkuCount: number;
    zeroStockActiveShopifyCount: number;
    unmatchedEbaySkuCount: number;
    unmatchedEbayListingCount: number;
  }>;
}>;

export type LiveListingCatalogRow = Readonly<{
  id: string;
  shopify: Readonly<{
    productId: string;
    variantId: string;
    sku: string;
    title: string;
    variantTitle: string;
    productStatus: string;
    /** Always set on built rows; optional so pre-existing fixtures compile. */
    productTags?: readonly string[];
    primaryImageUrl: string | null;
    imageCount: number;
    available: number | null;
    price: Readonly<{ amount: string; currency: string }>;
  }> | null;
  ebay: Readonly<{
    sku: string;
    state: LiveListingStatus;
    listingId: string | null;
    offerId: string | null;
    url: string | null;
    activeMatchCount: number;
    inventoryItemCount: number;
    offerCount: number;
    unpublishedArtifactCount: number;
    /** Statuses observed on the exact-SKU Inventory offers, for operator review. */
    artifactOfferStates?: readonly string[];
    /** An existing, inactive offer eligible for an operator-confirmed restock only. */
    restockOffer?: Pick<RestockTarget, 'offerId' | 'listingId' | 'status' | 'listingStatus'>;
  }>;
  lifecycleStatus: LiveListingStatus;
  /**
   * The product is ACTIVE with positive known stock, has no active eBay
   * match and no eBay artifacts, and its SKU is publishable and unambiguous (zero attention
   * reasons). Purely computed — never a write trigger. Always set on built
   * rows; optional so pre-existing fixtures compile (absent means false).
   */
  readyToList?: boolean;
  /**
   * Present only on ready rows missing something publish preflight will
   * refuse without. Today the single detectable gap is 'condition' (no
   * recognized condition-… product tag, so the auto-default cannot fill
   * it). The row STAYS in the ready queue — the operator asked to see
   * these with a callout, not to have them hidden (2026-09-11).
   */
  readyToListGaps?: readonly 'condition'[];
  /**
   * Present (true) only when the product carries the operator's `no-ebay`
   * Shopify tag: it is kept out of the ready queue until the tag is removed.
   */
  heldFromEbay?: true;
  lastVerifiedAtUtc: string;
  audit: Readonly<{
    verified: boolean;
    evidenceState: 'live_verified' | 'stale';
    unresolvedCount: number;
    attentionReasons: readonly ListingAttentionReason[];
    recoverySupported: false;
    currentRemoteStateVerified: boolean;
  }>;
}>;

export type LiveListingCatalogSnapshot = Readonly<{
  observedAtUtc: string;
  rows: readonly LiveListingCatalogRow[];
  /** Additive; absent on hand-built snapshots. Never served through row projections. */
  editorFacets?: readonly ListingEditorFacetObservation[];
  /**
   * Additive: the seller's enabled Inventory API merchant location keys,
   * captured once per census. Feeds editor metadata and the location
   * auto-default every create requires.
   */
  merchantLocationKeys?: readonly string[];
  summary: Readonly<{
    active: number;
    notListed: number;
    soldOut?: number;
    attention: number;
    unknown: number;
    totalInStock: number;
    totalVisible: number;
    readyToList: number;
  }>;
  coverage: LiveCatalogCoverage;
}>;

export const MAX_LIVE_LISTING_SNAPSHOT_AGE_MS = 5 * 60_000;

export type LiveListingCatalogPage = Readonly<{
  schemaVersion: 3;
  data: readonly LiveListingCatalogRow[];
  total: number;
  limit: number;
  offset: number;
  summary: LiveListingCatalogSnapshot['summary'];
  source: 'shopify-admin-graphql+ebay-active-listings';
  evidenceKind: 'live_read';
  authoritative: boolean;
  remoteReadPerformed: true;
  externalWritesPerformed: 0;
  observedAtUtc: string;
  freshness: Readonly<{
    state: 'fresh' | 'stale' | 'refresh_failed';
    ageMs: number;
    maxAgeMs: number;
  }>;
  coverage: LiveCatalogCoverage;
}>;

export class LiveListingCatalogError extends Error {
  constructor() {
    super('Live listing catalog is unavailable');
    this.name = 'LiveListingCatalogError';
  }
}

function normalizedSku(value: string): string {
  return value.trim().toLocaleLowerCase('en-US');
}

function groupBy<T>(values: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const groupKey = key(value);
    const group = groups.get(groupKey) ?? [];
    group.push(value);
    groups.set(groupKey, group);
  }
  return groups;
}

function duplicateExactSkus(
  values: readonly { sku: string; productStatus?: string }[],
): Set<string> {
  // An ARCHIVED product's variant can never list or sell, so it cannot
  // create writer ambiguity — only sellable (non-archived) holders count
  // toward a duplicate. Operator case 2026-09-14: the GFX100RF shared its
  // SKU with an archived predecessor and was invisible to every sweep,
  // including end-at-zero, because of the flag.
  const sellable = values.filter((value) => value.sku !== ''
    && (value.productStatus ?? 'ACTIVE').toUpperCase() !== 'ARCHIVED');
  const groups = groupBy(sellable, (value) => value.sku);
  return new Set([...groups].filter(([, group]) => group.length > 1).map(([sku]) => sku));
}

function nearCollisionSkus(
  values: readonly { sku: string; productStatus?: string }[],
): Set<string> {
  const sellable = values.filter((value) => value.sku !== ''
    && (value.productStatus ?? 'ACTIVE').toUpperCase() !== 'ARCHIVED');
  const groups = groupBy(sellable, (value) => normalizedSku(value.sku));
  const collisions = new Set<string>();
  for (const group of groups.values()) {
    if (new Set(group.map((value) => value.sku)).size > 1) {
      for (const value of group) collisions.add(value.sku);
    }
  }
  return collisions;
}

// A POS update can restore a slash that was removed or replaced for eBay.
// These spellings are only evidence to block a new listing. Never use them
// to attribute an offer, match an order, or direct a price or stock change.
function slashAlternatives(key: string): string[] {
  return key.includes('/') ? [key.replaceAll('/', ''), key.replaceAll('/', '-')] : [];
}

function crossSourceNearCollisionShopifySkus(
  shopifyValues: readonly { sku: string }[],
  ebayValues: readonly { sku: string }[],
  activeBySku: ReadonlyMap<string, readonly CapturedEbayActiveListing[]>,
): Set<string> {
  const ebayRawByNormalized = new Map<string, Set<string>>();
  const ebaySlashAlternatives = new Set<string>();
  for (const value of ebayValues) {
    if (value.sku === '') continue;
    const key = normalizedSku(value.sku);
    for (const alternative of slashAlternatives(key)) ebaySlashAlternatives.add(alternative);
    const rawValues = ebayRawByNormalized.get(key) ?? new Set<string>();
    rawValues.add(value.sku);
    ebayRawByNormalized.set(key, rawValues);
  }

  const affectedShopifySkus = new Set<string>();
  for (const value of shopifyValues) {
    if (value.sku === '') continue;
    const key = normalizedSku(value.sku);
    const ebayRawValues = ebayRawByNormalized.get(key);
    // An exact but ended offer must not hide a differently labeled live listing.
    const slashConflict = !activeBySku.has(value.sku) && (ebaySlashAlternatives.has(key)
      || slashAlternatives(key).some((alternative) => ebayRawByNormalized.has(alternative)));
    if (slashConflict || (ebayRawValues && [...ebayRawValues].some((rawSku) => rawSku !== value.sku))) {
      affectedShopifySkus.add(value.sku);
    }
  }
  return affectedShopifySkus;
}

/**
 * One facet observation per unique active listing, merged from the bulk
 * Trading census (preferred, carries the category name) and the bulk offer
 * census (offer categoryId, listing policies, merchant location). Listings
 * where neither capture exposed any facet are omitted entirely.
 */
function buildEditorFacets(
  activeListings: readonly CapturedEbayActiveListing[],
  offers: readonly CapturedEbayOffer[],
): readonly ListingEditorFacetObservation[] {
  const offersByListingId = new Map<string, CapturedEbayOffer>();
  for (const offer of offers) {
    if (offer.listingId !== null && !offersByListingId.has(offer.listingId)) {
      offersByListingId.set(offer.listingId, offer);
    }
  }
  const observations = new Map<string, ListingEditorFacetObservation>();
  for (const listing of activeListings) {
    if (observations.has(listing.listingId)) continue;
    const offer = offersByListingId.get(listing.listingId);
    const categoryId = listing.primaryCategoryId ?? offer?.categoryId ?? null;
    const observation: ListingEditorFacetObservation = Object.freeze({
      listingId: listing.listingId,
      categoryId,
      categoryName: listing.primaryCategoryId !== undefined
        ? listing.primaryCategoryName ?? null
        : null,
      fulfillmentPolicyId: listing.fulfillmentPolicyId ?? offer?.fulfillmentPolicyId ?? null,
      paymentPolicyId: listing.paymentPolicyId ?? offer?.paymentPolicyId ?? null,
      returnPolicyId: listing.returnPolicyId ?? offer?.returnPolicyId ?? null,
      merchantLocationKey: offer?.merchantLocationKey ?? null,
    });
    if (observation.categoryId !== null
      || observation.fulfillmentPolicyId !== null
      || observation.paymentPolicyId !== null
      || observation.returnPolicyId !== null
      || observation.merchantLocationKey !== null) {
      observations.set(listing.listingId, observation);
    }
  }
  return Object.freeze([...observations.values()]);
}

function requireUnique<T>(values: readonly T[], key: (value: T) => string): void {
  const seen = new Set<string>();
  for (const value of values) {
    const identity = key(value);
    if (seen.has(identity)) throw new LiveListingCatalogError();
    seen.add(identity);
  }
}

export function buildLiveListingCatalogSnapshot(input: Readonly<{
  observedAtUtc: string;
  shopifyVariants: readonly CapturedShopifyVariant[];
  ebayActiveListings: readonly CapturedEbayActiveListing[];
  ebayInventoryItems: readonly CapturedEbayInventoryItem[];
  ebayOffers: readonly CapturedEbayOffer[];
  coverage: Omit<LiveCatalogCoverage, 'join'>;
}>): LiveListingCatalogSnapshot {
  if (Number.isNaN(new Date(input.observedAtUtc).getTime())) throw new LiveListingCatalogError();
  const positiveStockVariants = input.shopifyVariants.filter((variant) =>
    variant.available !== null && variant.available > 0).length;
  const nonpositiveStockVariants = input.shopifyVariants.filter((variant) =>
    variant.available !== null && variant.available <= 0).length;
  const unknownStockVariants = input.shopifyVariants.filter((variant) =>
    variant.available === null).length;
  if (input.coverage.shopify.totalVariantsCaptured !== input.shopifyVariants.length
    || input.coverage.shopify.positiveStockVariants !== positiveStockVariants
    || input.coverage.shopify.excludedZeroInventory !== nonpositiveStockVariants
    || input.coverage.shopify.excludedUnknownInventory !== unknownStockVariants
    || input.coverage.ebay.trading.activeListingCount
      !== new Set(input.ebayActiveListings.map((value) => value.listingId)).size
    || input.coverage.ebay.inventory.inventoryItemCount !== input.ebayInventoryItems.length
    || input.coverage.ebay.inventory.offerCount !== input.ebayOffers.length
    || input.shopifyVariants.some((variant) => variant.available !== null
      && !Number.isInteger(variant.available))) throw new LiveListingCatalogError();
  requireUnique(input.shopifyVariants, (value) => value.variantId);
  requireUnique(input.ebayActiveListings, (value) => `${value.listingId}\u0000${value.sku}`);
  requireUnique(input.ebayInventoryItems, (value) => value.sku);
  requireUnique(input.ebayOffers, (value) => value.offerId);

  const duplicateShopify = duplicateExactSkus(input.shopifyVariants);
  // SKUs held by at least one variant that can actually sell. An ARCHIVED
  // variant may keep its eBay join (the just-sold zeroing role below) ONLY
  // when no sellable twin holds the same SKU: with both twins joined to the
  // one listing, the archived twin's 0 ends it while the sellable twin's
  // stock relists it — an end/relist tug-of-war observed in production
  // 2026-09-15 on SKU 16938039-U024 (three listing ids in 24h).
  const sellableSkuHolders = new Set(input.shopifyVariants
    .filter((variant) => variant.sku !== ''
      && variant.productStatus.toUpperCase() !== 'ARCHIVED')
    .map((variant) => variant.sku));
  // The exact restock command requires one visible catalog row for the SKU.
  // An archived twin with stock is still visible even without an eBay join.
  const stockedArchivedSkus = new Set(input.shopifyVariants
    .filter((variant) => variant.productStatus.toUpperCase() === 'ARCHIVED'
      && variant.available !== null && variant.available > 0)
    .map((variant) => variant.sku));
  const nearShopify = nearCollisionSkus(input.shopifyVariants);
  // Incident #196 (L104): SKU-ambiguity flags exist so a write never picks
  // the wrong Shopify twin. When EVERY sellable Shopify holder of a SKU
  // (exact or case-variant) has known stock <= 0, there is no twin to pick:
  // nothing in Shopify can sell the item, so the one live eBay listing must
  // end. Flagging it 'attention' hid exactly that listing from the
  // --end-at-zero sweep (which scans only 'active' rows) while the watchdog,
  // which ignores lifecycle, kept paging OVERSELL_EXPOSURE.
  const sellableVariants = input.shopifyVariants.filter((variant) =>
    variant.sku !== '' && variant.productStatus.toUpperCase() !== 'ARCHIVED');
  const sellableByNormalizedSku = groupBy(sellableVariants, (variant) => normalizedSku(variant.sku));
  const knownSoldOut = (variant: CapturedShopifyVariant): boolean =>
    variant.available !== null && variant.available <= 0;
  const soldOutEverywhere = (variant: CapturedShopifyVariant): boolean => knownSoldOut(variant)
    && (sellableByNormalizedSku.get(normalizedSku(variant.sku)) ?? []).every(knownSoldOut);
  // With exact-duplicate twins all sold out, exactly one keeps the eBay join
  // (lowest variant id), so the listing is ended once, not by two rows.
  const soldOutJoinHolder = new Map<string, string>();
  for (const holder of sellableVariants) {
    const current = soldOutJoinHolder.get(holder.sku);
    if (current === undefined || holder.variantId.localeCompare(current) < 0) {
      soldOutJoinHolder.set(holder.sku, holder.variantId);
    }
  }
  const ebaySkuValues = [
    ...input.ebayActiveListings,
    ...input.ebayInventoryItems,
    ...input.ebayOffers,
  ];
  const nearEbay = nearCollisionSkus(ebaySkuValues);
  const activeBySku = groupBy(input.ebayActiveListings, (value) => value.sku);
  const crossSourceNear = crossSourceNearCollisionShopifySkus(
    input.shopifyVariants,
    ebaySkuValues,
    activeBySku,
  );
  const activeByListingId = groupBy(input.ebayActiveListings, (value) => value.listingId);
  const offersByListingId = groupBy(input.ebayOffers, (value) => value.listingId ?? '');
  const inventoryBySku = groupBy(input.ebayInventoryItems, (value) => value.sku);
  const offersBySku = groupBy(input.ebayOffers, (value) => value.sku);

  let missingShopifySkuCount = 0;
  let ambiguousActiveMatchCount = 0;
  let unpublishedArtifactSkuCount = 0;
  let zeroStockActiveShopifyCount = 0;

  const shopifyRows = input.shopifyVariants.flatMap((variant): LiveListingCatalogRow[] => {
    const reasons = new Set<ListingAttentionReason>();
    if (variant.sku.trim() === '') {
      reasons.add('shopify_sku_missing');
      missingShopifySkuCount += 1;
    }
    const soldOut = variant.sku !== '' && soldOutEverywhere(variant);
    const skuCanJoin = variant.sku !== ''
      && !(variant.productStatus.toUpperCase() === 'ARCHIVED'
        && sellableSkuHolders.has(variant.sku))
      && !(soldOut && duplicateShopify.has(variant.sku)
        && soldOutJoinHolder.get(variant.sku) !== variant.variantId);
    const activeMatches = skuCanJoin ? activeBySku.get(variant.sku) ?? [] : [];
    const inventoryItems = skuCanJoin ? inventoryBySku.get(variant.sku) ?? [] : [];
    const offers = skuCanJoin ? offersBySku.get(variant.sku) ?? [] : [];
    // A sold-out SKU with exactly one live listing has nothing to
    // disambiguate (see soldOutEverywhere): the END target is the exact-SKU
    // listing and no Shopify twin can sell. Every other case keeps its flag.
    const ambiguityBlocksNothing = soldOut && activeMatches.length === 1;
    if (!ambiguityBlocksNothing) {
      if (duplicateShopify.has(variant.sku)) reasons.add('shopify_sku_duplicate');
      if (nearShopify.has(variant.sku)) reasons.add('shopify_sku_near_collision');
      if (nearEbay.has(variant.sku) || crossSourceNear.has(variant.sku)) {
        reasons.add('ebay_sku_near_collision');
      }
    }
    if (activeMatches.length > 1) {
      reasons.add('ebay_multiple_active_matches');
      ambiguousActiveMatchCount += 1;
    }

    // eBay keeps the offer for a previous listing after sell-out.
    // Require the historical listing identity and explicit provider status;
    // a new, unpublished offer from a failed create can lack both.
    const storedOffer = offers.length === 1 ? offers[0] : undefined;
    const unpublishedDraftOfferId = reasons.size === 0 && activeMatches.length === 0
      && storedOffer?.status === 'UNPUBLISHED' && storedOffer.listingId === null
      && storedOffer.listingStatus === null && /^[0-9]{1,19}$/u.test(storedOffer.offerId)
      ? storedOffer.offerId : null;
    const providerShowsSoldOut = storedOffer?.listingStatus === 'OUT_OF_STOCK'
      && (storedOffer.status === 'PUBLISHED' || storedOffer.status === 'UNPUBLISHED');
    const providerShowsEnded = storedOffer?.status === 'UNPUBLISHED' && storedOffer.listingStatus === 'ENDED';
    const retainedSoldOutOffer = soldOut && reasons.size === 0 && activeMatches.length === 0
      && inventoryItems.length === 1 && storedOffer !== undefined
      && (providerShowsSoldOut || providerShowsEnded)
      && storedOffer.listingId !== null && /^[0-9]{1,19}$/u.test(storedOffer.listingId)
      && !activeByListingId.has(storedOffer.listingId);

    // A cancellation and a manual end can look identical. Retain the normal
    // attention state and block new creates. Only an operator can approve use
    // of this exact prior offer, subject to a fresh check before dispatch.
    const heldFromEbay = hasEbayHoldTag(variant.productTags);
    let restockOffer: LiveListingCatalogRow['ebay']['restockOffer'];
    const target = variant.productStatus === 'ACTIVE' && !heldFromEbay && reasons.size === 0
      && !stockedArchivedSkus.has(variant.sku)
      && variant.price.currency === 'USD' && inventoryItems.length === 1 && storedOffer
      ? parseRestockTarget({
          ...storedOffer, catalogId: 'shopify-variant:' + variant.variantId,
          quantity: variant.available, price: variant.price.amount,
        })
      : null;
    if (target && offersByListingId.get(target.listingId)?.length === 1) {
      const activeForId = activeByListingId.get(target.listingId);
      // Trading may retain an out-of-stock listing in its active census.
      // Only the very same published listing may be restored in place.
      if ((!activeForId && activeMatches.length === 0)
        || (target.status === 'PUBLISHED' && target.listingStatus === 'OUT_OF_STOCK'
          && activeForId?.length === 1 && activeMatches.length === 1
          && activeMatches[0]!.listingId === target.listingId)) {
        restockOffer = Object.freeze({
          offerId: target.offerId, listingId: target.listingId,
          status: target.status, listingStatus: target.listingStatus,
        });
      }
    }

    // A DRAFT or ARCHIVED product blocks nothing when it has exactly one
    // live eBay listing: the SKU join is exact and price/quantity are known,
    // and that listing still needs maintaining -- above all its zero written
    // when the item sells out. This store's workflow ARCHIVES a product on
    // sale, so flagging non-active status unconditionally excluded precisely
    // the just-sold rows from the sweep: observed in production 2026-09-08 on
    // SKU 6473A003-U639, archived at 0 stock while eBay still offered 1.
    // Without a live listing the flag stands, which also keeps draft and
    // archived products out of the not-listed (create-candidate) bucket.
    if (variant.productStatus.toUpperCase() !== 'ACTIVE' && activeMatches.length !== 1
      && !retainedSoldOutOffer) {
      reasons.add('shopify_product_not_active');
    }

    const activeListing = activeMatches.length === 1 ? activeMatches[0]! : null;
    const shouldInclude = (variant.available !== null && variant.available > 0)
      || activeMatches.length > 0
      || inventoryItems.length > 0
      || offers.length > 0;
    if (!shouldInclude) return [];
    if (activeMatches.length > 0 && (variant.available === null || variant.available <= 0)) {
      // UNKNOWN stock is a data problem and demands attention. KNOWN zero is
      // not: it is the single most important drift state this catalog exists
      // to surface. Marking sold-out rows 'attention' excluded them from the
      // alignment sweep's `lifecycleStatus === 'active'` filter AND from
      // eligibleBasis (which requires zero attention reasons) -- so the exact
      // listings that most urgently needed eBay written to 0 were the only
      // ones structurally incapable of being written. Observed in production
      // 2026-09-08: items sold out on Shopify still showing available on
      // eBay. Zero flows through alignment like any other quantity; only a
      // null (uncounted) inventory still flags.
      if (variant.available === null) {
        reasons.add('shopify_inventory_not_positive');
      }
      zeroStockActiveShopifyCount += 1;
    }
    const compatiblePublishedOffer = activeListing !== null
      && inventoryItems.length === 1
      && offers.length === 1
      && offers[0]!.status === 'PUBLISHED'
      && offers[0]!.listingId === activeListing.listingId
      && offers[0]!.listingStatus === 'ACTIVE';
    const artifactsAreExpected = activeMatches.length === 1
      && ((inventoryItems.length === 0 && offers.length === 0) || compatiblePublishedOffer);
    const unpublishedArtifactCount = artifactsAreExpected
      ? 0
      : inventoryItems.length + offers.length;
    if ((inventoryItems.length > 0 || offers.length > 0) && !artifactsAreExpected) {
      // Incident #259 (L133): leftover Inventory data (an item-only residue,
      // an unpublished or stale offer) beside ONE live listing does not make
      // that listing ambiguous once the SKU is sold out everywhere -- the
      // END target is the exact listing id, exactly as ambiguityBlocksNothing
      // reasons above. Flagging it 'attention' hid a buyable sold-out
      // listing from the --end-at-zero sweep (which scans only 'active'
      // rows). The counts stay truthful (unpublishedArtifactCount > 0), and
      // the reason returns once the listing has ended, so the leftover data
      // is still cleaned up afterwards.
      if (!ambiguityBlocksNothing && !retainedSoldOutOffer) reasons.add('ebay_unpublished_artifact');
      unpublishedArtifactSkuCount += 1;
    }

    // Only check the create grammar for an otherwise eligible new listing.
    // Live exact matches (including legacy slash SKUs) still need stock sync.
    const createCandidate = !heldFromEbay && variant.productStatus.toUpperCase() === 'ACTIVE'
      && variant.available !== null && variant.available > 0
      && activeMatches.length === 0 && inventoryItems.length === 0 && offers.length === 0
      && reasons.size === 0;
    if (createCandidate && !canCreateListingSku(variant.sku)) reasons.add('shopify_sku_unsupported');

    const lifecycleStatus: LiveListingStatus = retainedSoldOutOffer ? 'sold_out'
      : reasons.size > 0 ? 'attention'
        : activeMatches.length === 1 ? 'active' : 'not_listed';
    const matchingOffer = activeListing
      ? offers.find((offer) => offer.listingId === activeListing.listingId) ?? null
      : null;
    // Ready to list = anything that SHOULD be on eBay but is not: the
    // product is live on the store (ACTIVE) with stock, has a clean
    // unambiguous SKU, and no eBay presence or leftover artifacts. The
    // operator's rule, 2026-09-10: "if an item goes active in Shopify it
    // should be on eBay" — no tagging step. (An earlier iteration required
    // a `ready` tag; that gate is gone, tags remain captured for future
    // use.) The one tag that DOES gate it is the operator's `no-ebay`
    // hold (2026-10-07): tagged products stay off eBay until untagged.
    const readyToList = createCandidate && reasons.size === 0;

    const readyToListGaps = readyToList && deriveCondition(variant.productTags, variant.title) === null
      ? Object.freeze(['condition' as const])
      : null;

    return [Object.freeze({
      id: `shopify-variant:${variant.variantId}`,
      ...(readyToListGaps ? { readyToListGaps } : {}),
      ...(heldFromEbay ? { heldFromEbay: true as const } : {}),
      shopify: Object.freeze({
        ...variant,
        productTags: Object.freeze([...(variant.productTags ?? [])]),
        price: Object.freeze({ ...variant.price }),
      }),
      ebay: Object.freeze({
        sku: variant.sku,
        state: lifecycleStatus,
        listingId: activeListing?.listingId ?? null,
        offerId: matchingOffer?.offerId ?? unpublishedDraftOfferId,
        url: activeListing ? `https://www.ebay.com/itm/${activeListing.listingId}` : null,
        activeMatchCount: activeMatches.length,
        inventoryItemCount: inventoryItems.length,
        offerCount: offers.length,
        unpublishedArtifactCount,
        ...(restockOffer ? { restockOffer } : {}),
        ...(retainedSoldOutOffer || reasons.has('ebay_unpublished_artifact') ? {
          artifactOfferStates: Object.freeze([...new Set(offers.map((offer) =>
            [offer.status ?? 'UNKNOWN', offer.listingStatus].filter(Boolean).join(' / ')))].sort()),
        } : {}),
      }),
      lifecycleStatus,
      readyToList,
      lastVerifiedAtUtc: input.observedAtUtc,
      audit: Object.freeze({
        verified: true as const,
        evidenceState: 'live_verified' as const,
        unresolvedCount: reasons.size,
        attentionReasons: Object.freeze([...reasons].sort()),
        recoverySupported: false as const,
        currentRemoteStateVerified: true as const,
      }),
    })];
  });

  const shopifyRawSkus = new Set(input.shopifyVariants
    .map((variant) => variant.sku)
    .filter((sku) => sku !== ''));
  const unmatchedActiveBySku = groupBy(input.ebayActiveListings.filter((listing) =>
    listing.sku === '' || !shopifyRawSkus.has(listing.sku)), (listing) => listing.sku);
  const unmatchedRows = [...unmatchedActiveBySku.entries()].flatMap(([sku, activeMatches]) => {
    const byListingId = groupBy(activeMatches, (listing) => listing.listingId);
    return [...byListingId.values()].map((listingMatches): LiveListingCatalogRow => {
      const activeListing = listingMatches[0]!;
      const inventoryItems = sku === '' ? [] : inventoryBySku.get(sku) ?? [];
      const offers = sku === '' ? [] : offersBySku.get(sku) ?? [];
      const matchingOffer = offers.find((candidate) => candidate.listingId === activeListing.listingId)
        ?? null;
      const reasons: ListingAttentionReason[] = [
        sku === '' ? 'ebay_active_without_sku' : 'ebay_active_without_shopify_variant',
      ];
      return Object.freeze({
        id: `ebay-listing:${activeListing.listingId}:sku:${encodeURIComponent(sku || '(missing)')}`,
        shopify: null,
        ebay: Object.freeze({
          sku,
          state: 'attention' as const,
          listingId: activeListing.listingId,
          offerId: matchingOffer?.offerId ?? null,
          url: `https://www.ebay.com/itm/${activeListing.listingId}`,
          activeMatchCount: 1,
          inventoryItemCount: inventoryItems.length,
          offerCount: offers.length,
          unpublishedArtifactCount: 0,
        }),
        lifecycleStatus: 'attention' as const,
        readyToList: false,
        lastVerifiedAtUtc: input.observedAtUtc,
        audit: Object.freeze({
          verified: true,
          evidenceState: 'live_verified' as const,
          unresolvedCount: reasons.length,
          attentionReasons: Object.freeze(reasons),
          recoverySupported: false as const,
          currentRemoteStateVerified: true,
        }),
      });
    });
  });

  const rows = [...shopifyRows, ...unmatchedRows].sort((left, right) =>
    (left.shopify?.title ?? (left.ebay.sku || `eBay ${left.ebay.listingId ?? ''}`))
      .localeCompare(right.shopify?.title ?? (right.ebay.sku || `eBay ${right.ebay.listingId ?? ''}`))
    || (left.shopify?.sku ?? left.ebay.sku).localeCompare(right.shopify?.sku ?? right.ebay.sku)
    || left.id.localeCompare(right.id));

  const summary = Object.freeze({
    active: rows.filter((row) => row.lifecycleStatus === 'active').length,
    notListed: rows.filter((row) => row.lifecycleStatus === 'not_listed').length,
    soldOut: rows.filter((row) => row.lifecycleStatus === 'sold_out').length,
    attention: rows.filter((row) => row.lifecycleStatus === 'attention').length,
    unknown: 0,
    totalInStock: rows.filter((row) => typeof row.shopify?.available === 'number'
      && row.shopify.available > 0).length,
    totalVisible: rows.length,
    readyToList: rows.filter((row) => row.readyToList === true).length,
  });
  const coverage: LiveCatalogCoverage = Object.freeze({
    ...input.coverage,
    join: Object.freeze({
      key: 'exact_raw_sku' as const,
      missingShopifySkuCount,
      duplicateShopifySkuCount: duplicateShopify.size,
      shopifyNearCollisionCount: nearShopify.size,
      ebayNearCollisionCount: new Set(input.shopifyVariants
        .filter((variant) => nearEbay.has(variant.sku) || crossSourceNear.has(variant.sku))
        .map((variant) => variant.sku)).size,
      ambiguousActiveMatchCount,
      unpublishedArtifactSkuCount,
      zeroStockActiveShopifyCount,
      unmatchedEbaySkuCount: new Set(input.ebayActiveListings
        .filter((listing) => listing.sku !== '' && !shopifyRawSkus.has(listing.sku))
        .map((listing) => listing.sku)).size,
      unmatchedEbayListingCount: new Set(input.ebayActiveListings
        .filter((listing) => listing.sku === '' || !shopifyRawSkus.has(listing.sku))
        .map((listing) => listing.listingId)).size,
    }),
  });

  return Object.freeze({
    observedAtUtc: input.observedAtUtc,
    rows: Object.freeze(rows),
    editorFacets: buildEditorFacets(input.ebayActiveListings, input.ebayOffers),
    summary,
    coverage,
  });
}

export function projectLiveListingCatalogPage(
  snapshot: LiveListingCatalogSnapshot,
  input: Readonly<{
    limit: number;
    offset: number;
    search?: string;
    status?: LiveListingStatus;
    /** When true, only rows whose readyToList is true are served. */
    ready?: boolean;
    id?: string;
    nowEpochMs?: number;
    maxAgeMs?: number;
    refreshFailed?: boolean;
  }>,
): LiveListingCatalogPage {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100
    || !Number.isInteger(input.offset) || input.offset < 0) throw new LiveListingCatalogError();
  const search = input.search?.trim().toLocaleLowerCase('en-US') ?? '';
  const exactId = input.id?.trim() ?? '';
  const nowEpochMs = input.nowEpochMs ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? MAX_LIVE_LISTING_SNAPSHOT_AGE_MS;
  if (!Number.isSafeInteger(nowEpochMs) || nowEpochMs < 0
    || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) throw new LiveListingCatalogError();
  const observedEpochMs = new Date(snapshot.observedAtUtc).getTime();
  const ageMs = Math.max(0, nowEpochMs - observedEpochMs);
  const staleByAge = ageMs > maxAgeMs;
  const refreshFailed = input.refreshFailed === true;
  const unknown = staleByAge || refreshFailed;
  const unknownReason: ListingAttentionReason = refreshFailed
    ? 'source_refresh_failed'
    : 'source_snapshot_stale';
  const projectedRows: readonly LiveListingCatalogRow[] = unknown
    ? Object.freeze(snapshot.rows.map((row) => Object.freeze({
        ...row,
        ebay: Object.freeze({ ...row.ebay, restockOffer: undefined, state: 'unknown' as const }),
        lifecycleStatus: 'unknown' as const,
        readyToList: false,
        audit: Object.freeze({
          ...row.audit,
          verified: false,
          evidenceState: 'stale' as const,
          unresolvedCount: row.audit.unresolvedCount + 1,
          attentionReasons: Object.freeze([
            ...new Set([...row.audit.attentionReasons, unknownReason]),
          ]),
          currentRemoteStateVerified: false,
        }),
      })))
    : snapshot.rows;
  const projectedSummary = unknown
    ? Object.freeze({
        active: 0,
        notListed: 0,
        soldOut: 0,
        attention: 0,
        unknown: projectedRows.length,
        totalInStock: snapshot.summary.totalInStock,
        totalVisible: projectedRows.length,
        readyToList: 0,
      })
    : snapshot.summary;
  const filtered = projectedRows.filter((row) => {
    if (exactId && row.id !== exactId) return false;
    if (input.status && row.lifecycleStatus !== input.status) return false;
    if (input.ready === true && row.readyToList !== true) return false;
    if (!search) return true;
    return [row.id, row.shopify?.productId, row.shopify?.variantId, row.shopify?.sku,
      row.shopify?.title, row.shopify?.variantTitle, row.ebay.sku,
      row.ebay.listingId, row.ebay.offerId]
      .filter((value): value is string => typeof value === 'string')
      .some((value) => value.toLocaleLowerCase('en-US').includes(search));
  });
  return Object.freeze({
    schemaVersion: 3 as const,
    data: Object.freeze(filtered.slice(input.offset, input.offset + input.limit)),
    total: filtered.length,
    limit: input.limit,
    offset: input.offset,
    summary: projectedSummary,
    source: 'shopify-admin-graphql+ebay-active-listings' as const,
    evidenceKind: 'live_read' as const,
    authoritative: !unknown,
    remoteReadPerformed: true as const,
    externalWritesPerformed: 0 as const,
    observedAtUtc: snapshot.observedAtUtc,
    freshness: Object.freeze({
      state: refreshFailed
        ? 'refresh_failed' as const
        : staleByAge ? 'stale' as const : 'fresh' as const,
      ageMs,
      maxAgeMs,
    }),
    coverage: snapshot.coverage,
  });
}

export const LIVE_LISTING_CATALOG_TESTING = Object.freeze({
  duplicateExactSkus,
  nearCollisionSkus,
});
