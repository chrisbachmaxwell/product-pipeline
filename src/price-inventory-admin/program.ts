/**
 * Isolated price/inventory alignment operator CLI — the Marketplace Connect
 * replacement slice for the `price` and `inventory` responsibilities.
 *
 * It is never imported or mounted by the server. One `dispatch` invocation
 * is the one-action, exact-target operator approval: the operator must name
 * the exact catalog row, SKU, listing id, offer id (the literal `none` for a
 * Trading-model target, which has no offer), the one field (`price` or
 * `quantity`), AND the manifest digest previously printed by `plan`. Any
 * mismatch, moved drift, missing ownership, consumed approval, or foreign
 * target fails closed before a provider write. Every intent, approval, job,
 * attempt, reconciliation run, and resolution is recorded durably in the
 * migration-state store's hash-chained audit before and after the one
 * bounded provider call.
 *
 * OWNERSHIP: Marketplace Connect is the verified production incumbent for
 * price and inventory sync. `establish-ownership` is the transfer ceremony
 * and REQUIRES the operator-supplied Marketplace-Connect-disabled evidence
 * digest — the proof that 'Sync price' / 'Sync inventory' was unchecked in
 * Marketplace Connect BEFORE ProductPipeline may own the responsibility. Two
 * live writers must never coexist. See docs/PRICE_INVENTORY_DISPATCH.md.
 */
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import {
  deriveExternalIdentityKey,
  deriveIdempotencyKey,
  deriveScopeKey,
  openMigrationStore,
  MigrationStoreError,
  type Digest as MigrationDigest,
  type ExternalIdentityInput,
  type IntegrationScope,
  type MigrationStore,
} from '../migration-store/index.js';
import { sha256Digest, type ListingIdentity } from '../listing-control-store/index.js';
import { LISTING_DRAFT_SCOPE } from '../listing-control-config.js';
import {
  deriveListingDraftBasis,
  type ListingDraftBasis,
} from '../server/listing-draft-service.js';
import { createListingWorkspaceReader, readListingWorkspace } from '../server/listing-workspace-reader.js';
import type { ListingWorkspaceDto } from '../server/listing-workspace-reader.js';
import { createEnrichedListingDetailReader } from '../server/enriched-listing-detail.js';
import {
  captureLiveListingCatalog,
  createLiveListingCatalogCache,
  getLiveListingCatalogSnapshot,
  getRuntimeEbayReadToken,
} from '../server/live-listing-catalog-source.js';
import {
  MAX_LIVE_LISTING_SNAPSHOT_AGE_MS,
  type LiveListingCatalogSnapshot,
  type LiveListingCatalogRow,
} from '../server/live-listing-catalog.js';
import { parseRestockTarget, type RestockApproval, type RestockTarget } from '../shared/restock-offer.js';
import {
  openQuantityBeliefStore,
  type QuantityBeliefStore,
} from './quantity-beliefs.js';
import {
  type AlignmentComparison,
  compareAlignedState,
  deriveAlignmentManifest,
  parseAlignmentPrice,
  parseAlignmentQuantity,
  parseBestOfferFloors,
  reconstructAlignmentManifest,
  AlignmentManifestError,
  type AlignmentField,
  type DerivedAlignmentManifest,
} from './manifest.js';
import {
  createPriceInventoryDispatchAdapter,
  createProductionDispatchTokenProvider,
  AlignDispatchError,
  RestockReadError,
  type PriceInventoryDispatchAdapter,
} from './dispatch-adapter.js';
import {
  beginRestockAttempt, priceEvidence, requireRestockCheck, resolveRestockCheck, restockPriceIntent,
} from './restock-audit.js';
import {
  createTradingAlignDispatchAdapter,
  TradingAlignDispatchError,
  type TradingAlignDispatchAdapter,
} from './trading-dispatch-adapter.js';
import { hasEbayHoldTag } from '../shared/ebay-hold-tag.js';

const APPROVAL_TTL_MS = 10 * 60_000;

/**
 * Ceiling on how many times one exact transition may recur on one listing.
 * High enough never to bind in real trading, low enough that a corrupted
 * store can never make intent-key probing unbounded.
 */
const MAX_ALIGNMENT_OCCASIONS = 10_000;

/** Relists attempted per sweep, independent of --max-actions. */
const RELIST_HARD_CAP = 10;

export type PriceInventoryAdminIo = {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
  setExitCode: (code: number) => void;
};

const defaultIo: PriceInventoryAdminIo = {
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

export type PriceInventoryAdminDependencies = Readonly<{
  readWorkspace?: (catalogId: string) => Promise<ListingWorkspaceDto>;
  openMigration?: typeof openMigrationStore;
  createAdapter?: () => PriceInventoryDispatchAdapter;
  createTradingAdapter?: () => TradingAlignDispatchAdapter;
  /** Catalog enumeration for `align-sweep`; unused by the one-action path. */
  getSnapshot?: () => Promise<LiveListingCatalogSnapshot>;
  /** Quantity-belief cache for `align-sweep`; unused by the one-action path. */
  openBeliefs?: (databasePath: string) => QuantityBeliefStore;
  /** Wait for eBay's read APIs to catch up after a write. No write is retried. */
  waitForReadback?: () => Promise<void>;
  now?: () => Date;
  uuid?: () => string;
  io?: PriceInventoryAdminIo;
}>;

/**
 * Hard ceiling on provider writes per sweep, independent of --max-actions.
 * A runaway sweep is the failure mode that matters here: this bounds it even
 * if the flag is set absurdly high.
 */
const SWEEP_HARD_CAP = 50;
const SWEEP_DEFAULT_CAP = 10;

const MIGRATION_SCOPE: IntegrationScope = Object.freeze({
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
});

/** field -> migration-store responsibility and intent action. */
const FIELD_RESPONSIBILITY = Object.freeze({
  price: 'price',
  quantity: 'inventory',
} as const);
const FIELD_ACTION = Object.freeze({
  price: 'update_ebay_price',
  quantity: 'update_ebay_inventory',
} as const);
const ESTABLISHABLE_RESPONSIBILITIES = Object.freeze(['price', 'inventory'] as const);
type EstablishableResponsibility = (typeof ESTABLISHABLE_RESPONSIBILITIES)[number];

class PriceInventoryAdminError extends Error {
  constructor(readonly code: string, readonly ebayPriceCents?: number) {
    super('Price/inventory alignment operation denied');
    this.name = 'PriceInventoryAdminError';
  }
}

const deny = (code: string): never => {
  throw new PriceInventoryAdminError(code);
};

function safeErrorCode(error: unknown): string {
  if (error instanceof PriceInventoryAdminError) return error.code;
  if (error instanceof AlignmentManifestError) return error.code;
  if (error instanceof AlignDispatchError) return error.code;
  if (error instanceof TradingAlignDispatchError) return error.code;
  if (error instanceof MigrationStoreError) return `MIGRATION_STORE_${error.code}`;
  return 'PRICE_INVENTORY_DENIED';
}

type ExactTargetOptions = {
  catalogId: string;
  sku: string;
  listingId: string;
  offerId: string;
  field: string;
};

type DerivedTarget = {
  basis: ListingDraftBasis;
  field: AlignmentField;
  derived: DerivedAlignmentManifest;
};

/**
 * Exact-target offer-id acceptance: an inventory-model target must be named
 * by its exact offer id, while a Trading-model target (which has no offer)
 * must be named with the literal `none` — any other combination is a
 * mismatch, so `none` can never select an inventory-managed listing.
 */
function exactOfferIdMatches(ebayOfferId: string | null, optionValue: string): boolean {
  return ebayOfferId === null ? optionValue === 'none' : ebayOfferId === optionValue;
}

function parseRestockApproval(raw: string): RestockApproval {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return deny('RESTOCK_TARGET_CHANGED'); }
  const target = parseRestockTarget(value);
  const actorDigest = (value as Partial<RestockApproval> | null)?.actorDigest;
  if (!target || Object.keys(value as object).length !== Object.keys(target).length + 1
    || typeof actorDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(actorDigest)) {
    return deny('RESTOCK_TARGET_CHANGED');
  }
  return { ...target, actorDigest };
}

/** A positive Shopify quantity alone never authorizes reviving an ended offer. */
function exactRestockRow(
  snapshot: LiveListingCatalogSnapshot, approved: RestockTarget, now: Date,
): LiveListingCatalogRow {
  const { shopify, ebay } = snapshot.coverage;
  const candidates = snapshot.rows.filter(row => row.id === approved.catalogId
    || row.shopify?.sku === approved.sku || row.ebay.sku === approved.sku);
  const row = candidates[0];
  const offer = row?.ebay.restockOffer;
  const fresh = (utc: string) => {
    const age = now.getTime() - Date.parse(utc);
    return age >= 0 && age <= MAX_LIVE_LISTING_SNAPSHOT_AGE_MS;
  };
  if (!shopify?.paginationComplete || shopify.storeDomain !== MIGRATION_SCOPE.shopifyStoreDomain
    || !ebay?.sellerAccountVerified || ebay.marketplaceId !== MIGRATION_SCOPE.ebayMarketplaceId
    || !ebay.trading.paginationComplete || !ebay.inventory.inventoryItemsComplete
    || !ebay.inventory.offersComplete || !fresh(shopify.observedAtUtc) || !fresh(ebay.observedAtUtc)
    || candidates.length !== 1 || !offer || row.id !== approved.catalogId
    || !row.audit.verified || !row.audit.currentRemoteStateVerified || row.audit.evidenceState !== 'live_verified'
    || !fresh(row.lastVerifiedAtUtc) || row.lifecycleStatus !== 'attention'
    || row.audit.attentionReasons.length !== 1 || row.audit.attentionReasons[0] !== 'ebay_unpublished_artifact'
    || row.shopify?.productStatus !== 'ACTIVE' || row.shopify.sku !== approved.sku
    || row.id !== 'shopify-variant:' + row.shopify.variantId
    || row.shopify.available !== approved.quantity || row.shopify.price.amount !== approved.price
    || row.shopify.price.currency !== 'USD' || row.ebay.sku !== approved.sku
    || row.ebay.inventoryItemCount !== 1 || row.ebay.offerCount !== 1
    || offer.listingId !== approved.listingId || offer.offerId !== approved.offerId
    || offer.status !== approved.status || offer.listingStatus !== approved.listingStatus
    || !(row.ebay.activeMatchCount === 0 && row.ebay.listingId === null
      || row.ebay.activeMatchCount === 1 && offer.status === 'PUBLISHED'
        && row.ebay.listingId === offer.listingId)) {
    return deny('RESTOCK_TARGET_CHANGED');
  }
  if (row.heldFromEbay || hasEbayHoldTag(row.shopify.productTags)
    || (process.env.PUBLISH_EXCLUDE_SKUS ?? '').split(',').some(sku => sku.trim() === approved.sku)) {
    return deny('RESTOCK_HELD');
  }
  return row;
}

function exactField(value: string): AlignmentField {
  if (value !== 'price' && value !== 'quantity') deny('PLAN_FIELD_INVALID');
  return value as AlignmentField;
}

// The active catalog also includes sold-out and archived rows so the
// quantity sweep can end them. Those rows and explicit holds are ineligible
// for price changes. The catalog already separates ambiguous stocked SKUs.
function eligibleForPriceSweep(row: LiveListingCatalogRow): boolean {
  return row.shopify?.productStatus === 'ACTIVE' && (row.shopify.available ?? 0) > 0
    && !row.heldFromEbay && !hasEbayHoldTag(row.shopify.productTags);
}

function createPriceSweep(dependencies: PriceInventoryAdminDependencies) {
  // Start each run with an empty, memory-only catalog. The dashboard can
  // fall back to a disk snapshot on capture failure; a price run cannot.
  const getSnapshot = createLiveListingCatalogCache(dependencies.getSnapshot ?? captureLiveListingCatalog);
  const read = dependencies.readWorkspace ?? createListingWorkspaceReader({
    getSnapshot,
    getSnapshotStatus: getSnapshot.status,
    getEbayAccessToken: getRuntimeEbayReadToken,
    // The editor caches detail for ten minutes. Reconciliation must see
    // eBay's response after the change, even milliseconds after planning.
    readEbayDetail: createEnrichedListingDetailReader(),
  });
  return {
    getSnapshot,
    attempts: 0,
    async readWorkspace(catalogId: string) {
      const workspace = await read(catalogId);
      // The catalog may have refreshed during a long sweep.
      if (!eligibleForPriceSweep(workspace.catalog)) deny('REALIGN_EXACT_TARGET_MISMATCH');
      // An exact SKU can still belong to an auction or a listing that
      // just ended. Only compare positive, fixed-price USD amounts.
      const actual = workspace.ebayDetail?.actual;
      if (!actual?.lifecycle.active
        || !['FixedPriceItem', 'StoresFixedPrice', 'FIXED_PRICE'].includes(actual.lifecycle.format ?? '')
        || actual.commerce.price?.currency !== 'USD'
        || !(Number(actual.commerce.price.value) > 0)
        || workspace.catalog.shopify?.price.currency !== 'USD') deny('REALIGN_PRICE_UNVERIFIED');
      return workspace;
    },
  };
}

function createMonotonicClock(now: () => Date): () => string {
  let lastMs = 0;
  return () => {
    const currentMs = Math.max(now().getTime(), lastMs);
    lastMs = currentMs;
    return new Date(currentMs).toISOString();
  };
}

function assertExactTarget(basis: ListingDraftBasis, options: ExactTargetOptions): void {
  const identity = basis.identity;
  if (identity.rawSku !== options.sku
    || identity.ebayListingId !== options.listingId
    || !exactOfferIdMatches(identity.ebayOfferId, options.offerId)) {
    deny('REALIGN_EXACT_TARGET_MISMATCH');
  }
}

async function deriveExactTarget(
  readWorkspace: (catalogId: string) => Promise<ListingWorkspaceDto>,
  options: ExactTargetOptions,
): Promise<DerivedTarget> {
  const field = exactField(options.field);
  const workspaceDto = await readWorkspace(options.catalogId);
  const basis = deriveListingDraftBasis(workspaceDto);
  assertExactTarget(basis, options);
  const derived = deriveAlignmentManifest({ basis, field });
  return { basis, field, derived };
}

function ensureIdentity(
  store: MigrationStore,
  input: ExternalIdentityInput,
  occurredAtUtc: string,
): MigrationDigest {
  const identityKey = deriveExternalIdentityKey(input);
  const existing = store.getIdentity(identityKey);
  if (existing) return identityKey;
  store.registerIdentity(input, {
    eventId: `identity:${identityKey.slice(7, 27)}`,
    occurredAtUtc,
  });
  return identityKey;
}

/**
 * Store identities exactly as `assertActionIdentityShape` requires:
 * `update_ebay_price` is keyed Shopify variant -> eBay offer (inventory
 * model) or eBay listing (Trading model); `update_ebay_inventory` is keyed
 * Shopify variant -> eBay inventory SKU for both models.
 */
function alignmentIdentityInputs(identity: ListingIdentity, field: AlignmentField): {
  source: ExternalIdentityInput;
  target: ExternalIdentityInput;
} {
  const source: ExternalIdentityInput = {
    platform: 'shopify',
    kind: 'variant',
    bindingKey: `shopify-variant:${identity.shopifyVariantGid}`,
    storeDomain: MIGRATION_SCOPE.shopifyStoreDomain,
    externalGid: identity.shopifyVariantGid,
  };
  const ebayBase = {
    platform: 'ebay' as const,
    environment: MIGRATION_SCOPE.ebayEnvironment,
    sellerId: MIGRATION_SCOPE.ebaySellerId,
    marketplaceId: MIGRATION_SCOPE.ebayMarketplaceId,
  };
  if (field === 'quantity') {
    return {
      source,
      target: {
        ...ebayBase,
        kind: 'inventory_sku',
        bindingKey: `ebay-inventory-sku:${identity.rawSku}`,
        externalId: identity.rawSku,
      },
    };
  }
  return {
    source,
    target: identity.ebayOfferId !== null
      ? {
        ...ebayBase,
        kind: 'offer',
        bindingKey: `ebay-offer:${identity.ebayOfferId}`,
        externalId: identity.ebayOfferId,
      }
      : {
        ...ebayBase,
        kind: 'listing',
        bindingKey: `ebay-listing:${identity.ebayListingId}`,
        externalId: identity.ebayListingId as string,
      },
  };
}

function manifestSummary(target: DerivedTarget): Record<string, unknown> {
  const { manifest, manifestDigest } = target.derived;
  return {
    manifestDigest,
    field: manifest.field,
    responsibility: FIELD_RESPONSIBILITY[manifest.field],
    identity: manifest.identity,
    drift: { before: manifest.before, after: manifest.after },
    manifest,
    externalWritesPerformed: 0,
  };
}

async function runReconciliation(input: {
  store: MigrationStore;
  derived: DerivedAlignmentManifest;
  field: AlignmentField;
  intentKey: MigrationDigest;
  targetIdentityKey: MigrationDigest;
  jobId: string;
  attemptId: string;
  readWorkspace: (catalogId: string) => Promise<ListingWorkspaceDto>;
  priceSweep?: boolean;
  catalogId: string;
  clock: () => string;
  uuid: () => string;
  /**
   * `confirmed_missing` is a terminal claim. It may be recorded only when
   * the provider itself reported the dispatch failed (immediate
   * post-dispatch path) or when the operator explicitly accepts absence
   * after the observation window (`reconcile --accept-absent`). An absent
   * state without that authority stays unresolved so propagation delay can
   * never terminalize a job prematurely.
   */
  resolveAbsent: boolean;
  /**
   * The dispatch ENDED the listing instead of revising a value (sell-out on
   * an account whose out-of-stock option is off). The aligned effect is then
   * "this listing is no longer live", observed directly on the fresh eBay
   * detail -- deriveListingDraftBasis cannot be used, because an ended
   * listing no longer satisfies the active-listing basis it derives.
   */
  expectEnded?: boolean;
}): Promise<{ effect: string | null; resolution: string | null; runId: string | null }> {
  const responsibility = FIELD_RESPONSIBILITY[input.field];
  const startedAtUtc = input.clock();
  let comparison: AlignmentComparison;
  let freshEbayDigest: MigrationDigest;
  if (input.expectEnded === true) {
    const freshDto = await input.readWorkspace(input.catalogId);
    const lifecycle = freshDto.ebayDetail?.actual.lifecycle;
    const ended = lifecycle !== undefined && lifecycle.active === false;
    comparison = Object.freeze({
      effect: ended ? 'effect_observed' as const : 'effect_absent' as const,
      observedValue: ended ? 'ended' : 'still_active',
    });
    freshEbayDigest = sha256Digest({
      schemaVersion: 1,
      listingId: input.derived.manifest.identity.ebayListingId,
      lifecycleStatus: lifecycle?.status ?? null,
      lifecycleActive: lifecycle?.active ?? null,
    });
  } else {
    let freshBasis: ListingDraftBasis;
    try {
      freshBasis = deriveListingDraftBasis(await input.readWorkspace(input.catalogId));
      if (input.priceSweep
        && sha256Digest(freshBasis.identity) !== sha256Digest(input.derived.manifest.identity)) {
        deny('REALIGN_EXACT_TARGET_MISMATCH');
      }
    } catch (error) {
      if (!input.priceSweep || input.resolveAbsent) throw error;
      // eBay already accepted this update. Keep its job pending, count it
      // against the cap and never fabricate an observation for a failed read.
      return { effect: null, resolution: null, runId: null };
    }
    comparison = compareAlignedState({
      manifest: input.derived.manifest,
      freshBasis,
      normalizePrice: input.priceSweep,
    });
    freshEbayDigest = freshBasis.ebayDigest;
  }
  const completedAtUtc = input.clock();
  const runId = `price-inventory-run:${input.uuid()}`;
  const resultDigest = sha256Digest({
    schemaVersion: 1,
    manifestDigest: input.derived.manifestDigest,
    field: input.field,
    effect: comparison.effect,
    observedValue: comparison.observedValue,
    freshEbayDigest,
  });
  const resolvable = comparison.effect === 'effect_observed'
    || (comparison.effect === 'effect_absent' && input.resolveAbsent);
  const exceptions = [];
  if (!resolvable) {
    exceptions.push({
      exceptionId: `price-inventory-exception:${input.uuid()}`,
      code: 'ALIGNED_STATE_NOT_YET_OBSERVED',
      severity: 'critical' as const,
      subjectIdentityKey: input.targetIdentityKey,
      detailsDigest: resultDigest,
    });
  }
  input.store.recordReconciliationRun({
    runId,
    responsibility,
    targetIdentityKey: input.targetIdentityKey,
    mode: 'production_canary',
    status: 'passed',
    sourceSnapshotDigest: input.derived.manifestDigest,
    targetSnapshotDigest: freshEbayDigest,
    resultDigest,
    authoritative: resolvable,
    authorityEvidenceDigest: input.derived.manifestDigest,
    externalWritesObserved: 0,
    startedAtUtc,
    completedAtUtc,
    exceptions,
    targetEffectObservation: {
      observationId: `price-inventory-observation:${input.uuid()}`,
      intentKey: input.intentKey,
      responsibility,
      effect: comparison.effect,
      observedDigest: freshEbayDigest,
    },
    audit: { eventId: `reconciliation:${runId}`, occurredAtUtc: completedAtUtc },
  });
  if (!resolvable) {
    return { effect: comparison.effect, resolution: null, runId };
  }
  const resolution = comparison.effect === 'effect_observed'
    ? 'resolved_existing' as const
    : 'confirmed_missing' as const;
  const reconciledAtUtc = input.clock();
  input.store.resolveUnknownAttempt({
    jobId: input.jobId,
    attemptId: input.attemptId,
    resolution,
    reconciliationRunId: runId,
    reconciliationResultDigest: resultDigest,
    reconciledAtUtc,
    audit: { eventId: `resolution:${runId}`, occurredAtUtc: reconciledAtUtc },
  });
  return { effect: comparison.effect, resolution, runId };
}

export function buildPriceInventoryAdminProgram(
  dependencies: PriceInventoryAdminDependencies = {},
): Command {
  const io = dependencies.io ?? defaultIo;
  const readWorkspace = dependencies.readWorkspace ?? readListingWorkspace;
  const openMigration = dependencies.openMigration ?? openMigrationStore;
  const createAdapter = dependencies.createAdapter ?? (() =>
    createPriceInventoryDispatchAdapter({
      getAccessToken: createProductionDispatchTokenProvider(),
    }));
  const createTradingAdapter = dependencies.createTradingAdapter ?? (() =>
    createTradingAlignDispatchAdapter({
      getAccessToken: createProductionDispatchTokenProvider(),
    }));
  const getSnapshot = dependencies.getSnapshot ?? getLiveListingCatalogSnapshot;
  const openBeliefs = dependencies.openBeliefs ?? openQuantityBeliefStore;
  const now = dependencies.now ?? (() => new Date());
  const uuid = dependencies.uuid ?? randomUUID;
  const waitForReadback = dependencies.waitForReadback
    ?? (() => new Promise<void>(resolve => setTimeout(resolve, 3_000)));

  async function verifyAfterWrite(read: () => Promise<void>): Promise<void> {
    try {
      await read();
    } catch {
      await waitForReadback();
      await read();
    }
  }

  /**
   * THE single alignment write path. Both the one-action `dispatch` ceremony
   * and the batched `align-sweep` call exactly this, so automation can never
   * become a second, divergent writer with weaker checks: the ownership
   * precheck, the idempotent intent, the single-use approval, the job
   * reservation, the one bounded provider call, and the post-dispatch
   * reconciliation are identical either way, and every action lands in the
   * audit chain individually.
   *
   * The caller owns the store handle so a sweep can run many actions against
   * one open store without reopening it per target.
   */
  async function dispatchOneAlignment(input: {
    store: ReturnType<typeof openMigration>;
    target: Awaited<ReturnType<typeof deriveExactTarget>>;
    catalogId: string;
    clock: () => string;
    priceSweep?: ReturnType<typeof createPriceSweep> | null;
    /** Sell-out policy: end a Trading listing when the aligned quantity is 0. */
    endAtZero?: boolean;
  }): Promise<Record<string, unknown>> {
    const { store, target, clock } = input;
    // The end path replaces ONLY the provider call. The ownership precheck,
    // intent, single-use approval, job reservation, and reconciliation are
    // the identical spine -- ending must never become a second, weaker
    // writer. It applies exclusively to a Trading listing at exactly zero:
    // eBay refuses an available-quantity-0 revision while this account's
    // out-of-stock option is off (every zero-write on 2026-09-08 bounced
    // TRADING_ALIGN_REJECTED), which also identifies ending as what the
    // Marketplace Connect incumbent did on a sell-out.
    //
    // L64 (2026-09-13 oversell): the assumption that Inventory-API offers
    // could keep the revise path ("availableQuantity 0 is an ordinary
    // value there") was FALSE in production — four quantity-0 dispatches
    // on the sold-out EF-S 10-22 reported success and changed nothing,
    // and the listing sold on eBay two hours after Shopify hit zero. The
    // sell-out policy is END for every management model; inventory-model
    // targets end by withdrawing the offer.
    const endListing = input.endAtZero === true
      && target.field === 'quantity'
      && parseAlignmentQuantity(target.derived.manifest.after) === 0;
    const responsibility = FIELD_RESPONSIBILITY[target.field];
    const action = FIELD_ACTION[target.field];
    const ownership = store.getCurrentOwnership(responsibility);
    if (!ownership || ownership.owner !== 'product_pipeline'
      || !ownership.singleWriterVerified) {
      deny('REALIGN_OWNERSHIP_NOT_ESTABLISHED');
    }
    const identityInputs = alignmentIdentityInputs(target.basis.identity, target.field);
    const sourceIdentityKey = ensureIdentity(store, identityInputs.source, clock());
    const targetIdentityKey = ensureIdentity(store, identityInputs.target, clock());
    // Find this alignment's OCCASION.
    //
    // Alignment recurs: stock moves 2 -> 3 today and 2 -> 3 again next week,
    // and both must reach eBay. Blocking on "an intent for this desired state
    // exists" made the first occurrence consume that transition forever, so a
    // listing silently stopped syncing the second time a quantity repeated --
    // which for used stock (1 -> 0 on sale, 0 -> 1 on a return) is the normal
    // pattern, not an edge case. It stranded 9199A001 and 16437396 in
    // production with no recovery path.
    //
    // What must still be blocked is a CONCURRENT dispatch of the same
    // transition. An occasion whose approval has expired can never dispatch
    // again -- it is dead, not in flight -- so the next occasion is safe to
    // open. An occasion with a live approval may be mid-flight, so it denies.
    //
    // Re-writing an already-written value is harmless here in a way it would
    // never be for a create: both provider calls set an ABSOLUTE quantity or
    // price, so the worst case of an occasion opened after a crashed attempt
    // is that eBay is set to the value it already holds.
    const scopeKeyForIntent = deriveScopeKey(MIGRATION_SCOPE);
    const nowEpochMs = Date.parse(clock());
    let occasion = 0;
    let intentKey = deriveIdempotencyKey({
      scopeKey: scopeKeyForIntent,
      action,
      sourceIdentityKey,
      targetIdentityKey,
      desiredStateDigest: target.derived.manifestDigest,
    });
    while (store.getIntent(intentKey) !== null) {
      // In flight means BOTH that some job under this occasion never reached
      // a terminal resolution AND that its approval can still be acted on.
      // Expiry alone is too coarse: it would stall a finished occasion for
      // the whole approval TTL, and a quantity that moves 3 -> 2 and back
      // within that window is ordinary trading, not an anomaly.
      const expiresAt = store.getIntentApprovalState(intentKey).latestExpiresEpochMs;
      const approvalActionable = expiresAt !== null && expiresAt > nowEpochMs;
      if (approvalActionable && store.hasUnsettledJobForIntent(intentKey)) {
        deny('REALIGN_INTENT_IN_FLIGHT');
      }
      occasion += 1;
      if (occasion > MAX_ALIGNMENT_OCCASIONS) deny('REALIGN_INTENT_OCCASIONS_EXHAUSTED');
      intentKey = deriveIdempotencyKey({
        scopeKey: scopeKeyForIntent,
        action,
        sourceIdentityKey,
        targetIdentityKey,
        desiredStateDigest: target.derived.manifestDigest,
        occasion,
      });
    }
    const createdAtUtc = clock();
    store.createIdempotencyIntent({
      action,
      sourceIdentityKey,
      targetIdentityKey,
      desiredStateDigest: target.derived.manifestDigest,
      occasion,
      createdAtUtc,
      audit: { eventId: `intent:${intentKey.slice(7, 27)}`, occurredAtUtc: createdAtUtc },
    });
    const approvalToken = `price-inventory-approval:${uuid()}`;
    const issuedAtUtc = clock();
    const expiresAtUtc = new Date(Date.parse(issuedAtUtc) + APPROVAL_TTL_MS).toISOString();
    const ownershipVersion = (ownership as NonNullable<typeof ownership>).version;
    store.issueActionApproval({
      approvalToken,
      intentKey,
      responsibility,
      targetIdentityKey,
      ownershipVersion,
      issuedAtUtc,
      expiresAtUtc,
      evidenceDigest: target.derived.manifestDigest,
      audit: { eventId: `approval:${uuid()}`, occurredAtUtc: issuedAtUtc },
    });
    const jobId = `price-inventory-job:${uuid()}`;
    const attemptId = `price-inventory-attempt:${uuid()}`;
    const reservedAtUtc = clock();
    store.reserveExecutionJob({
      jobId,
      approvalToken,
      intentKey,
      responsibility,
      targetIdentityKey,
      ownershipVersion,
      approvalEvidenceDigest: target.derived.manifestDigest,
      reservedAtUtc,
      evidenceDigest: target.derived.manifestDigest,
      audit: { eventId: `job:${jobId}:reserved`, occurredAtUtc: reservedAtUtc },
    });

    const dispatchAtUtc = clock();
    store.markDispatchingOutcomeUnknown({
      jobId,
      attemptId,
      approvalToken,
      approvalEvidenceDigest: target.derived.manifestDigest,
      occurredAtUtc: dispatchAtUtc,
      evidenceDigest: target.derived.manifestDigest,
      audit: { eventId: `job:${jobId}:dispatching`, occurredAtUtc: dispatchAtUtc },
    });

    // Exactly ONE bounded provider call per dispatch, chosen by the
    // target's management model.
    let dispatchFailed = false;
    let dispatchFailureCode: string | null = null;
    const identity = target.basis.identity;
    const after = target.derived.manifest.after;
    // A rejection or a failed readback still consumes an action.
    if (input.priceSweep) input.priceSweep.attempts += 1;
    try {
      if (identity.managementModel === 'inventory_api') {
        const adapter = createAdapter();
        if (endListing) {
          // L64 (2026-09-14 oversell): end-at-zero previously fell through
          // to a quantity-0 offer update here, which this account cannot
          // honor (out-of-stock option off) — the sold-out listing stayed
          // buyable. The Inventory-model END is withdrawing the offer.
          await adapter.withdrawOffer({
            sku: identity.ebayInventorySku as string,
            offerId: identity.ebayOfferId as string,
          });
        } else if (target.field === 'price') {
          await adapter.updateOfferPrice({
            sku: identity.ebayInventorySku as string,
            offerId: identity.ebayOfferId as string,
            price: parseAlignmentPrice(after),
          });
        } else {
          await adapter.updateOfferQuantity({
            sku: identity.ebayInventorySku as string,
            offerId: identity.ebayOfferId as string,
            quantity: parseAlignmentQuantity(after),
          });
        }
      } else if (endListing) {
        await createTradingAdapter().endFixedPriceItem({
          listingId: identity.ebayListingId as string,
        });
      } else if (target.field === 'price' && target.derived.manifest.bestOfferFloors) {
        // L105: the new price collides with the listing's Best Offer floors;
        // lower them in the same single revise or eBay refuses it (23004).
        await createTradingAdapter().revisePriceWithBestOfferFloors({
          listingId: identity.ebayListingId as string,
          price: parseAlignmentPrice(after),
          floors: target.derived.manifest.bestOfferFloors,
        });
      } else {
        const tradingAdapter = createTradingAdapter();
        await tradingAdapter.reviseInventoryStatus(target.field === 'price'
          ? {
            listingId: identity.ebayListingId as string,
            field: 'price',
            price: parseAlignmentPrice(after),
          }
          : {
            listingId: identity.ebayListingId as string,
            field: 'quantity',
            // ReviseInventoryStatus expects the available quantity in its request.
            quantity: parseAlignmentQuantity(after),
          });
      }
    } catch (error) {
      // The code must survive: swallowing it here is how eight consecutive
      // eBay rejections were reported to the operator as aligned=8 failed=0
      // (production 2026-09-08 -- Trading refuses an available-quantity-0
      // revision unless the account's out-of-stock option is enabled).
      dispatchFailed = true;
      dispatchFailureCode = safeErrorCode(error);
    }

    const requiredAtUtc = clock();
    store.requirePostDispatchReconciliation({
      jobId,
      attemptId,
      occurredAtUtc: requiredAtUtc,
      evidenceDigest: target.derived.manifestDigest,
      audit: {
        eventId: `job:${jobId}:reconciliation-required`,
        occurredAtUtc: requiredAtUtc,
      },
    });

    const reconciliation = await runReconciliation({
      store,
      derived: target.derived,
      field: target.field,
      intentKey,
      targetIdentityKey,
      jobId,
      attemptId,
      readWorkspace: input.priceSweep?.readWorkspace ?? readWorkspace,
      priceSweep: Boolean(input.priceSweep),
      catalogId: input.catalogId,
      clock,
      uuid,
      resolveAbsent: dispatchFailed,
      expectEnded: endListing && !dispatchFailed,
    });
    return {
      status: reconciliation.resolution === 'resolved_existing'
        ? 'dispatched-and-reconciled'
        : 'dispatched-unresolved',
      jobId,
      attemptId,
      intentKey,
      field: target.field,
      responsibility,
      manifestDigest: target.derived.manifestDigest,
      providerDispatchReported: !dispatchFailed,
      providerFailureCode: dispatchFailureCode,
      dispatchMode: endListing ? 'ended_at_zero' : 'revised',
      effect: reconciliation.effect,
      resolution: reconciliation.resolution,
      reconciliationRunId: reconciliation.runId,
      externalCommerceWritesAttempted: 1,
    };
  }

  /**
   * Relist ONE previously-ended listing because Shopify stock returned.
   *
   * Same ceremony spine as dispatchOneAlignment -- ownership precheck,
   * occasioned idempotent intent, single-use approval, job reservation,
   * bounded provider calls, post-dispatch reconciliation -- with a relist
   * manifest binding the exact ended listing id and the exact Shopify
   * quantity and price the revived listing must carry. The ended-listing
   * marker that selected this row is a HINT only: eBay itself refuses a
   * relist of anything that is not this seller's ended listing or that is
   * past the ~90-day relist window.
   */
  async function dispatchOneRelist(input: {
    store: ReturnType<typeof openMigration>;
    row: {
      id: string;
      ebay: { sku: string | null };
      shopify: { variantId: string; available: number | null;
        price: { amount: string; currency: string } } | null;
    };
    endedListingId: string;
    exactOffer?: RestockTarget;
    approvedEbayPriceCents?: number;
    actorDigest?: string;
    /** Verification is a distinct, observation-only invocation. */
    verifyPrevious?: { beliefs: QuantityBeliefStore };
    sweepMarker?: { beliefs: QuantityBeliefStore; endedAtUtc: string };
    clock: () => string;
  }): Promise<Record<string, unknown>> {
    const { store, row, clock } = input;
    const sku = row.ebay.sku as string;
    const shopify = row.shopify as NonNullable<typeof row.shopify>;
    const quantity = shopify.available as number;
    const price = Object.freeze({
      value: shopify.price.amount, currency: shopify.price.currency,
    });
    const ownership = store.getCurrentOwnership('inventory');
    if (!ownership || ownership.owner !== 'product_pipeline'
      || !ownership.singleWriterVerified) {
      deny('REALIGN_OWNERSHIP_NOT_ESTABLISHED');
    }
    const exact = input.exactOffer;
    const adapter = createAdapter();
    if (input.verifyPrevious && (!input.actorDigest || exact?.status !== 'UNPUBLISHED')) {
      return deny('RESTOCK_PREVIOUS_UNVERIFIED');
    }
    const context = { store, clock, uuid };
    const oldCents = input.approvedEbayPriceCents;
    const newCents = Math.round(Number(price.value) * 100);
    const usd = (cents: number) => ({ value: (cents / 100).toFixed(2), currency: 'USD' });
    const priceOwner = oldCents === undefined ? null : store.getCurrentOwnership('price');
    if (oldCents !== undefined) {
      if (!input.actorDigest || input.verifyPrevious || exact?.status !== 'UNPUBLISHED'
        || !Number.isSafeInteger(oldCents) || oldCents <= 0 || oldCents >= 1_000_000_000_000
        || oldCents === newCents || !adapter.updateUnpublishedPrice) return deny('RESTOCK_PRICE_APPROVAL_CHANGED');
      if (priceOwner?.owner !== 'product_pipeline' || !priceOwner.singleWriterVerified) {
        return deny('RESTOCK_PRICE_OWNERSHIP');
      }
    }
    let checkedPrice = price;
    const startedCheck = clock();
    if (exact) {
      const lifecycle = store.getCurrentOwnership('listingEndRelist');
      if (exact.status === 'UNPUBLISHED' && (!lifecycle || lifecycle.owner !== 'product_pipeline'
        || !lifecycle.singleWriterVerified)) deny('REALIGN_OWNERSHIP_NOT_ESTABLISHED');
      if (!adapter.verifyRestockOffer || !adapter.verifyActiveRestock
        || (exact.status === 'UNPUBLISHED' && !adapter.restoreUnpublishedStock)) {
        return deny('RESTOCK_OFFER_UNVERIFIED');
      }
      const offer = {
        sku, offerId: exact.offerId, listingId: exact.listingId,
        status: exact.status, listingStatus: exact.listingStatus, catalogHistoryVerified: true as const,
      };
      try {
        await adapter.verifyRestockOffer({
          ...offer, price, ...(oldCents === undefined ? {} : { approvedEbayPriceCents: oldCents }),
        });
      } catch (error) {
        // An interrupted price change may still show the old amount. Only a
        // separate, read-only verification can use it as an observation.
        if (input.verifyPrevious && error instanceof RestockReadError
          && error.reason === 'RESTOCK_PRICE_CHANGED' && error.ebayPriceCents !== undefined) {
          checkedPrice = usd(error.ebayPriceCents);
          try {
            await adapter.verifyRestockOffer({ ...offer, price: checkedPrice });
          } catch {
            return deny('RESTOCK_PREVIOUS_UNVERIFIED');
          }
        } else if (error instanceof RestockReadError) {
          throw new PriceInventoryAdminError(error.reason, error.ebayPriceCents);
        } else {
          return deny(error instanceof AlignDispatchError && error.code === 'ALIGN_DISPATCH_AUTHORITY_UNAVAILABLE'
            ? 'RESTOCK_EBAY_AUTH' : 'RESTOCK_READ_FAILED');
        }
      }
    } else if (await adapter.getOfferBySku(sku) !== null) {
      // An offer appeared outside the captured catalog. Never send a bulk
      // update to it or fall back to Trading. Wait for exact offer evidence.
      return deny('RESTOCK_TARGET_CHANGED');
    }
    const manifestDigest = sha256Digest({
      schemaVersion: 1,
      scope: LISTING_DRAFT_SCOPE,
      kind: 'relist_after_restock',
      ...(oldCents === undefined ? {} : { approvedEbayPriceCents: oldCents }),
      ...(exact ? { exact, actorDigest: input.actorDigest ?? 'inventory-sweep' } : {}),
      sku,
      endedListingId: input.endedListingId,
      quantity,
      price,
    });
    const sourceIdentityKey = ensureIdentity(store, {
      platform: 'shopify',
      kind: 'variant',
      bindingKey: `shopify-variant:${shopify.variantId}`,
      storeDomain: MIGRATION_SCOPE.shopifyStoreDomain,
      externalGid: shopify.variantId,
    }, clock());
    const targetIdentityKey = ensureIdentity(store, {
      platform: 'ebay',
      environment: MIGRATION_SCOPE.ebayEnvironment,
      sellerId: MIGRATION_SCOPE.ebaySellerId,
      marketplaceId: MIGRATION_SCOPE.ebayMarketplaceId,
      kind: 'inventory_sku',
      bindingKey: `ebay-inventory-sku:${sku}`,
      externalId: sku,
    }, clock());
    const scopeKeyForIntent = deriveScopeKey(MIGRATION_SCOPE);
    const priceJobFor = (parent: MigrationDigest, offerId: string, register: boolean) => {
      const identity: ExternalIdentityInput = {
        platform: 'ebay', environment: MIGRATION_SCOPE.ebayEnvironment, sellerId: MIGRATION_SCOPE.ebaySellerId,
        marketplaceId: MIGRATION_SCOPE.ebayMarketplaceId,
        kind: 'offer', bindingKey: `ebay-offer:${offerId}`, externalId: offerId,
      };
      const priceKey = register ? ensureIdentity(store, identity, clock()) : deriveExternalIdentityKey(identity);
      return restockPriceIntent(scopeKeyForIntent, sourceIdentityKey, priceKey, parent);
    };
    // Every click and the automatic marker path share the same durable
    // identity. A different operator, price, quantity or offer state cannot
    // bypass an unresolved attempt. The approval still binds the full manifest.
    const desiredStateDigest = exact ? sha256Digest({
      kind: 'restore_exact_offer', sku, listingId: exact.listingId, offerId: exact.offerId,
    }) : manifestDigest;
    const nowEpochMs = Date.parse(clock());
    let occasion = 0;
    let intentKey = deriveIdempotencyKey({
      scopeKey: scopeKeyForIntent,
      action: 'update_ebay_inventory',
      sourceIdentityKey,
      targetIdentityKey,
      desiredStateDigest,
    });
    while (store.getIntent(intentKey) !== null) {
      const { latestExpiresEpochMs: expiresAt, jobCount } = store.getIntentApprovalState(intentKey);
      const approvalActionable = expiresAt !== null && expiresAt > nowEpochMs;
      if (exact && input.verifyPrevious && store.hasUnsettledJobForIntent(intentKey)) {
        const prior = store.getUnresolvedAlignmentAttempt(intentKey, 'inventory');
        if (!prior || jobCount !== 1 || expiresAt === null || !adapter.verifyRestockOffer) {
          return deny('RESTOCK_PREVIOUS_UNVERIFIED');
        }
        // Expiration alone is never evidence. Require a settled observation
        // window, no live match in a fresh full catalog, then two independent
        // positive reads of the same retained, inactive offer. A 404, timeout,
        // conflicting term or an incomplete read cannot unlock a retry.
        if (approvalActionable || Date.parse(startedCheck) < Date.parse(prior.requiredAtUtc) + APPROVAL_TTL_MS) {
          return deny('RESTOCK_WAIT_FOR_VERIFICATION');
        }
        await waitForReadback();
        try {
          await adapter.verifyRestockOffer({
            sku, offerId: exact.offerId, listingId: exact.listingId, status: exact.status,
            listingStatus: exact.listingStatus, price: checkedPrice, catalogHistoryVerified: true,
          });
        } catch {
          return deny('RESTOCK_PREVIOUS_UNVERIFIED');
        }
        const observedDigest = sha256Digest({
          kind: 'retained_offer_still_unpublished', exact, checkedPrice, startedCheck, completed: clock(),
        });
        const evidence = { authorityEvidenceDigest: manifestDigest, observedDigest, startedAtUtc: startedCheck };
        const child = priceJobFor(intentKey, exact.offerId, false);
        if (store.getIntent(child.intentKey)) {
          const state = store.getIntentApprovalState(child.intentKey);
          // A pause can leave an empty intent before approval. No price
          // action was possible without either an approval or a job.
          const neverApproved = state.jobCount === 0 && state.latestApprovalDigest === null;
          if (!neverApproved && state.jobCount !== 1) return deny('RESTOCK_PREVIOUS_UNVERIFIED');
          if (store.hasUnsettledJobForIntent(child.intentKey)) {
            const change = store.getUnresolvedAlignmentAttempt(child.intentKey, 'price');
            if (!change || state.latestExpiresEpochMs === null) return deny('RESTOCK_PREVIOUS_UNVERIFIED');
            if (state.latestExpiresEpochMs > nowEpochMs
              || Date.parse(startedCheck) < Date.parse(change.requiredAtUtc) + APPROVAL_TTL_MS) {
              return deny('RESTOCK_WAIT_FOR_VERIFICATION');
            }
            // A third price cannot establish what happened to this write.
            const seen = priceEvidence(prior.evidenceDigest, Math.round(Number(checkedPrice.value) * 100));
            if (seen !== change.evidenceDigest && seen !== change.attemptEvidenceDigest) {
              return deny('RESTOCK_PREVIOUS_UNVERIFIED');
            }
            resolveRestockCheck(context, {
              ...evidence, intentKey: child.intentKey, targetIdentityKey: child.targetIdentityKey,
              jobId: change.jobId, attemptId: change.attemptId, responsibility: 'price',
              evidenceDigest: change.evidenceDigest,
              effect: seen === change.evidenceDigest ? 'effect_observed' : 'effect_absent',
            });
          }
        }
        // A prior sweep must not automatically publish after this check.
        const { beliefs } = input.verifyPrevious;
        if (beliefs.endedFor(sku)?.listingId === exact.listingId) beliefs.forgetEnded(sku);
        resolveRestockCheck(context, {
          ...evidence, intentKey, targetIdentityKey, jobId: prior.jobId, attemptId: prior.attemptId,
          responsibility: 'inventory', evidenceDigest: prior.evidenceDigest, effect: 'effect_absent',
        });
        return { status: 'verified-absent', externalCommerceWritesAttempted: 0 };
      }
      if (exact ? jobCount === 0 || store.hasUnsettledJobForIntent(intentKey)
        : approvalActionable && store.hasUnsettledJobForIntent(intentKey)) {
        deny('REALIGN_INTENT_IN_FLIGHT');
      }
      occasion += 1;
      if (occasion > MAX_ALIGNMENT_OCCASIONS) deny('REALIGN_INTENT_OCCASIONS_EXHAUSTED');
      intentKey = deriveIdempotencyKey({
        scopeKey: scopeKeyForIntent,
        action: 'update_ebay_inventory',
        sourceIdentityKey,
        targetIdentityKey,
        desiredStateDigest,
        occasion,
      });
    }
    if (input.verifyPrevious) return deny('RESTOCK_PREVIOUS_UNVERIFIED');
    // A manual verification may consume this marker during the async
    // preflight. Recheck it after inspecting the previous intent, before
    // reserving any fresh automatic action.
    if (!input.actorDigest) {
      const marker = input.sweepMarker?.beliefs.endedFor(sku);
      if (!marker || marker.listingId !== input.endedListingId
        || marker.endedAtUtc !== input.sweepMarker?.endedAtUtc) return deny('RESTOCK_TARGET_CHANGED');
    }
    const { jobId, attemptId, expiresAtUtc } = beginRestockAttempt(context, {
      intentKey, sourceIdentityKey, targetIdentityKey, desiredStateDigest, occasion,
      responsibility: 'inventory', ownershipVersion: ownership!.version, ttl: APPROVAL_TTL_MS,
      evidenceDigest: manifestDigest,
    });
    let dispatchFailed = false;
    let dispatchFailureCode: string | null = null;
    let newListingId: string | null = null;
    let writesAttempted = 0;
    let unconfirmed = 'RESTOCK_STOCK_UNCONFIRMED';
    const checkOfferAuthority = () => {
      if (Date.parse(clock()) >= Date.parse(expiresAtUtc)) deny('RESTOCK_TARGET_CHANGED');
      if (priceOwner) {
        const current = store.getCurrentOwnership('price');
        if (current?.owner !== 'product_pipeline' || !current.singleWriterVerified
          || current.version !== priceOwner.version) deny('RESTOCK_PRICE_OWNERSHIP');
      }
      for (const responsibility of ['inventory', 'listingEndRelist'] as const) {
        const current = store.getCurrentOwnership(responsibility);
        if (current?.owner !== 'product_pipeline' || !current.singleWriterVerified) {
          deny('REALIGN_OWNERSHIP_NOT_ESTABLISHED');
        }
      }
    };
    const beforeOfferWrite = () => {
      checkOfferAuthority();
      writesAttempted += 1;
    };
    try {
      if (exact) {
        if (exact.status === 'UNPUBLISHED') {
          const target = { ...exact, price, quantity, catalogHistoryVerified: true as const };
          // An offer replacement needs a positive allocation. Restore it at
          // the verified old price before making the separate price change.
          const stockTarget = oldCents === undefined ? target : { ...target, price: usd(oldCents) };
          await adapter.restoreUnpublishedStock!(stockTarget, beforeOfferWrite);
          await verifyAfterWrite(() => adapter.verifyRestockOffer!(stockTarget));
          if (oldCents !== undefined) {
            unconfirmed = 'RESTOCK_PRICE_UNCONFIRMED';
            checkOfferAuthority();
            const child = priceJobFor(intentKey, exact.offerId, true);
            const evidenceDigest = priceEvidence(manifestDigest, newCents);
            const change = beginRestockAttempt(context, {
              ...child, sourceIdentityKey, occasion: 0, ttl: APPROVAL_TTL_MS,
              ownershipVersion: priceOwner!.version, responsibility: 'price',
              evidenceDigest, attemptEvidenceDigest: priceEvidence(manifestDigest, oldCents),
            });
            try {
              await adapter.updateUnpublishedPrice!({ ...target, approvedEbayPriceCents: oldCents }, beforeOfferWrite);
            } finally {
              requireRestockCheck(context, change, evidenceDigest);
            }
            const startedAtUtc = clock();
            await verifyAfterWrite(() => adapter.verifyRestockOffer!(target));
            resolveRestockCheck(context, {
              intentKey: child.intentKey, targetIdentityKey: child.targetIdentityKey,
              jobId: change.jobId, attemptId: change.attemptId, responsibility: 'price', evidenceDigest,
              authorityEvidenceDigest: evidenceDigest, startedAtUtc, effect: 'effect_observed',
              observedDigest: sha256Digest({ kind: 'retained_offer_price_verified', target }),
            });
          }
          beforeOfferWrite();
          unconfirmed = 'RESTOCK_PUBLISH_UNCONFIRMED';
          newListingId = await adapter.publishOffer(exact.offerId);
        } else {
          // A PUBLISHED / OUT_OF_STOCK offer needs only a stock update.
          writesAttempted += 1;
          await adapter.updateOfferQuantity({ sku, offerId: exact.offerId, quantity });
          newListingId = exact.listingId;
        }
        unconfirmed = 'RESTOCK_LIVE_UNCONFIRMED';
      } else {
        writesAttempted += 1;
        newListingId = await createTradingAdapter().relistFixedPriceItem({
          listingId: input.endedListingId, quantity, price,
        });
      }
    } catch (error) {
      dispatchFailed = true;
      dispatchFailureCode = safeErrorCode(error);
    }
    requireRestockCheck(context, { jobId, attemptId }, manifestDigest);
    // A retained offer requires direct proof of its exact active listing,
    // price and quantities. A different live listing is never proof.
    const startedAtUtc = clock();
    let observedActive = false;
    let freshDigest: MigrationDigest = sha256Digest({
      schemaVersion: 1, kind: 'relist_observation_unavailable', sku,
    });
    try {
      if (exact) {
        if (newListingId !== null) {
          const listingId = newListingId;
          await verifyAfterWrite(() => adapter.verifyActiveRestock!({
            sku, offerId: exact.offerId, listingId, price, quantity,
          }));
          observedActive = true;
          freshDigest = sha256Digest({
            kind: 'restored_offer', sku, offerId: exact.offerId, newListingId, price, quantity,
          });
        }
      } else {
        const freshDto = await readWorkspace(input.row.id);
        observedActive = freshDto.catalog.ebay.listingId !== null;
        freshDigest = sha256Digest({
          schemaVersion: 1,
          kind: 'relist_observation',
          sku,
          observedListingId: freshDto.catalog.ebay.listingId,
        });
      }
    } catch {
      observedActive = false;
    }
    const completedAtUtc = clock();
    const runId = `price-inventory-run:${uuid()}`;
    const effect = observedActive ? 'effect_observed' : 'effect_absent';
    const resultDigest = sha256Digest({
      schemaVersion: 1,
      manifestDigest,
      kind: 'relist_after_restock',
      effect,
      newListingId,
    });
    // An interrupted two-step operation may have succeeded on eBay. Never
    // turn a failed read or timeout into permission to repeat that write.
    const resolvable = observedActive || (!exact && dispatchFailed);
    store.recordReconciliationRun({
      runId,
      responsibility: 'inventory',
      targetIdentityKey,
      mode: 'production_canary',
      status: 'passed',
      sourceSnapshotDigest: manifestDigest,
      targetSnapshotDigest: freshDigest,
      resultDigest,
      authoritative: resolvable,
      authorityEvidenceDigest: manifestDigest,
      externalWritesObserved: 0,
      startedAtUtc,
      completedAtUtc,
      exceptions: resolvable ? [] : [{
        exceptionId: `price-inventory-exception:${uuid()}`,
        code: 'ALIGNED_STATE_NOT_YET_OBSERVED',
        severity: 'critical' as const,
        subjectIdentityKey: targetIdentityKey,
        detailsDigest: resultDigest,
      }],
      targetEffectObservation: {
        observationId: `price-inventory-observation:${uuid()}`,
        intentKey,
        responsibility: 'inventory',
        effect,
        observedDigest: freshDigest,
      },
      audit: { eventId: `reconciliation:${runId}`, occurredAtUtc: completedAtUtc },
    });
    let resolution: string | null = null;
    if (resolvable) {
      resolution = observedActive ? 'resolved_existing' : 'confirmed_missing';
      const reconciledAtUtc = clock();
      store.resolveUnknownAttempt({
        jobId,
        attemptId,
        resolution: resolution as 'resolved_existing' | 'confirmed_missing',
        reconciliationRunId: runId,
        reconciliationResultDigest: resultDigest,
        reconciledAtUtc,
        audit: { eventId: `resolution:${runId}`, occurredAtUtc: reconciledAtUtc },
      });
    }
    return {
      status: exact && !observedActive ? 'dispatched-unresolved'
        : dispatchFailed ? 'provider-rejected' : 'relisted',
      dispatchMode: 'relisted_after_restock',
      pendingCode: exact && !observedActive ? unconfirmed : null,
      jobId,
      attemptId,
      intentKey,
      manifestDigest,
      providerDispatchReported: !dispatchFailed,
      providerFailureCode: dispatchFailureCode,
      newListingId,
      resolution,
      externalCommerceWritesAttempted: writesAttempted,
    };
  }

  const program = new Command();
  program
    .name('price-inventory-admin')
    .description(
      'Isolated one-action price/inventory alignment dispatch for exactly one eBay listing',
    )
    .showHelpAfterError();

  const withTargetOptions = (command: Command): Command => command
    .requiredOption('--catalog-id <id>', 'Exact listings catalog row id')
    .requiredOption('--sku <sku>', 'Exact raw SKU of the one target')
    .requiredOption('--listing-id <id>', 'Exact eBay listing id of the one target')
    .requiredOption(
      '--offer-id <id>',
      'Exact eBay offer id of the one target, or the literal "none" for a Trading-model target',
    )
    .requiredOption('--field <field>', 'Exactly one aligned field: "price" or "quantity"');

  program
    .command('establish-ownership')
    .description(
      'Record the staged marketplace_connect -> paused -> product_pipeline ownership chain for '
      + 'one responsibility, requiring Marketplace-Connect-disabled evidence',
    )
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .requiredOption('--confirm-scope <sha256>', 'Exact migration scope key confirming the store')
    .requiredOption(
      '--responsibility <responsibility>',
      'Exactly one responsibility to transfer: "price" or "inventory"',
    )
    .requiredOption(
      '--baseline-evidence <sha256>',
      'Digest of the reviewed Marketplace Connect incumbent baseline evidence',
    )
    .requiredOption(
      '--mc-disabled-evidence <sha256>',
      'Digest of the recorded proof that the Marketplace Connect sync toggle for this '
      + 'responsibility is unchecked (REQUIRED before any transfer)',
    )
    .action((options: {
      migrationStore: string;
      confirmScope: string;
      responsibility: string;
      baselineEvidence: string;
      mcDisabledEvidence: string;
    }) => {
      try {
        if (!ESTABLISHABLE_RESPONSIBILITIES.includes(
          options.responsibility as EstablishableResponsibility,
        )) {
          deny('REALIGN_RESPONSIBILITY_INVALID');
        }
        const responsibility = options.responsibility as EstablishableResponsibility;
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('REALIGN_SCOPE_CONFIRMATION_MISMATCH');
        }
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          let current = store.getCurrentOwnership(responsibility);
          if (current && current.owner === 'product_pipeline') {
            io.stdout(JSON.stringify({
              command: 'establish-ownership', status: 'already-established',
              responsibility, version: current.version, externalWritesPerformed: 0,
            }));
            return;
          }
          if (!current) {
            // Truthful v1 genesis: Marketplace Connect is the verified
            // production incumbent for price and inventory.
            const genesisAt = clock();
            store.recordOwnershipVersion({
              responsibility,
              version: 1,
              owner: 'marketplace_connect',
              singleWriterVerified: true,
              evidenceDigest: options.baselineEvidence,
              effectiveAtUtc: genesisAt,
              recordedAtUtc: genesisAt,
              audit: {
                eventId: `ownership:${responsibility}:v1:${uuid()}`,
                occurredAtUtc: genesisAt,
              },
            });
            current = store.getCurrentOwnership(responsibility);
          }
          if (current && current.owner === 'marketplace_connect') {
            // The staged pause requires the Marketplace-Connect-disabled
            // proof: the operator unchecked the sync toggle first.
            const pauseAt = clock();
            store.recordOwnershipVersion({
              responsibility,
              version: current.version + 1,
              owner: 'paused',
              singleWriterVerified: true,
              evidenceDigest: options.mcDisabledEvidence,
              effectiveAtUtc: pauseAt,
              recordedAtUtc: pauseAt,
              audit: {
                eventId: `ownership:${responsibility}:v${current.version + 1}:${uuid()}`,
                occurredAtUtc: pauseAt,
              },
            });
            current = store.getCurrentOwnership(responsibility);
          }
          if (!current || current.owner !== 'paused') {
            throw new PriceInventoryAdminError('REALIGN_OWNERSHIP_CHAIN_INVALID');
          }
          const transferAt = clock();
          store.recordOwnershipVersion({
            responsibility,
            version: current.version + 1,
            owner: 'product_pipeline',
            singleWriterVerified: true,
            evidenceDigest: options.mcDisabledEvidence,
            effectiveAtUtc: transferAt,
            recordedAtUtc: transferAt,
            audit: {
              eventId: `ownership:${responsibility}:v${current.version + 1}:${uuid()}`,
              occurredAtUtc: transferAt,
            },
          });
          io.stdout(JSON.stringify({
            command: 'establish-ownership', status: 'established',
            responsibility, version: current.version + 1, externalWritesPerformed: 0,
          }));
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'establish-ownership', status: 'denied', code: safeErrorCode(error),
        }));
        io.setExitCode(1);
      }
    });

  withTargetOptions(program
    .command('plan')
    .description(
      'Derive and print the exact drift and alignment manifest without any store or provider '
      + 'write',
    ))
    .action(async (options: ExactTargetOptions) => {
      try {
        const target = await deriveExactTarget(readWorkspace, options);
        io.stdout(JSON.stringify({
          command: 'plan',
          status: 'preview',
          ...manifestSummary(target),
        }));
        io.setExitCode(2);
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'plan', status: 'denied', code: safeErrorCode(error),
        }));
        io.setExitCode(1);
      }
    });

  withTargetOptions(program
    .command('dispatch')
    .description(
      'One-action exact-target alignment of one field to eBay, with durable idempotent job '
      + 'state and immediate post-action reconciliation',
    ))
    .requiredOption('--manifest-digest <sha256>', 'Exact manifest digest printed by plan')
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .action(async (options: ExactTargetOptions & {
      manifestDigest: string;
      migrationStore: string;
    }) => {
      try {
        const target = await deriveExactTarget(readWorkspace, options);
        if (target.derived.manifestDigest !== options.manifestDigest) {
          deny('REALIGN_MANIFEST_DIGEST_MISMATCH');
        }
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const result = await dispatchOneAlignment({
            store, target, catalogId: options.catalogId, clock,
          });
          io.stdout(JSON.stringify({ command: 'dispatch', ...result }));
          if (result.resolution !== 'resolved_existing') io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'dispatch', status: 'denied', code: safeErrorCode(error),
        }));
        io.setExitCode(1);
      }
    });


  program
    .command('align-sweep')
    .description(
      'Batched delta-only alignment of ONE field across every drifting listing, using the '
      + 'identical per-target write path as dispatch. Bounded, kill-switchable, journaled.',
    )
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .requiredOption('--confirm-scope <sha256>', 'Exact migration scope key confirming the one store')
    .requiredOption('--field <field>', 'Exactly one aligned field: "price" or "quantity"')
    .requiredOption(
      '--confirm-sweep',
      'Literal acknowledgement that this batch replaces per-action approval (G18 policy)',
    )
    .option('--max-actions <n>', `Provider writes to attempt, max ${SWEEP_HARD_CAP}`)
    .option('--restock-target <json>',
      'Operator approval for exactly one retained offer. Skips all batch work and requires restock policy.')
    .option('--approved-ebay-price-cents <cents>',
      'Confirm the exact prior USD price for one unpublished offer before applying the reviewed Shopify price.')
    .option('--verify-previous-restock',
      'Check one prior unresolved relist against eBay without publishing or changing stock.')
    .option(
      '--belief-store <path>',
      'Quantity-belief cache path. Beliefs are recorded whenever eBay state is '
      + 'observed, and with --suspected-only they also select which listings are read.',
    )
    .option(
      '--relist-on-restock',
      'Restock policy: automatically RELIST a listing this sweep previously ended, when '
      + 'its Shopify quantity is positive again. Quantity and price are overridden to the '
      + 'live Shopify values. Requires --field quantity and --belief-store.',
    )
    .option(
      '--end-at-zero',
      'Sell-out policy: END a Trading listing when the aligned quantity is exactly 0, '
      + 'instead of a quantity revision eBay refuses while the account\'s out-of-stock '
      + 'option is off. A restock relists deliberately. Requires --field quantity.',
    )
    .option(
      '--suspected-only',
      'Read eBay only for listings whose live Shopify quantity disagrees with the '
      + 'remembered eBay quantity (or that have no belief yet). Requires --belief-store '
      + 'and --field quantity.',
    )
    .action(async (options: {
      migrationStore: string;
      confirmScope: string;
      field: string;
      maxActions?: string;
      beliefStore?: string;
      suspectedOnly?: boolean;
      endAtZero?: boolean;
      relistOnRestock?: boolean;
      restockTarget?: string;
      approvedEbayPriceCents?: string;
      verifyPreviousRestock?: boolean;
    }) => {
      const started = new Date().toISOString();
      try {
        const field = exactField(options.field);
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('REALIGN_SCOPE_CONFIRMATION_MISMATCH');
        }
        const requested = options.maxActions === undefined
          ? SWEEP_DEFAULT_CAP
          : Number(options.maxActions);
        if (!Number.isSafeInteger(requested) || requested < 1) deny('SWEEP_MAX_ACTIONS_INVALID');
        const cap = Math.min(requested, SWEEP_HARD_CAP);
        if (options.suspectedOnly) {
          // Beliefs are about quantity only: eBay price does not move on its
          // own the way quantity does when an order consumes stock.
          if (field !== 'quantity') deny('SWEEP_SUSPECTED_REQUIRES_QUANTITY');
          if (!options.beliefStore) deny('SWEEP_BELIEF_STORE_REQUIRED');
        }
        if (options.endAtZero && field !== 'quantity') deny('SWEEP_END_REQUIRES_QUANTITY');
        if (options.relistOnRestock) {
          if (field !== 'quantity') deny('SWEEP_RELIST_REQUIRES_QUANTITY');
          if (!options.beliefStore) deny('SWEEP_RELIST_REQUIRES_BELIEF_STORE');
        }
        const beliefs = options.beliefStore
          ? openBeliefs(options.beliefStore)
          : null;

        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          // Kill switch: ownership. Recording the responsibility back to
          // `paused` stops every sweep immediately and needs no code change.
          const responsibility = FIELD_RESPONSIBILITY[field];
          const ownership = store.getCurrentOwnership(responsibility);
          if (!ownership || ownership.owner !== 'product_pipeline'
            || !ownership.singleWriterVerified) {
            deny('REALIGN_OWNERSHIP_NOT_ESTABLISHED');
          }

          if (options.verifyPreviousRestock && !options.restockTarget) return deny('RESTOCK_PREVIOUS_UNVERIFIED');
          const priorPrice = options.approvedEbayPriceCents;
          if (priorPrice !== undefined && (options.verifyPreviousRestock || !options.restockTarget
            || !/^[1-9][0-9]{0,11}$/u.test(priorPrice))) return deny('RESTOCK_PRICE_APPROVAL_CHANGED');
          if (options.restockTarget !== undefined) {
            if (!options.relistOnRestock || !beliefs) return deny('RESTOCK_TARGET_CHANGED');
            const { actorDigest, ...approved } = parseRestockApproval(options.restockTarget);
            if (priorPrice !== undefined && (approved.status !== 'UNPUBLISHED'
              || Number(priorPrice) === Math.round(Number(approved.price) * 100))) {
              return deny('RESTOCK_PRICE_APPROVAL_CHANGED');
            }
            // A normal UI read can fall back to the last good disk snapshot.
            // Manual restock requires a new successful capture of BOTH stores.
            let fresh: LiveListingCatalogSnapshot;
            try {
              fresh = await (dependencies.getSnapshot ?? captureLiveListingCatalog)();
            } catch {
              return deny('RESTOCK_CATALOG_UNAVAILABLE');
            }
            const row = exactRestockRow(fresh, approved, now());
            const result = await dispatchOneRelist({
              store, row, clock, endedListingId: approved.listingId, exactOffer: approved, actorDigest,
              approvedEbayPriceCents: priorPrice === undefined ? undefined : Number(priorPrice),
              verifyPrevious: options.verifyPreviousRestock ? { beliefs } : undefined,
            });
            if (options.verifyPreviousRestock) {
              if (result.status !== 'verified-absent') return deny('RESTOCK_PREVIOUS_UNVERIFIED');
              io.stdout(JSON.stringify({
                command: 'verify-previous-restock', status: 'verified-absent', sku: approved.sku,
                offerId: approved.offerId, listingId: approved.listingId,
              }));
              return;
            }
            const verified = result.resolution === 'resolved_existing';
            if (verified) {
              if (beliefs.endedFor(approved.sku)?.listingId === approved.listingId) {
                beliefs.forgetEnded(approved.sku);
              }
              beliefs.forget(approved.sku);
            }
            io.stdout(JSON.stringify({
              command: 'restock-offer', status: verified ? 'verified' : 'pending',
              sku: approved.sku, offerId: approved.offerId, listingId: verified ? result.newListingId : null,
              jobId: result.jobId, attemptId: result.attemptId, code: result.pendingCode,
            }));
            return;
          }
          const prices = field === 'price' ? createPriceSweep(dependencies) : null;
          const snapshot = await (prices?.getSnapshot ?? getSnapshot)();
          const active = (snapshot.rows ?? []).filter((row) =>
            row.lifecycleStatus === 'active'
            && row.ebay.listingId !== null
            && row.ebay.sku !== null
            && row.ebay.sku !== ''
            && row.shopify !== null);

          // Belief-gated selection. The remembered eBay quantity decides which
          // listings are WORTH an eBay read; it never decides what is written.
          // Every selected listing still goes through the real plan, which
          // reads eBay for the true `before`. A stale belief can only cost an
          // extra check or defer one to the scheduled full sweep.
          const remembered = beliefs?.all() ?? new Map();
          const candidates = options.suspectedOnly
            ? active.filter((row) => {
              const belief = remembered.get(row.ebay.sku as string);
              if (!belief) return true; // never observed — must look
              if (belief.listingId !== row.ebay.listingId) return true; // relisted
              return belief.quantity !== (row.shopify?.available ?? null);
            })
            : prices ? active.filter(eligibleForPriceSweep) : active;

          const results: Array<Record<string, unknown>> = [];
          let scanned = 0;
          let aligned = 0;
          let skippedNoDrift = 0;
          let failed = 0;

          for (const row of candidates) {
            if ((prices?.attempts ?? aligned) >= cap) break;
            scanned += 1;
            const targetOptions = {
              catalogId: row.id,
              sku: row.ebay.sku as string,
              listingId: row.ebay.listingId as string,
              offerId: row.ebay.offerId ?? 'none',
              field,
            };
            let target: Awaited<ReturnType<typeof deriveExactTarget>>;
            try {
              target = await deriveExactTarget(prices?.readWorkspace ?? readWorkspace, targetOptions);
            } catch (error) {
              // PLAN_NO_DRIFT is the overwhelmingly common case and is not a
              // failure: delta-only means an aligned listing is simply skipped.
              const code = safeErrorCode(error);
              if (code === 'PLAN_NO_DRIFT') {
                skippedNoDrift += 1;
                // A real eBay read just proved eBay agrees with Shopify, so
                // this is a genuine observation of eBay state, not a guess.
                if (beliefs && field === 'quantity' && row.shopify?.available != null) {
                  beliefs.record({
                    sku: targetOptions.sku,
                    listingId: targetOptions.listingId,
                    quantity: row.shopify.available,
                    source: 'observed_no_drift',
                    observedAtUtc: new Date().toISOString(),
                  });
                }
              } else {
                failed += 1;
                results.push({ sku: targetOptions.sku, status: 'skipped', code });
              }
              continue;
            }
            try {
              const result = await dispatchOneAlignment({
                store, target, catalogId: row.id, clock,
                priceSweep: prices,
                endAtZero: options.endAtZero === true,
              });
              // A provider-accepted END is remembered so a restock can
              // relist this exact listing automatically. A hint, not
              // authority: eBay refuses a relist of anything that is not this
              // seller's ended listing.
              if (beliefs && result.dispatchMode === 'ended_at_zero'
                && result.providerDispatchReported === true) {
                beliefs.recordEnded({
                  sku: targetOptions.sku,
                  listingId: targetOptions.listingId,
                  endedAtUtc: new Date().toISOString(),
                });
              }
              // Aligned means the PROVIDER accepted the write -- never merely
              // that a dispatch was attempted. Counting rejected dispatches
              // as aligned reported failed=0 while eBay kept selling stock
              // that was gone.
              if (result.providerDispatchReported === false) {
                failed += 1;
                results.push({
                  sku: targetOptions.sku,
                  status: 'provider-rejected',
                  code: (result.providerFailureCode as string | null) ?? 'PROVIDER_DISPATCH_REJECTED',
                });
                if (beliefs && field === 'quantity') beliefs.forget(targetOptions.sku);
                continue;
              }
              aligned += 1;
              results.push({ sku: targetOptions.sku, ...result });
              // Only remember a value reconciliation confirmed landed. An
              // unresolved dispatch leaves the belief absent, so the next
              // sweep re-reads this listing rather than trusting a write we
              // could not verify.
              if (beliefs && field === 'quantity') {
                if (result.resolution === 'resolved_existing'
                  && row.shopify?.available != null) {
                  beliefs.record({
                    sku: targetOptions.sku,
                    listingId: targetOptions.listingId,
                    quantity: row.shopify.available,
                    source: 'aligned',
                    observedAtUtc: new Date().toISOString(),
                  });
                } else {
                  beliefs.forget(targetOptions.sku);
                }
              }
            } catch (error) {
              failed += 1;
              results.push({
                sku: targetOptions.sku, status: 'denied', code: safeErrorCode(error),
              });
              // A failed action leaves eBay in an unknown state for this SKU.
              if (beliefs && field === 'quantity') beliefs.forget(targetOptions.sku);
            }
          }

          // Restock phase: rows with stock but no live listing, whose
          // listing THIS sweep previously ended, are relisted automatically.
          // Selection is marker-driven (zero extra eBay reads); correctness
          // is enforced by eBay and the post-dispatch check, never by the
          // marker.
          let relisted = 0;
          let relistAttempts = 0;
          let relistWrites = 0;
          if (options.relistOnRestock && beliefs) {
            const restockRows = (snapshot.rows ?? []).filter((row) =>
              row.ebay.listingId === null
              && (row.lifecycleStatus === 'not_listed' || row.ebay.restockOffer !== undefined)
              && row.shopify?.productStatus === 'ACTIVE'
              && typeof row.ebay.sku === 'string' && row.ebay.sku !== ''
              && row.shopify !== null
              && typeof row.shopify.available === 'number' && row.shopify.available > 0
              && /^[0-9]+(?:[.][0-9]+)?$/u.test(row.shopify.price?.amount ?? '')
              // The operator's `no-ebay` hold tag: never relist a held product.
              && !hasEbayHoldTag(row.shopify.productTags)
              && beliefs.endedFor(row.ebay.sku) !== null);
            for (const row of restockRows) {
              if (relistAttempts >= RELIST_HARD_CAP) break;
              const sku = row.ebay.sku as string;
              const marker = beliefs.endedFor(sku);
              if (!marker) continue;
              scanned += 1;
              try {
                const exactOffer = row.ebay.restockOffer ? parseRestockTarget({
                  ...row.ebay.restockOffer, catalogId: row.id, sku,
                  quantity: row.shopify?.available, price: row.shopify?.price.amount,
                }) : null;
                if (row.ebay.restockOffer) {
                  if (!exactOffer || exactOffer.listingId !== marker.listingId) {
                    throw new PriceInventoryAdminError('RESTOCK_TARGET_CHANGED');
                  }
                  exactRestockRow(snapshot, exactOffer, now());
                }
                relistAttempts += 1;
                const result = await dispatchOneRelist({
                  store, row, exactOffer: exactOffer ?? undefined,
                  endedListingId: marker.listingId,
                  sweepMarker: { beliefs, endedAtUtc: marker.endedAtUtc },
                  clock,
                });
                relistWrites += Number(result.externalCommerceWritesAttempted);
                if (result.status === 'dispatched-unresolved') {
                  failed += 1;
                  results.push({ sku, ...result });
                  continue;
                }
                if (result.providerDispatchReported === false) {
                  failed += 1;
                  results.push({
                    sku,
                    status: 'provider-rejected',
                    code: (result.providerFailureCode as string | null)
                      ?? 'PROVIDER_DISPATCH_REJECTED',
                  });
                  // eBay refused this relist (window expired, listing not
                  // endable, ...): the marker cannot succeed later either,
                  // so drop it rather than failing every future sweep. The
                  // listing stays in the not-listed bucket for a manual
                  // decision.
                  beliefs.forgetEnded(sku);
                  continue;
                }
                relisted += 1;
                results.push({ sku, ...result });
                // The marker is consumed; the new listing is re-observed by
                // the next sweep, so no belief is asserted for it here.
                beliefs.forgetEnded(sku);
                beliefs.forget(sku);
              } catch (error) {
                failed += 1;
                results.push({ sku, status: 'denied', code: safeErrorCode(error) });
              }
            }
          }

          io.stdout(JSON.stringify({
            command: 'align-sweep',
            status: failed === 0 ? 'swept' : 'swept-with-failures',
            field,
            responsibility,
            startedAtUtc: started,
            completedAtUtc: new Date().toISOString(),
            mode: options.suspectedOnly ? 'suspected-only' : 'full',
            activeListings: active.length,
            candidates: candidates.length,
            ebayReadsAvoided: active.length - candidates.length,
            scanned,
            aligned,
            skippedNoDrift,
            failed,
            cap,
            relisted,
            externalCommerceWritesAttempted: prices?.attempts ?? (aligned + relistWrites),
            results,
          }));
          if (failed > 0) io.setExitCode(1);
        } finally {
          beliefs?.close();
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'align-sweep', status: 'denied', code: safeErrorCode(error),
          ...(error instanceof PriceInventoryAdminError && error.code === 'RESTOCK_PRICE_CHANGED'
            ? { ebayPriceCents: error.ebayPriceCents } : {}),
        }));
        io.setExitCode(1);
      }
    });

  withTargetOptions(program
    .command('reconcile')
    .description(
      'Re-run post-dispatch reconciliation for an outstanding reconciliation_required job. '
      + '--before/--after must reproduce the exact dispatched manifest digest',
    ))
    .requiredOption('--manifest-digest <sha256>', 'Exact manifest digest printed by plan')
    .requiredOption(
      '--before <value>',
      'Exact before-value from the dispatched manifest, or the literal "none" for null',
    )
    .requiredOption('--after <value>', 'Exact after-value from the dispatched manifest')
    .option(
      '--best-offer-floors <json>',
      'Exact manifest.bestOfferFloors JSON from plan, when the manifest carried one (L105)',
    )
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .requiredOption('--job-id <id>', 'Exact job id printed by dispatch')
    .requiredOption('--attempt-id <id>', 'Exact attempt id printed by dispatch')
    .option(
      '--accept-absent',
      'Explicitly accept a still-absent aligned effect as the terminal confirmed_missing outcome',
    )
    .action(async (options: ExactTargetOptions & {
      manifestDigest: string;
      before: string;
      after: string;
      bestOfferFloors?: string;
      migrationStore: string;
      jobId: string;
      attemptId: string;
      acceptAbsent?: boolean;
    }) => {
      try {
        const field = exactField(options.field);
        const workspaceDto = await readWorkspace(options.catalogId);
        const freshBasis = deriveListingDraftBasis(workspaceDto);
        assertExactTarget(freshBasis, options);
        const derived = reconstructAlignmentManifest({
          identity: freshBasis.identity,
          field,
          before: options.before === 'none' ? null : options.before,
          after: options.after,
          bestOfferFloors: options.bestOfferFloors === undefined
            ? null
            : parseBestOfferFloors(options.bestOfferFloors),
        });
        if (derived.manifestDigest !== options.manifestDigest) {
          deny('REALIGN_MANIFEST_DIGEST_MISMATCH');
        }
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const identityInputs = alignmentIdentityInputs(freshBasis.identity, field);
          const sourceIdentityKey = deriveExternalIdentityKey(identityInputs.source);
          const targetIdentityKey = deriveExternalIdentityKey(identityInputs.target);
          const intentKey = deriveIdempotencyKey({
            scopeKey: deriveScopeKey(MIGRATION_SCOPE),
            action: FIELD_ACTION[field],
            sourceIdentityKey,
            targetIdentityKey,
            desiredStateDigest: derived.manifestDigest,
          });
          if (store.getIntent(intentKey) === null) deny('REALIGN_INTENT_NOT_FOUND');
          const reconciliation = await runReconciliation({
            store,
            derived,
            field,
            intentKey,
            targetIdentityKey,
            jobId: options.jobId,
            attemptId: options.attemptId,
            readWorkspace,
            catalogId: options.catalogId,
            clock,
            uuid,
            resolveAbsent: options.acceptAbsent === true,
          });
          io.stdout(JSON.stringify({
            command: 'reconcile',
            status: reconciliation.resolution === null ? 'unresolved' : 'reconciled',
            jobId: options.jobId,
            attemptId: options.attemptId,
            field,
            effect: reconciliation.effect,
            resolution: reconciliation.resolution,
            reconciliationRunId: reconciliation.runId,
            externalWritesPerformed: 0,
          }));
          if (reconciliation.resolution === null) io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'reconcile', status: 'denied', code: safeErrorCode(error),
        }));
        io.setExitCode(1);
      }
    });

  return program;
}
