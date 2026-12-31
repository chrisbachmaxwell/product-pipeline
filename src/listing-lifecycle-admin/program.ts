/**
 * Isolated listing-lifecycle operator CLI — the listing CREATE and listing
 * END provider dispatch slice (Marketplace Connect replacement, migration
 * store schema v3).
 *
 * It is never imported or mounted by the server. One `dispatch-create` or
 * `dispatch-end` invocation is the one-action, exact-target operator
 * approval: the operator must name the exact catalog row, SKU (plus listing
 * id / offer id for an end), draft revision digest (for a create), AND the
 * manifest digest previously printed by the matching preflight. Any
 * mismatch, stale remote state, missing ownership, consumed approval, or
 * foreign target fails closed before a provider write. Every intent,
 * approval, job, attempt, reconciliation run, and resolution is recorded
 * durably in the migration-state store's hash-chained audit before and after
 * the bounded provider calls.
 *
 * Relist has no separate code path: relisting an ended item is a re-run of
 * the create ceremony once the item is a clean not-listed workspace row.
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
import {
  openListingControlStoreReadOnly,
  sha256Digest,
  type Digest,
  type ListingRevision,
} from '../listing-control-store/index.js';
import { LISTING_DRAFT_SCOPE } from '../listing-control-config.js';
import {
  deriveListingDraftBasis,
  reviewCreateSpecifics,
  ListingDraftServiceError,
  type ListingDraftBasis,
} from '../server/listing-draft-service.js';
import { createListingWorkspaceReader, readListingWorkspace } from '../server/listing-workspace-reader.js';
import { captureLiveListingCatalog, getRuntimeEbayReadToken } from '../server/live-listing-catalog-source.js';
import { createEnrichedListingDetailReader } from '../server/enriched-listing-detail.js';
import type { ListingWorkspaceDto } from '../server/listing-workspace-reader.js';
import {
  applyListingCreateDescriptionTemplate,
  assertFreshBasisMatchesCreateRevision,
  buildListingCreatePayloads,
  classifyCreateOutcome,
  createReadbackEvidence,
  classifyEndOutcome,
  deriveLegacyListingCreateManifest,
  deriveListingCreateManifest,
  derivePriceOnlyListingCreateManifest,
  deriveListingEndManifest,
  ListingLifecycleManifestError,
  prevalidateListingCreateManifest,
  type DerivedListingCreateManifest,
  type DerivedListingEndManifest,
  type LifecycleOutcome,
} from './manifest.js';
import {
  deriveListingCreateRecoveryManifest,
  deriveOrphanedArtifactRecoveryManifest,
  ListingCreateRecoveryError,
  requireRecordedUnpublishedOffer,
  type DerivedListingCreateRecoveryManifest,
} from './recovery.js';
import {
  createListingRecoverDispatchAdapter,
  ListingRecoverDispatchError,
  type ListingRecoverDispatchAdapter,
} from './recover-dispatch-adapter.js';
import { LISTING_DESCRIPTION_TEMPLATE_VERSION } from '../server/listing-description-template.js';
import {
  createListingCreateDispatchAdapter,
  createProductionDispatchTokenProvider,
  ListingCreateDispatchError,
  type ListingCreateDispatchAdapter,
  type ListingCreateDispatchHttpDiagnostic,
  type ListingCreateDispatchOutcomeClass,
} from './create-dispatch-adapter.js';
import {
  createInventoryWithdrawDispatchAdapter,
  createTradingEndDispatchAdapter,
  ListingEndDispatchError,
  type InventoryWithdrawDispatchAdapter,
  type TradingEndDispatchAdapter,
} from './end-dispatch-adapter.js';

const APPROVAL_TTL_MS = 10 * 60_000;
const INTERRUPTED_CREATE_MIN_AGE_MS = 60 * 60_000;
const VALUE_PREVIEW_LENGTH = 120;

type LifecycleResponsibility = 'listingCreate' | 'listingEndRelist';
const LIFECYCLE_RESPONSIBILITIES: readonly LifecycleResponsibility[] =
  Object.freeze(['listingCreate', 'listingEndRelist']);

export type ListingLifecycleAdminIo = {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
  setExitCode: (code: number) => void;
};

const defaultIo: ListingLifecycleAdminIo = {
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

export type ListingLifecycleAdminDependencies = Readonly<{
  readWorkspace?: (catalogId: string) => Promise<ListingWorkspaceDto>;
  readCreatedWorkspace?: (catalogId: string) => Promise<ListingWorkspaceDto>;
  draftDatabasePath?: () => string | undefined;
  openDraftStoreReadOnly?: typeof openListingControlStoreReadOnly;
  openMigration?: typeof openMigrationStore;
  createCreateAdapter?: () => ListingCreateDispatchAdapter;
  createTradingEndAdapter?: () => TradingEndDispatchAdapter;
  createWithdrawAdapter?: () => InventoryWithdrawDispatchAdapter;
  createRecoverAdapter?: () => ListingRecoverDispatchAdapter;
  now?: () => Date;
  uuid?: () => string;
  io?: ListingLifecycleAdminIo;
}>;

const MIGRATION_SCOPE: IntegrationScope = Object.freeze({
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
});

class ListingLifecycleAdminError extends Error {
  constructor(readonly code: string) {
    super('Listing lifecycle operation denied');
    this.name = 'ListingLifecycleAdminError';
  }
}

const deny = (code: string): never => {
  throw new ListingLifecycleAdminError(code);
};

function safeError(error: unknown): { code: string; field?: string } {
  if (error instanceof ListingLifecycleAdminError) return { code: error.code };
  if (error instanceof ListingLifecycleManifestError) {
    return error.field === null
      ? { code: error.code }
      : { code: error.code, field: error.field };
  }
  if (error instanceof ListingCreateDispatchError) return { code: error.code };
  if (error instanceof ListingEndDispatchError) return { code: error.code };
  if (error instanceof ListingCreateRecoveryError) return { code: error.code };
  if (error instanceof ListingRecoverDispatchError) return { code: error.code };
  if (error instanceof ListingDraftServiceError) return { code: error.code };
  if (error instanceof MigrationStoreError) return { code: `MIGRATION_STORE_${error.code}` };
  return { code: 'LISTING_LIFECYCLE_DENIED' };
}

function preview(value: string | null): { preview: string | null; length: number } {
  if (value === null) return { preview: null, length: 0 };
  return {
    preview: value.length > VALUE_PREVIEW_LENGTH
      ? `${value.slice(0, VALUE_PREVIEW_LENGTH)}…`
      : value,
    length: value.length,
  };
}

/**
 * Exact-target offer-id acceptance for an end: an inventory-model target must
 * be named by its exact offer id, while a Trading-model target (which has no
 * offer) must be named with the literal `none` — any other combination is a
 * mismatch, so `none` can never select an inventory-managed listing.
 */
function exactOfferIdMatches(ebayOfferId: string | null, optionValue: string): boolean {
  return ebayOfferId === null ? optionValue === 'none' : ebayOfferId === optionValue;
}

function createMonotonicClock(now: () => Date): () => string {
  let lastMs = 0;
  return () => {
    const currentMs = Math.max(now().getTime(), lastMs);
    lastMs = currentMs;
    return new Date(currentMs).toISOString();
  };
}

// Measure from the durable dispatch boundary, not job reservation or a caller's timestamp.
function interruptedCreateTime(recordedAtUtc: string, clock: () => string): string {
  let occurredAtUtc: string;
  try {
    occurredAtUtc = clock();
  } catch {
    return deny('CREATE_DISPATCH_TIME_INVALID');
  }
  const recorded = Date.parse(recordedAtUtc);
  const age = Date.parse(occurredAtUtc) - recorded;
  if (!Number.isSafeInteger(age) || age < 0 || new Date(recorded).toISOString() !== recordedAtUtc) {
    return deny('CREATE_DISPATCH_TIME_INVALID');
  }
  if (age < INTERRUPTED_CREATE_MIN_AGE_MS) deny('CREATE_DISPATCH_TOO_RECENT');
  return occurredAtUtc;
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

function sourceVariantIdentity(shopifyVariantGid: string): ExternalIdentityInput {
  return {
    platform: 'shopify',
    kind: 'variant',
    bindingKey: `shopify-variant:${shopifyVariantGid}`,
    storeDomain: MIGRATION_SCOPE.shopifyStoreDomain,
    externalGid: shopifyVariantGid,
  };
}

/**
 * The migration store requires a create_ebay_listing target of kind
 * `inventory_sku` (see assertActionIdentityShape): the target is registered
 * with the planned eBay inventory-item SKU — the raw SKU the Inventory/Offer
 * model will bind — because no listing or offer id exists yet.
 */
function createTargetIdentity(sku: string): ExternalIdentityInput {
  return {
    platform: 'ebay',
    kind: 'inventory_sku',
    bindingKey: `ebay-inventory-sku:${sku}`,
    environment: MIGRATION_SCOPE.ebayEnvironment,
    sellerId: MIGRATION_SCOPE.ebaySellerId,
    marketplaceId: MIGRATION_SCOPE.ebayMarketplaceId,
    externalId: sku,
  };
}

/**
 * The migration store requires an end_or_relist_ebay_listing target of kind
 * `listing` (see assertActionIdentityShape): the exact live eBay listing id.
 */
function endTargetIdentity(listingId: string): ExternalIdentityInput {
  return {
    platform: 'ebay',
    kind: 'listing',
    bindingKey: `ebay-listing:${listingId}`,
    environment: MIGRATION_SCOPE.ebayEnvironment,
    sellerId: MIGRATION_SCOPE.ebaySellerId,
    marketplaceId: MIGRATION_SCOPE.ebayMarketplaceId,
    externalId: listingId,
  };
}

type CreateTargetOptions = {
  catalogId: string;
  sku: string;
  revisionDigest: string;
  descriptionTemplate?: string;
};

type EndTargetOptions = {
  catalogId: string;
  sku: string;
  listingId: string;
  offerId: string;
  reason: string;
};

type DerivedCreateTarget = {
  basis: ListingDraftBasis;
  revision: ListingRevision;
  derived: DerivedListingCreateManifest;
  descriptionTemplate: {
    templateVersion: typeof LISTING_DESCRIPTION_TEMPLATE_VERSION;
    applied: boolean;
  } | null;
};

type DerivedEndTarget = {
  basis: ListingDraftBasis;
  derived: DerivedListingEndManifest;
};

type ResolvedDependencies = Required<Pick<ListingLifecycleAdminDependencies,
  'readWorkspace' | 'draftDatabasePath' | 'openDraftStoreReadOnly'>>;

function loadLatestRevision(
  dependencies: ResolvedDependencies,
  shopifyVariantGid: string,
  revisionDigest: string,
): ListingRevision {
  const draftPath = dependencies.draftDatabasePath();
  if (typeof draftPath !== 'string' || draftPath.length === 0) {
    deny('CREATE_DRAFT_STORE_UNAVAILABLE');
  }
  const draftStore = dependencies.openDraftStoreReadOnly({
    databasePath: draftPath as string,
    expectedScope: LISTING_DRAFT_SCOPE,
  });
  let revision: ListingRevision | null;
  try {
    revision = draftStore.getLatestRevision(shopifyVariantGid);
  } finally {
    draftStore.close();
  }
  if (revision === null) deny('CREATE_DRAFT_REVISION_MISSING');
  if ((revision as ListingRevision).revisionDigest !== revisionDigest) {
    deny('CREATE_DRAFT_REVISION_MISMATCH');
  }
  return revision as ListingRevision;
}

// The price-based release stopped requiring a saved fulfillment policy.
// Match those jobs even when there is no older draft-policy digest to check.
function historicalCreateDerivations(revision: ListingRevision) {
  const versions = [derivePriceOnlyListingCreateManifest];
  if (revision.fields.some((field) => field.field === 'fulfillment_policy' && field.proposedValue)) {
    versions.push(deriveLegacyListingCreateManifest);
  }
  return versions;
}

function createManifestWithTemplate(
  derived: DerivedListingCreateManifest,
  revision: ListingRevision,
  templateVersion?: string,
): DerivedListingCreateManifest {
  if (templateVersion === undefined) return derived;
  return applyListingCreateDescriptionTemplate({ derived, revision, templateVersion });
}

async function deriveCreateTarget(
  dependencies: ResolvedDependencies,
  options: CreateTargetOptions,
): Promise<DerivedCreateTarget> {
  if (options.descriptionTemplate !== undefined
    && options.descriptionTemplate !== LISTING_DESCRIPTION_TEMPLATE_VERSION) {
    deny('CREATE_TEMPLATE_UNSUPPORTED');
  }
  const workspaceDto = await dependencies.readWorkspace(options.catalogId);
  const basis = deriveListingDraftBasis(workspaceDto);
  if (basis.identity.rawSku !== options.sku) deny('CREATE_EXACT_TARGET_MISMATCH');
  // A create requires a not-listed target: no eBay artifacts of any kind.
  if (basis.identity.managementModel !== 'unmanaged'
    || basis.identity.ebayListingId !== null
    || basis.identity.ebayOfferId !== null
    || basis.identity.ebayInventorySku !== null) {
    deny('CREATE_TARGET_ALREADY_LISTED');
  }
  const revision = loadLatestRevision(
    dependencies, basis.identity.shopifyVariantGid, options.revisionDigest,
  );
  const baseManifest = deriveListingCreateManifest(revision);
  assertFreshBasisMatchesCreateRevision({ revision, freshBasis: basis });
  const specifics = await reviewCreateSpecifics(basis, revision);
  if (specifics?.review.length) deny('CREATE_SPECIFICS_REVIEW');
  if (specifics?.changed) deny('CREATE_BASE_STALE');
  const derived = createManifestWithTemplate(baseManifest, revision, options.descriptionTemplate);
  const descriptionTemplate: DerivedCreateTarget['descriptionTemplate'] =
    options.descriptionTemplate === undefined ? null : {
      templateVersion: LISTING_DESCRIPTION_TEMPLATE_VERSION,
      applied: true,
    };
  // Bounded local pre-publish validation (L30): every documented publish
  // prerequisite that can be proven locally is proven here — at preflight and
  // again at dispatch, on the final template-applied manifest — before any
  // provider write is reachable.
  prevalidateListingCreateManifest(derived.manifest);
  return { basis, revision, derived, descriptionTemplate };
}

async function deriveEndTarget(
  dependencies: ResolvedDependencies,
  options: EndTargetOptions,
): Promise<DerivedEndTarget> {
  const workspaceDto = await dependencies.readWorkspace(options.catalogId);
  const basis = deriveListingDraftBasis(workspaceDto);
  const derived = deriveListingEndManifest({ basis, reason: options.reason });
  const identity = basis.identity;
  if (identity.rawSku !== options.sku
    || identity.ebayListingId !== options.listingId
    || !exactOfferIdMatches(identity.ebayOfferId, options.offerId)) {
    deny('END_EXACT_TARGET_MISMATCH');
  }
  return { basis, derived };
}

function createManifestSummary(target: DerivedCreateTarget): Record<string, unknown> {
  const { manifest, manifestDigest } = target.derived;
  return {
    manifestSchemaVersion: manifest.schemaVersion,
    manifestDigest,
    action: manifest.action,
    descriptionPlacement: manifest.descriptionPlacement,
    revisionId: manifest.revisionId,
    revisionNumber: manifest.revisionNumber,
    revisionDigest: manifest.revisionDigest,
    identity: manifest.identity,
    proposed: {
      title: preview(manifest.proposed.title),
      categoryId: manifest.proposed.categoryId,
      conditionId: manifest.proposed.conditionId,
      conditionEnum: manifest.proposed.conditionEnum,
      conditionDescription: preview(manifest.proposed.conditionDescription),
      inventoryProductDescription: preview(manifest.proposed.inventoryProductDescription),
      description: preview(manifest.proposed.description),
      imageCount: manifest.proposed.images.length,
      aspects: manifest.proposed.aspects,
      fulfillmentPolicyId: manifest.proposed.fulfillmentPolicyId,
      paymentPolicyId: manifest.proposed.paymentPolicyId,
      returnPolicyId: manifest.proposed.returnPolicyId,
      merchantLocationKey: manifest.proposed.merchantLocationKey,
      price: manifest.proposed.price,
      quantity: manifest.proposed.quantity,
      listingDuration: manifest.proposed.listingDuration,
      bestOfferEnabled: manifest.proposed.bestOfferEnabled,
    },
    ...(target.descriptionTemplate === null
      ? {}
      : { descriptionTemplate: target.descriptionTemplate }),
    externalWritesPerformed: 0,
  };
}

function endManifestSummary(target: DerivedEndTarget): Record<string, unknown> {
  const { manifest, manifestDigest } = target.derived;
  return {
    manifestDigest,
    action: manifest.action,
    reason: manifest.reason,
    identity: manifest.identity,
    observedTitleDigest: manifest.observedTitleDigest,
    externalWritesPerformed: 0,
  };
}

type LifecycleEffect =
  | 'created_state_observed'
  | 'created_state_absent'
  | 'offer_unpublished'
  | 'ended_state_observed'
  | 'ended_state_absent'
  | 'unverified';

function effectLabel(
  responsibility: LifecycleResponsibility,
  kind: LifecycleOutcome['kind'],
): LifecycleEffect {
  if (kind === 'artifact') return 'offer_unpublished';
  if (kind === 'unverified') return 'unverified';
  if (responsibility === 'listingCreate') {
    return kind === 'observed' ? 'created_state_observed' : 'created_state_absent';
  }
  return kind === 'observed' ? 'ended_state_observed' : 'ended_state_absent';
}

function unresolvedExceptionCode(
  responsibility: LifecycleResponsibility,
  kind: LifecycleOutcome['kind'],
): string {
  if (kind === 'artifact') return 'CREATE_OFFER_UNPUBLISHED';
  if (kind === 'unverified') {
    return responsibility === 'listingCreate' ? 'CREATE_STATE_UNVERIFIED' : 'END_STATE_UNVERIFIED';
  }
  return responsibility === 'listingCreate'
    ? 'CREATED_STATE_NOT_YET_OBSERVED'
    : 'ENDED_STATE_NOT_YET_OBSERVED';
}

async function runLifecycleReconciliation(input: {
  store: MigrationStore;
  responsibility: LifecycleResponsibility;
  intentKey: MigrationDigest;
  targetIdentityKey: MigrationDigest;
  jobId: string;
  attemptId: string;
  readWorkspace: (catalogId: string) => Promise<ListingWorkspaceDto>;
  catalogId: string;
  clock: () => string;
  uuid: () => string;
  manifestDigest: Digest;
  authorityEvidenceDigest: Digest;
  classify: (workspace: ListingWorkspaceDto) => LifecycleOutcome;
  /**
   * `confirmed_missing` is a terminal claim. It may be recorded only when the
   * the first provider PUT was definitely rejected before any durable artifact
   * could exist (immediate post-dispatch path) or when the operator
   * explicitly accepts absence after the observation window
   * (`reconcile --accept-absent`). An absent state without that authority
   * stays unresolved so propagation delay can never terminalize a job
   * prematurely — and an existing unpublished artifact is never "absent".
   */
  resolveAbsent: boolean;
}): Promise<{
  effect: LifecycleEffect;
  resolution: string | null;
  runId: string;
  unresolvedCode: string | null;
  outcome: LifecycleOutcome;
}> {
  const startedAtUtc = input.clock();
  // A transport failure after a possible publish must remain an uncertain
  // observation. Never report it as a dispatch refusal or a removable draft.
  const freshDto = await input.readWorkspace(input.catalogId).catch(error => {
    if (input.responsibility !== 'listingCreate') throw error;
    return null;
  });
  const outcome: LifecycleOutcome = freshDto ? input.classify(freshDto) : {
    kind: 'unverified', observedListingId: null, observedOfferId: null,
    observedDigest: sha256Digest({ kind: 'create_readback_unavailable', startedAtUtc }),
  };
  const completedAtUtc = input.clock();
  const runId = `listing-lifecycle-run:${input.uuid()}`;
  const resultDigest = sha256Digest({
    schemaVersion: 1,
    responsibility: input.responsibility,
    manifestDigest: input.manifestDigest,
    kind: outcome.kind,
    observedListingId: outcome.observedListingId,
    observedOfferId: outcome.observedOfferId,
    observedDigest: outcome.observedDigest,
  });
  const resolvable = outcome.kind === 'observed'
    || (outcome.kind === 'absent' && input.resolveAbsent);
  const effect = effectLabel(input.responsibility, outcome.kind);
  const unresolvedCode = resolvable ? null
    : outcome.specificsStatus === 'mismatch' ? 'CREATE_SPECIFICS_MISMATCH'
    : outcome.specificsStatus === 'unverified' ? 'CREATE_SPECIFICS_UNVERIFIED'
    : outcome.descriptionMismatch ? 'CREATE_DESCRIPTION_MISMATCH'
    : unresolvedExceptionCode(input.responsibility, outcome.kind);
  const exceptions = unresolvedCode === null ? [] : [{
    exceptionId: `listing-lifecycle-exception:${input.uuid()}`,
    code: unresolvedCode,
    severity: 'critical' as const,
    subjectIdentityKey: input.targetIdentityKey,
    detailsDigest: resultDigest,
  }];
  const observation = outcome.kind === 'observed' || outcome.kind === 'absent' ? {
    observationId: `listing-lifecycle-observation:${input.uuid()}`,
    intentKey: input.intentKey,
    responsibility: input.responsibility,
    effect: outcome.kind === 'observed' ? 'effect_observed' as const : 'effect_absent' as const,
    observedDigest: outcome.observedDigest,
  } : null;
  input.store.recordReconciliationRun({
    runId,
    responsibility: input.responsibility,
    targetIdentityKey: input.targetIdentityKey,
    mode: 'production_canary',
    status: 'passed',
    sourceSnapshotDigest: input.manifestDigest,
    targetSnapshotDigest: outcome.observedDigest,
    resultDigest,
    authoritative: resolvable,
    authorityEvidenceDigest: input.authorityEvidenceDigest,
    externalWritesObserved: 0,
    startedAtUtc,
    completedAtUtc,
    exceptions,
    targetEffectObservation: observation,
    audit: { eventId: `reconciliation:${runId}`, occurredAtUtc: completedAtUtc },
  });
  if (!resolvable) {
    return { effect, resolution: null, runId, unresolvedCode, outcome };
  }
  const resolution = outcome.kind === 'observed'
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
  return { effect, resolution, runId, unresolvedCode: null, outcome };
}

const RECOVERY_ARTIFACT_EXCEPTION_CODE = 'CREATE_OFFER_UNPUBLISHED';

/**
 * Verify EVERY identity the recovery ceremony binds against the durable
 * store state of the ORIGINAL create job — job, attempt, intent, approval
 * evidence (L29), exact SKU target, exact Shopify variant source, and the
 * recorded unpublished-offer artifact evidence naming exactly the given
 * offer id. Any mismatch is a fixed-code denial before any store write or
 * provider call.
 */
function verifyRecoverySourceBindings(input: {
  store: MigrationStore;
  jobId: string;
  attemptId: string;
  intentKey: string;
  evidenceDigest: string;
  sku: string;
  offerId: string;
  variantGid: string;
}): { sourceIdentityKey: MigrationDigest; targetIdentityKey: MigrationDigest } {
  const { store } = input;
  const job = store.getJobStatus(input.jobId);
  if (!job || job.responsibility !== 'listingCreate') deny('RECOVER_STATE_MISMATCH');
  const boundJob = job as NonNullable<typeof job>;
  if (boundJob.state !== 'reconciliation_required') deny('RECOVER_STATE_MISMATCH');
  if (boundJob.intentKey !== input.intentKey) deny('RECOVER_INTENT_BINDING_MISMATCH');
  // L29: the caller-supplied evidence digest must exactly match the job's
  // fixed approval evidence before any reconciliation evidence can append.
  if (boundJob.approvalEvidenceDigest !== input.evidenceDigest) {
    deny('RECOVER_EVIDENCE_MISMATCH');
  }
  const attempt = store.getAttemptStatus(input.jobId, input.attemptId);
  if (!attempt) deny('RECOVER_ATTEMPT_MISMATCH');
  const boundAttempt = attempt as NonNullable<typeof attempt>;
  if (boundAttempt.intentKey !== input.intentKey) deny('RECOVER_INTENT_BINDING_MISMATCH');
  if (boundAttempt.resolution !== null) deny('RECOVER_ATTEMPT_ALREADY_RESOLVED');
  const intent = store.getIntent(input.intentKey);
  if (!intent) deny('RECOVER_INTENT_BINDING_MISMATCH');
  const boundIntent = intent as NonNullable<typeof intent>;
  if (boundIntent.action !== 'create_ebay_listing'
    || boundIntent.responsibility !== 'listingCreate') {
    deny('RECOVER_INTENT_BINDING_MISMATCH');
  }
  if (boundIntent.desired_state_digest !== input.evidenceDigest) {
    deny('RECOVER_EVIDENCE_MISMATCH');
  }
  const targetIdentityKey = deriveExternalIdentityKey(createTargetIdentity(input.sku));
  if (boundIntent.approval_target_identity_key !== targetIdentityKey
    || boundJob.targetIdentityKey !== targetIdentityKey) {
    deny('RECOVER_EXACT_TARGET_MISMATCH');
  }
  const sourceIdentityKey = deriveExternalIdentityKey(sourceVariantIdentity(input.variantGid));
  if (boundIntent.source_identity_key !== sourceIdentityKey) {
    deny('RECOVER_EXACT_TARGET_MISMATCH');
  }
  // The store must have authoritatively recorded the unpublished-offer
  // artifact for exactly this offer id (the offer id lives only inside the
  // recorded result digest, so it is re-derived and compared exactly).
  requireRecordedUnpublishedOffer({
    sourceApprovalEvidenceDigest: input.evidenceDigest as Digest,
    offerId: input.offerId,
    evidenceRuns: store.listArtifactEvidence({
      intentKey: input.intentKey,
      exceptionCode: RECOVERY_ARTIFACT_EXCEPTION_CODE,
    }),
  });
  return { sourceIdentityKey, targetIdentityKey };
}

function recoveryUnresolvedCode(kind: LifecycleOutcome['kind']): string {
  if (kind === 'artifact') return 'RECOVER_RESIDUE_STILL_PRESENT';
  if (kind === 'observed') return 'RECOVER_UNEXPECTED_ACTIVE_LISTING';
  return 'RECOVER_STATE_UNVERIFIED';
}

/**
 * eBay's collection enumeration can retain an Inventory item after the exact
 * item resource already returns 404. A zero-write recovery reconciliation may
 * treat only that narrow contradiction as removed: the fresh, verified
 * workspace sees no listing and no offer, exactly one collection-only item,
 * while the caller's direct item and offer reads have both proved absence.
 */
function isCollectionOnlyInventoryGhost(
  workspace: ListingWorkspaceDto,
  sku: string,
): boolean {
  const row = workspace.catalog;
  return workspace.schemaVersion === 1
    && workspace.evidence.freshness === 'live'
    && workspace.evidence.externalWritesPerformed === 0
    && row.audit.verified === true
    && row.shopify?.sku === sku
    && row.ebay.sku === sku
    && row.ebay.listingId === null
    && row.ebay.offerId === null
    && row.ebay.activeMatchCount === 0
    && row.ebay.offerCount === 0
    && row.ebay.inventoryItemCount === 1
    && row.ebay.unpublishedArtifactCount === 1;
}

/**
 * Record one authoritative zero-write reconciliation run over the shared
 * fresh capture for ONE intent (the recovery intent or the original create
 * intent) and, when the capture proves the residue removed, resolve that
 * intent's job/attempt terminally and truthfully as
 * `resolved_residue_removed`. A non-absent capture appends a critical
 * exception and leaves the job unresolved.
 */
function recordResidueRemovalReconciliation(input: {
  store: MigrationStore;
  intentKey: MigrationDigest;
  intentRole: 'recovery' | 'source_create' | 'prior_recovery';
  targetIdentityKey: MigrationDigest;
  jobId: string;
  attemptId: string;
  recoveryDigest: Digest;
  outcome: LifecycleOutcome;
  /**
   * True only when direct provider reads proved the offer AND inventory item
   * gone. A fresh capture's absence alone must not terminalize (the slice's
   * propagation-delay rule): removal resolves only with both proofs.
   */
  providerRemovalVerified: boolean;
  /**
   * True only for recover-reconcile when exact provider resources are absent
   * but eBay's fresh collection enumeration still carries one item ghost.
   * A create/recovery dispatch never sets this: closeout remains a separate
   * zero-write observation.
   */
  collectionOnlyInventoryGhost?: boolean;
  startedAtUtc: string;
  clock: () => string;
  uuid: () => string;
}): { runId: string; resolved: boolean; unresolvedCode: string | null } {
  const completedAtUtc = input.clock();
  const runId = `listing-create-recovery-run:${input.uuid()}`;
  const resultDigest = sha256Digest({
    schemaVersion: 1,
    responsibility: 'listingCreate',
    recoveryDigest: input.recoveryDigest,
    intentRole: input.intentRole,
    kind: input.outcome.kind,
    observedListingId: input.outcome.observedListingId,
    observedOfferId: input.outcome.observedOfferId,
    observedDigest: input.outcome.observedDigest,
  });
  const removed = input.providerRemovalVerified
    && (input.outcome.kind === 'absent' || input.collectionOnlyInventoryGhost === true);
  const unresolvedCode = removed
    ? null
    : input.outcome.kind === 'absent'
      ? 'RECOVER_REMOVAL_UNVERIFIED'
      : recoveryUnresolvedCode(input.outcome.kind);
  input.store.recordReconciliationRun({
    runId,
    responsibility: 'listingCreate',
    targetIdentityKey: input.targetIdentityKey,
    mode: 'production_canary',
    status: 'passed',
    sourceSnapshotDigest: input.recoveryDigest,
    targetSnapshotDigest: input.outcome.observedDigest,
    resultDigest,
    authoritative: removed,
    authorityEvidenceDigest: input.recoveryDigest,
    externalWritesObserved: 0,
    startedAtUtc: input.startedAtUtc,
    completedAtUtc,
    exceptions: unresolvedCode === null ? [] : [{
      exceptionId: `listing-create-recovery-exception:${input.uuid()}`,
      code: unresolvedCode,
      severity: 'critical' as const,
      subjectIdentityKey: input.targetIdentityKey,
      detailsDigest: resultDigest,
    }],
    targetEffectObservation: removed ? {
      observationId: `listing-create-recovery-observation:${input.uuid()}`,
      intentKey: input.intentKey,
      responsibility: 'listingCreate',
      effect: 'effect_residue_removed' as const,
      observedDigest: input.outcome.observedDigest,
    } : null,
    audit: { eventId: `reconciliation:${runId}`, occurredAtUtc: completedAtUtc },
  });
  if (!removed) return { runId, resolved: false, unresolvedCode };
  const reconciledAtUtc = input.clock();
  input.store.resolveUnknownAttempt({
    jobId: input.jobId,
    attemptId: input.attemptId,
    resolution: 'resolved_residue_removed',
    reconciliationRunId: runId,
    reconciliationResultDigest: resultDigest,
    reconciledAtUtc,
    audit: { eventId: `resolution:${runId}`, occurredAtUtc: reconciledAtUtc },
  });
  return { runId, resolved: true, unresolvedCode: null };
}

type CeremonyRecords = {
  intentKey: MigrationDigest;
  sourceIdentityKey: MigrationDigest;
  targetIdentityKey: MigrationDigest;
  jobId: string;
  attemptId: string;
  markDispatching: () => void;
};

/**
 * The shared migration-store ceremony up to (but not across) the dispatch
 * boundary: ownership gate, identity registration, idempotent intent,
 * single-use 10-minute exact-target approval, and job reservation. The
 * returned `markDispatching` closure crosses the outcome-unknown boundary and
 * must be called immediately before the first provider write.
 */
function reserveLifecycleJob(input: {
  store: MigrationStore;
  responsibility: LifecycleResponsibility;
  action: 'create_ebay_listing' | 'end_or_relist_ebay_listing' | 'recover_create_ebay_listing' | 'recover_orphaned_artifact_ebay_listing';
  sourceIdentity: ExternalIdentityInput;
  targetIdentity: ExternalIdentityInput;
  manifestDigest: Digest;
  replayDeniedCode: string;
  ownershipMissingCode: string;
  jobPrefix: string;
  clock: () => string;
  uuid: () => string;
}): CeremonyRecords {
  const { store } = input;
  const ownership = store.getCurrentOwnership(input.responsibility);
  if (!ownership || ownership.owner !== 'product_pipeline' || !ownership.singleWriterVerified) {
    deny(input.ownershipMissingCode);
  }
  const ownershipVersion = (ownership as NonNullable<typeof ownership>).version;
  const sourceIdentityKey = ensureIdentity(store, input.sourceIdentity, input.clock());
  const targetIdentityKey = ensureIdentity(store, input.targetIdentity, input.clock());
  const intentKey = deriveIdempotencyKey({
    scopeKey: deriveScopeKey(MIGRATION_SCOPE),
    action: input.action,
    sourceIdentityKey,
    targetIdentityKey,
    desiredStateDigest: input.manifestDigest,
  });
  if (store.getIntent(intentKey) !== null) deny(input.replayDeniedCode);
  const createdAtUtc = input.clock();
  store.createIdempotencyIntent({
    action: input.action,
    sourceIdentityKey,
    targetIdentityKey,
    desiredStateDigest: input.manifestDigest,
    createdAtUtc,
    audit: { eventId: `intent:${intentKey.slice(7, 27)}`, occurredAtUtc: createdAtUtc },
  });
  const approvalToken = `${input.jobPrefix}-approval:${input.uuid()}`;
  const issuedAtUtc = input.clock();
  const expiresAtUtc = new Date(Date.parse(issuedAtUtc) + APPROVAL_TTL_MS).toISOString();
  store.issueActionApproval({
    approvalToken,
    intentKey,
    responsibility: input.responsibility,
    targetIdentityKey,
    ownershipVersion,
    issuedAtUtc,
    expiresAtUtc,
    evidenceDigest: input.manifestDigest,
    audit: { eventId: `approval:${input.uuid()}`, occurredAtUtc: issuedAtUtc },
  });
  const jobId = `${input.jobPrefix}-job:${input.uuid()}`;
  const attemptId = `${input.jobPrefix}-attempt:${input.uuid()}`;
  const reservedAtUtc = input.clock();
  store.reserveExecutionJob({
    jobId,
    approvalToken,
    intentKey,
    responsibility: input.responsibility,
    targetIdentityKey,
    ownershipVersion,
    approvalEvidenceDigest: input.manifestDigest,
    reservedAtUtc,
    evidenceDigest: input.manifestDigest,
    audit: { eventId: `job:${jobId}:reserved`, occurredAtUtc: reservedAtUtc },
  });
  const markDispatching = (): void => {
    const dispatchAtUtc = input.clock();
    store.markDispatchingOutcomeUnknown({
      jobId,
      attemptId,
      approvalToken,
      approvalEvidenceDigest: input.manifestDigest,
      occurredAtUtc: dispatchAtUtc,
      evidenceDigest: input.manifestDigest,
      audit: { eventId: `job:${jobId}:dispatching`, occurredAtUtc: dispatchAtUtc },
    });
  };
  return { intentKey, sourceIdentityKey, targetIdentityKey, jobId, attemptId, markDispatching };
}

export function buildListingLifecycleAdminProgram(
  dependencies: ListingLifecycleAdminDependencies = {},
): Command {
  const io = dependencies.io ?? defaultIo;
  const readWorkspace = dependencies.readWorkspace ?? readListingWorkspace;
  // Neither the editor's persisted census nor its ten-minute GetItem cache
  // can verify a write which happened after those snapshots were taken.
  const readCreatedWorkspace = dependencies.readCreatedWorkspace ?? dependencies.readWorkspace
    ?? createListingWorkspaceReader({
      getSnapshot: captureLiveListingCatalog,
      getEbayAccessToken: getRuntimeEbayReadToken,
      readEbayDetail: createEnrichedListingDetailReader(),
    });
  const draftDatabasePath = dependencies.draftDatabasePath
    ?? (() => process.env.LISTING_CONTROL_DATABASE_PATH);
  const openDraftStoreReadOnly = dependencies.openDraftStoreReadOnly
    ?? openListingControlStoreReadOnly;
  const openMigration = dependencies.openMigration ?? openMigrationStore;
  const createCreateAdapter = dependencies.createCreateAdapter ?? (() =>
    createListingCreateDispatchAdapter({
      getAccessToken: createProductionDispatchTokenProvider(),
    }));
  const createTradingEndAdapter = dependencies.createTradingEndAdapter ?? (() =>
    createTradingEndDispatchAdapter({
      getAccessToken: createProductionDispatchTokenProvider(),
    }));
  const createWithdrawAdapter = dependencies.createWithdrawAdapter ?? (() =>
    createInventoryWithdrawDispatchAdapter({
      getAccessToken: createProductionDispatchTokenProvider(),
    }));
  const createRecoverAdapter = dependencies.createRecoverAdapter ?? (() =>
    createListingRecoverDispatchAdapter({
      getAccessToken: createProductionDispatchTokenProvider(),
    }));
  const now = dependencies.now ?? (() => new Date());
  const uuid = dependencies.uuid ?? randomUUID;
  const targetDependencies: ResolvedDependencies = {
    readWorkspace, draftDatabasePath, openDraftStoreReadOnly,
  };

  const program = new Command();
  program
    .name('listing-lifecycle-admin')
    .description(
      'Isolated one-action listing CREATE and listing END dispatch for exactly one target',
    )
    .showHelpAfterError();

  const withCreateTargetOptions = (command: Command): Command => command
    .requiredOption('--catalog-id <id>', 'Exact listings catalog row id')
    .requiredOption('--sku <sku>', 'Exact raw SKU of the one not-listed target')
    .requiredOption('--revision-digest <sha256>', 'Exact approved draft revision digest')
    .option(
      '--description-template <version>',
      `Create only: opt in to the exact ${LISTING_DESCRIPTION_TEMPLATE_VERSION} description template`,
    );

  const withEndTargetOptions = (command: Command): Command => command
    .requiredOption('--catalog-id <id>', 'Exact listings catalog row id')
    .requiredOption('--sku <sku>', 'Exact raw SKU of the one active target')
    .requiredOption('--listing-id <id>', 'Exact eBay listing id of the one target')
    .requiredOption(
      '--offer-id <id>',
      'Exact eBay offer id of the one target, or the literal "none" for a Trading-model target',
    )
    .requiredOption('--reason <reason>', 'Ending reason; only "not-available" is supported');

  program
    .command('establish-ownership')
    .description(
      'Record the paused-genesis and product_pipeline ownership chain once for one '
      + 'lifecycle responsibility (listingCreate or listingEndRelist)',
    )
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .requiredOption('--confirm-scope <sha256>', 'Exact migration scope key confirming the store')
    .requiredOption('--evidence-digest <sha256>', 'Digest of the reviewed single-writer evidence')
    .requiredOption(
      '--responsibility <responsibility>',
      'Exactly listingCreate or listingEndRelist',
    )
    .action((options: {
      migrationStore: string;
      confirmScope: string;
      evidenceDigest: string;
      responsibility: string;
    }) => {
      try {
        if (!LIFECYCLE_RESPONSIBILITIES.includes(options.responsibility as LifecycleResponsibility)) {
          deny('LIFECYCLE_RESPONSIBILITY_INVALID');
        }
        const responsibility = options.responsibility as LifecycleResponsibility;
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('LIFECYCLE_SCOPE_CONFIRMATION_MISMATCH');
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
            const genesisAt = clock();
            store.recordOwnershipVersion({
              responsibility,
              version: 1,
              owner: 'paused',
              singleWriterVerified: true,
              evidenceDigest: options.evidenceDigest,
              effectiveAtUtc: genesisAt,
              recordedAtUtc: genesisAt,
              audit: {
                eventId: `ownership:${responsibility}:v1:${uuid()}`,
                occurredAtUtc: genesisAt,
              },
            });
            current = store.getCurrentOwnership(responsibility);
          }
          if (!current || current.owner !== 'paused') {
            throw new ListingLifecycleAdminError('LIFECYCLE_OWNERSHIP_CHAIN_INVALID');
          }
          const transferAt = clock();
          store.recordOwnershipVersion({
            responsibility,
            version: current.version + 1,
            owner: 'product_pipeline',
            singleWriterVerified: true,
            evidenceDigest: options.evidenceDigest,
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
          command: 'establish-ownership', status: 'denied', ...safeError(error),
        }));
        io.setExitCode(1);
      }
    });

  withCreateTargetOptions(program
    .command('preflight-create')
    .description(
      'Derive and print the exact CREATE manifest without any store or provider write',
    ))
    .action(async (options: CreateTargetOptions) => {
      try {
        const target = await deriveCreateTarget(targetDependencies, options);
        io.stdout(JSON.stringify({
          command: 'preflight-create',
          status: 'preview',
          ...createManifestSummary(target),
        }));
        io.setExitCode(2);
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'preflight-create', status: 'denied', ...safeError(error),
        }));
        io.setExitCode(1);
      }
    });

  withCreateTargetOptions(program
    .command('dispatch-create')
    .description(
      'One-action exact-target CREATE dispatch of one approved draft revision to eBay '
      + '(inventory item PUT, offer POST, publish POST), with durable idempotent job state '
      + 'and immediate post-action reconciliation',
    ))
    .requiredOption('--manifest-digest <sha256>', 'Exact manifest digest printed by preflight-create')
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .action(async (options: CreateTargetOptions & {
      manifestDigest: string;
      migrationStore: string;
    }) => {
      try {
        const target = await deriveCreateTarget(targetDependencies, options);
        if (target.derived.manifestDigest !== options.manifestDigest) {
          deny('CREATE_MANIFEST_DIGEST_MISMATCH');
        }
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const sourceIdentity = sourceVariantIdentity(target.basis.identity.shopifyVariantGid);
          const targetIdentity = createTargetIdentity(target.basis.identity.rawSku);
          // A new offer setting must never authorize a second create for a spent draft.
          for (const derive of historicalCreateDerivations(target.revision)) {
            const legacy = createManifestWithTemplate(
              derive(target.revision), target.revision, options.descriptionTemplate,
            );
            const oldIntentKey = deriveIdempotencyKey({
              scopeKey: deriveScopeKey(MIGRATION_SCOPE),
              action: 'create_ebay_listing',
              sourceIdentityKey: deriveExternalIdentityKey(sourceIdentity),
              targetIdentityKey: deriveExternalIdentityKey(targetIdentity),
              desiredStateDigest: legacy.manifestDigest,
            });
            if (store.getIntent(oldIntentKey) !== null) deny('CREATE_INTENT_ALREADY_RECORDED');
          }
          const ceremony = reserveLifecycleJob({
            store,
            responsibility: 'listingCreate',
            action: 'create_ebay_listing',
            sourceIdentity,
            targetIdentity,
            manifestDigest: target.derived.manifestDigest,
            replayDeniedCode: 'CREATE_INTENT_ALREADY_RECORDED',
            ownershipMissingCode: 'CREATE_OWNERSHIP_NOT_ESTABLISHED',
            jobPrefix: 'listing-create',
            clock,
            uuid,
          });

          // Derive both provider payloads from the manifest alone before the
          // dispatch boundary; a payload failure stops the job while it is
          // still reserved.
          const payloads = buildListingCreatePayloads(target.derived.manifest);
          const adapter = createCreateAdapter();
          const sku = target.basis.identity.rawSku;

          ceremony.markDispatching();
          let dispatchFailed = false;
          let dispatchFailureStage:
            | 'put_inventory_item'
            | 'create_offer'
            | 'publish_offer'
            | null = null;
          let dispatchFailureCode: ListingCreateDispatchError['code'] | null = null;
          let dispatchFailureOutcomeClass: ListingCreateDispatchOutcomeClass | null = null;
          let dispatchFailureHttpDiagnostic: ListingCreateDispatchHttpDiagnostic | null = null;
          let offerId: string | null = null;
          let listingId: string | null = null;
          let externalCommerceWritesAttempted = 0;
          try {
            dispatchFailureStage = 'put_inventory_item';
            externalCommerceWritesAttempted = 1;
            await adapter.putInventoryItem(sku, payloads.inventoryItemPayload);
            dispatchFailureStage = 'create_offer';
            externalCommerceWritesAttempted = 2;
            offerId = await adapter.createOffer(payloads.offerPayload);
            dispatchFailureStage = 'publish_offer';
            externalCommerceWritesAttempted = 3;
            listingId = await adapter.publishOffer(offerId);
            dispatchFailureStage = null;
          } catch (error) {
            dispatchFailed = true;
            dispatchFailureCode = error instanceof ListingCreateDispatchError
              ? error.code
              : 'CREATE_DISPATCH_WRITE_FAILED';
            dispatchFailureOutcomeClass = error instanceof ListingCreateDispatchError
              ? error.outcomeClass
              : 'outcome_unknown';
            dispatchFailureHttpDiagnostic = error instanceof ListingCreateDispatchError
              ? error.httpDiagnostic
              : null;
          }

          const reportedDigest = createReadbackEvidence(target.derived.manifestDigest, listingId, offerId);
          const requiredAtUtc = clock();
          store.requirePostDispatchReconciliation({
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            occurredAtUtc: requiredAtUtc,
            evidenceDigest: reportedDigest,
            audit: {
              eventId: `job:${ceremony.jobId}:reconciliation-required`,
              occurredAtUtc: requiredAtUtc,
            },
          });

          const reconciliation = await runLifecycleReconciliation({
            store,
            responsibility: 'listingCreate',
            intentKey: ceremony.intentKey,
            targetIdentityKey: ceremony.targetIdentityKey,
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            readWorkspace: readCreatedWorkspace,
            catalogId: options.catalogId,
            clock,
            uuid,
            manifestDigest: target.derived.manifestDigest,
            authorityEvidenceDigest: target.derived.manifest.baseEbayObservationDigest,
            classify: (workspace) => {
              const outcome = classifyCreateOutcome({
                workspace,
                sku,
                approval: { derived: target.derived, reportedDigest },
              });
              // L40 root cause. `classifyCreateOutcome` reads
              // `observedOfferId` from the live capture, and
              // `live-listing-catalog.ts` populates that field only when an
              // active PUBLISHED listing exists — so a
              // created-offer-but-publish-failed artifact always classified
              // with `null`, and the recorded reconciliation digest bound
              // `null` rather than the offer that actually exists. That left
              // the offer id nowhere in the store and made the recovery
              // ceremony's evidence check unsatisfiable.
              //
              // The Offer POST response is the authoritative source for the
              // id, and it is in scope here, so bind it into the recorded
              // evidence. Only the artifact outcome is adjusted, and only to
              // fill a null: a capture that did surface an id is left exactly
              // as observed, so this can never overwrite real evidence.
              return outcome.kind === 'artifact'
                && outcome.observedOfferId === null
                && offerId !== null
                ? Object.freeze({ ...outcome, observedOfferId: offerId })
                : outcome;
            },
            // Absence may auto-confirm only for a definite first-PUT rejection.
            // A lost/ambiguous response may hide a committed Inventory item,
            // and any later-stage failure necessarily follows an earlier write.
            resolveAbsent: dispatchFailed
              && dispatchFailureStage === 'put_inventory_item'
              && dispatchFailureOutcomeClass === 'definite_no_effect',
          });
          io.stdout(JSON.stringify({
            command: 'dispatch-create',
            status: reconciliation.resolution === 'resolved_existing'
              ? 'dispatched-and-reconciled'
              : reconciliation.resolution === 'confirmed_missing'
                ? 'dispatch-failed-confirmed-missing'
                : 'dispatched-unresolved',
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            intentKey: ceremony.intentKey,
            manifestDigest: target.derived.manifestDigest,
            ...(target.descriptionTemplate === null
              ? {}
              : { descriptionTemplate: target.descriptionTemplate }),
            offerId,
            listingId,
            providerDispatchReported: !dispatchFailed,
            ...(dispatchFailed
              ? {
                  dispatchFailureStage,
                  dispatchFailureCode,
                  dispatchFailureOutcomeClass,
                  ...(dispatchFailureHttpDiagnostic === null
                    ? {}
                    : {
                        dispatchFailureHttpStatusFamily:
                          dispatchFailureHttpDiagnostic.statusFamily,
                        dispatchFailureHttpStatusCode:
                          dispatchFailureHttpDiagnostic.statusCode,
                        ...(dispatchFailureHttpDiagnostic.ebayErrorIds === null
                          ? {}
                          : {
                              dispatchFailureEbayErrorIds:
                                dispatchFailureHttpDiagnostic.ebayErrorIds,
                            }),
                        ...(dispatchFailureHttpDiagnostic.ebayErrorMessages == null
                          ? {}
                          : {
                              dispatchFailureEbayErrorMessages:
                                dispatchFailureHttpDiagnostic.ebayErrorMessages,
                            }),
                      }),
                }
              : {}),
            effect: reconciliation.effect,
            specificsStatus: reconciliation.outcome.specificsStatus ?? 'unverified',
            ...(reconciliation.outcome.specificsDifferences?.length
              ? { specificsDifferences: reconciliation.outcome.specificsDifferences } : {}),
            resolution: reconciliation.resolution,
            unresolvedCode: reconciliation.unresolvedCode,
            reconciliationRunId: reconciliation.runId,
            externalCommerceWritesAttempted,
          }));
          if (reconciliation.resolution !== 'resolved_existing') io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'dispatch-create', status: 'denied', ...safeError(error),
        }));
        io.setExitCode(1);
      }
    });

  withEndTargetOptions(program
    .command('preflight-end')
    .description(
      'Derive and print the exact END manifest without any store or provider write',
    ))
    .action(async (options: EndTargetOptions) => {
      try {
        const target = await deriveEndTarget(targetDependencies, options);
        io.stdout(JSON.stringify({
          command: 'preflight-end',
          status: 'preview',
          ...endManifestSummary(target),
        }));
        io.setExitCode(2);
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'preflight-end', status: 'denied', ...safeError(error),
        }));
        io.setExitCode(1);
      }
    });

  withEndTargetOptions(program
    .command('dispatch-end')
    .description(
      'One-action exact-target END dispatch for one active listing (Trading '
      + 'EndFixedPriceItem or Inventory offer withdraw), with durable idempotent job state '
      + 'and immediate post-action reconciliation',
    ))
    .requiredOption('--manifest-digest <sha256>', 'Exact manifest digest printed by preflight-end')
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .action(async (options: EndTargetOptions & {
      manifestDigest: string;
      migrationStore: string;
    }) => {
      try {
        const target = await deriveEndTarget(targetDependencies, options);
        if (target.derived.manifestDigest !== options.manifestDigest) {
          deny('END_MANIFEST_DIGEST_MISMATCH');
        }
        const listingId = target.basis.identity.ebayListingId as string;
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const ceremony = reserveLifecycleJob({
            store,
            responsibility: 'listingEndRelist',
            action: 'end_or_relist_ebay_listing',
            sourceIdentity: sourceVariantIdentity(target.basis.identity.shopifyVariantGid),
            targetIdentity: endTargetIdentity(listingId),
            manifestDigest: target.derived.manifestDigest,
            replayDeniedCode: 'END_INTENT_ALREADY_RECORDED',
            ownershipMissingCode: 'END_OWNERSHIP_NOT_ESTABLISHED',
            jobPrefix: 'listing-end',
            clock,
            uuid,
          });

          ceremony.markDispatching();
          let dispatchFailed = false;
          const externalCommerceWritesAttempted = 1;
          try {
            if (target.basis.identity.managementModel === 'trading_api') {
              await createTradingEndAdapter().endFixedPriceItem({ listingId });
            } else {
              await createWithdrawAdapter().withdrawOffer(
                target.basis.identity.ebayOfferId as string,
              );
            }
          } catch {
            dispatchFailed = true;
          }

          const requiredAtUtc = clock();
          store.requirePostDispatchReconciliation({
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            occurredAtUtc: requiredAtUtc,
            evidenceDigest: target.derived.manifestDigest,
            audit: {
              eventId: `job:${ceremony.jobId}:reconciliation-required`,
              occurredAtUtc: requiredAtUtc,
            },
          });

          const reconciliation = await runLifecycleReconciliation({
            store,
            responsibility: 'listingEndRelist',
            intentKey: ceremony.intentKey,
            targetIdentityKey: ceremony.targetIdentityKey,
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            readWorkspace,
            catalogId: options.catalogId,
            clock,
            uuid,
            manifestDigest: target.derived.manifestDigest,
            authorityEvidenceDigest: target.basis.ebayDigest,
            classify: (workspace) => classifyEndOutcome({
              workspace, sku: options.sku, listingId,
            }),
            resolveAbsent: dispatchFailed,
          });
          io.stdout(JSON.stringify({
            command: 'dispatch-end',
            status: reconciliation.resolution === 'resolved_existing'
              ? 'dispatched-and-reconciled'
              : 'dispatched-unresolved',
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            intentKey: ceremony.intentKey,
            manifestDigest: target.derived.manifestDigest,
            listingId,
            providerDispatchReported: !dispatchFailed,
            effect: reconciliation.effect,
            resolution: reconciliation.resolution,
            unresolvedCode: reconciliation.unresolvedCode,
            reconciliationRunId: reconciliation.runId,
            externalCommerceWritesAttempted,
          }));
          if (reconciliation.resolution !== 'resolved_existing') io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({
          command: 'dispatch-end', status: 'denied', ...safeError(error),
        }));
        io.setExitCode(1);
      }
    });

  program
    .command('reconcile')
    .description(
      'Re-run post-dispatch verification for an outstanding reconciliation_required '
      + 'create or end job',
    )
    .requiredOption('--action <action>', 'Exactly create or end')
    .requiredOption('--catalog-id <id>', 'Exact listings catalog row id')
    .requiredOption('--sku <sku>', 'Exact raw SKU of the one target')
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .requiredOption('--job-id <id>', 'Exact job id printed by dispatch')
    .requiredOption('--attempt-id <id>', 'Exact attempt id printed by dispatch')
    .option('--revision-digest <sha256>', 'Create only: exact approved draft revision digest')
    .option(
      '--description-template <version>',
      `Create only: opt in to the exact ${LISTING_DESCRIPTION_TEMPLATE_VERSION} description template`,
    )
    .option('--listing-id <id>', 'End only: exact eBay listing id of the one target')
    .option('--manifest-digest <sha256>', 'End only: exact manifest digest printed by preflight-end')
    .option(
      '--accept-absent',
      'Explicitly accept a still-absent effect as the terminal confirmed_missing outcome. '
      + 'Never applies while a created offer artifact exists.',
    )
    .action(async (options: {
      action: string;
      catalogId: string;
      sku: string;
      migrationStore: string;
      jobId: string;
      attemptId: string;
      revisionDigest?: string;
      descriptionTemplate?: string;
      listingId?: string;
      manifestDigest?: string;
      acceptAbsent?: boolean;
    }) => {
      const command = 'reconcile';
      try {
        if (options.action !== 'create' && options.action !== 'end') {
          deny('LIFECYCLE_ACTION_INVALID');
        }
        if (options.action === 'end' && options.descriptionTemplate !== undefined) {
          deny('LIFECYCLE_DESCRIPTION_TEMPLATE_NOT_ALLOWED');
        }
        if (options.action === 'create'
          && options.descriptionTemplate !== undefined
          && options.descriptionTemplate !== LISTING_DESCRIPTION_TEMPLATE_VERSION) {
          deny('CREATE_TEMPLATE_UNSUPPORTED');
        }
        const workspaceDto = await readWorkspace(options.catalogId);
        const shopify = workspaceDto.catalog.shopify;
        if (!shopify || shopify.sku !== options.sku) {
          deny(options.action === 'create'
            ? 'CREATE_EXACT_TARGET_MISMATCH'
            : 'END_EXACT_TARGET_MISMATCH');
        }
        const variantGid = (shopify as NonNullable<typeof shopify>).variantId;
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const scopeKey = deriveScopeKey(MIGRATION_SCOPE);
          const sourceIdentityKey = deriveExternalIdentityKey(sourceVariantIdentity(variantGid));
          let responsibility: LifecycleResponsibility;
          let intentKey: MigrationDigest;
          let targetIdentityKey: MigrationDigest;
          let manifestDigest: Digest;
          let authorityEvidenceDigest: Digest;
          let classify: (workspace: ListingWorkspaceDto) => LifecycleOutcome;
          let descriptionTemplate: DerivedCreateTarget['descriptionTemplate'] = null;
          if (options.action === 'create') {
            if (typeof options.revisionDigest !== 'string') {
              deny('CREATE_DRAFT_REVISION_MISMATCH');
            }
            const revision = loadLatestRevision(
              targetDependencies, variantGid, options.revisionDigest as string,
            );
            const job = store.getJobStatus(options.jobId);
            if (job?.responsibility !== 'listingCreate') return deny('CREATE_INTENT_NOT_FOUND');
            let derived: DerivedListingCreateManifest | null = null;
            for (const derive of [deriveListingCreateManifest, ...historicalCreateDerivations(revision)]) {
              let candidate: DerivedListingCreateManifest;
              try {
                candidate = createManifestWithTemplate(derive(revision), revision, options.descriptionTemplate);
              } catch (error) {
                if (error instanceof ListingLifecycleManifestError) continue;
                throw error;
              }
              if (candidate.manifestDigest === job.approvalEvidenceDigest) {
                derived = candidate;
                break;
              }
            }
            if (derived === null) return deny('CREATE_INTENT_NOT_FOUND');
            if (options.descriptionTemplate !== undefined) {
              descriptionTemplate = {
                templateVersion: LISTING_DESCRIPTION_TEMPLATE_VERSION,
                applied: true,
              };
            }
            responsibility = 'listingCreate';
            manifestDigest = derived.manifestDigest;
            authorityEvidenceDigest = derived.manifest.baseEbayObservationDigest;
            targetIdentityKey = deriveExternalIdentityKey(createTargetIdentity(options.sku));
            intentKey = deriveIdempotencyKey({
              scopeKey,
              action: 'create_ebay_listing',
              sourceIdentityKey,
              targetIdentityKey,
              desiredStateDigest: manifestDigest,
            });
            const intent = store.getIntent(intentKey);
            if (intentKey !== job.intentKey || !intent) return deny('CREATE_INTENT_NOT_FOUND');
            // The process may have stopped between the first provider call and
            // recording reconciliation_required. Only an explicit, aged-out
            // create check may finish that transition. The fresh read below
            // still decides the outcome, and no provider write is repeated.
            if (job.state === 'dispatching' && options.acceptAbsent === true) {
              if (job.targetIdentityKey !== targetIdentityKey
                || intent.target_identity_key !== targetIdentityKey
                || intent.approval_target_identity_key !== targetIdentityKey
                || intent.source_identity_key !== sourceIdentityKey
                || intent.desired_state_digest !== manifestDigest
                || intent.action !== 'create_ebay_listing' || intent.responsibility !== 'listingCreate') {
                return deny('CREATE_EXACT_TARGET_MISMATCH');
              }
              const attempt = store.getAttemptStatus(options.jobId, options.attemptId);
              if (!attempt || attempt.intentKey !== intentKey || attempt.outcome !== 'outcome_unknown'
                || attempt.resolution !== null) return deny('CREATE_ATTEMPT_MISMATCH');
              const occurredAtUtc = interruptedCreateTime(attempt.recordedAtUtc, clock);
              store.requirePostDispatchReconciliation({
                jobId: options.jobId, attemptId: options.attemptId, occurredAtUtc,
                evidenceDigest: manifestDigest,
                audit: { eventId: `job:${options.jobId}:reconciliation-required`, occurredAtUtc },
              });
            }
            // Interrupted creates have no receipt. A resolved source may
            // separately be checked for a superseded orphan (L66). Pending
            // attempts with a receipt must prove the same provider IDs.
            const reportedDigest = job.state === 'reconciliation_required'
              ? store.getCreateReadbackEvidence(job.jobId) : manifestDigest;
            if (!reportedDigest) return deny('CREATE_ATTEMPT_MISMATCH');
            const approval = { derived, reportedDigest };
            classify = (workspace) => classifyCreateOutcome({ workspace, sku: options.sku, approval });
          } else {
            if (typeof options.listingId !== 'string'
              || typeof options.manifestDigest !== 'string'
              || !/^sha256:[a-f0-9]{64}$/.test(options.manifestDigest)) {
              deny('END_EXACT_TARGET_MISMATCH');
            }
            const listingId = options.listingId as string;
            responsibility = 'listingEndRelist';
            manifestDigest = options.manifestDigest as Digest;
            authorityEvidenceDigest = manifestDigest;
            targetIdentityKey = deriveExternalIdentityKey(endTargetIdentity(listingId));
            intentKey = deriveIdempotencyKey({
              scopeKey,
              action: 'end_or_relist_ebay_listing',
              sourceIdentityKey,
              targetIdentityKey,
              desiredStateDigest: manifestDigest,
            });
            if (store.getIntent(intentKey) === null) deny('END_INTENT_NOT_FOUND');
            classify = (workspace) => classifyEndOutcome({
              workspace, sku: options.sku, listingId,
            });
          }
          const reconciliation = await runLifecycleReconciliation({
            store,
            responsibility,
            intentKey,
            targetIdentityKey,
            jobId: options.jobId,
            attemptId: options.attemptId,
            readWorkspace: options.action === 'create' ? readCreatedWorkspace : readWorkspace,
            catalogId: options.catalogId,
            clock,
            uuid,
            manifestDigest,
            authorityEvidenceDigest,
            classify,
            resolveAbsent: options.acceptAbsent === true,
          });
          io.stdout(JSON.stringify({
            command,
            status: reconciliation.resolution === null ? 'unresolved' : 'reconciled',
            action: options.action,
            jobId: options.jobId,
            attemptId: options.attemptId,
            effect: reconciliation.effect,
            ...(options.action === 'create' ? { specificsStatus: reconciliation.outcome.specificsStatus ?? 'unverified' } : {}),
            ...(options.action === 'create' && reconciliation.outcome.specificsDifferences?.length
              ? { specificsDifferences: reconciliation.outcome.specificsDifferences } : {}),
            resolution: reconciliation.resolution,
            unresolvedCode: reconciliation.unresolvedCode,
            offerId: reconciliation.outcome.observedOfferId,
            listingId: reconciliation.outcome.observedListingId,
            ...(descriptionTemplate === null ? {} : { descriptionTemplate }),
            reconciliationRunId: reconciliation.runId,
            externalWritesPerformed: 0,
          }));
          if (reconciliation.resolution === null) io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({ command, status: 'denied', ...safeError(error) }));
        io.setExitCode(1);
      }
    });

  const withRecoverBindingOptions = (command: Command): Command => command
    .requiredOption('--migration-store <path>', 'Absolute migration-state database path')
    .requiredOption(
      '--confirm-scope <sha256>',
      'Exact migration scope key confirming the one store',
    )
    .requiredOption('--catalog-id <id>', 'Exact listings catalog row id of the one target')
    .requiredOption('--sku <sku>', 'Exact raw SKU the unresolved create job targeted')
    .requiredOption('--job-id <id>', 'Exact unresolved create job id')
    .requiredOption('--attempt-id <id>', 'Exact unresolved create attempt id')
    .requiredOption('--intent-key <sha256>', 'Exact create intent key bound to the job')
    .requiredOption(
      '--evidence-digest <sha256>',
      "Exact approval evidence digest of the job (the create's manifest digest)",
    )
    .requiredOption(
      '--offer-id <id>',
      'Exact unpublished eBay offer id recorded by reconciliation',
    )
    .option(
      '--prior-recovery-job-id <id>',
      'Chained retry only: the exact unresolved prior recovery job id (L29)',
    )
    .option(
      '--prior-recovery-attempt-id <id>',
      'Chained retry only: the exact unresolved prior recovery attempt id',
    );

  type RecoverBindingOptions = {
    migrationStore: string;
    confirmScope: string;
    catalogId: string;
    sku: string;
    jobId: string;
    attemptId: string;
    intentKey: string;
    evidenceDigest: string;
    offerId: string;
    priorRecoveryJobId?: string;
    priorRecoveryAttemptId?: string;
  };

  /**
   * L29 chained retry: a prior recovery ceremony whose provider phase failed
   * must exist, be unresolved, target the identical inventory SKU, and be a
   * genuine recovery intent before a new chained recovery digest may bind it.
   */
  const verifyPriorRecoveryBinding = (
    store: MigrationStore,
    priorJobId: string,
    priorAttemptId: string,
    targetIdentityKey: MigrationDigest,
  ): { intentKey: MigrationDigest } => {
    const priorJob = store.getJobStatus(priorJobId);
    if (!priorJob
      || priorJob.responsibility !== 'listingCreate'
      || priorJob.state !== 'reconciliation_required'
      || priorJob.targetIdentityKey !== targetIdentityKey) {
      deny('RECOVER_PRIOR_RECOVERY_MISMATCH');
    }
    const boundPriorJob = priorJob as NonNullable<typeof priorJob>;
    const priorIntent = store.getIntent(boundPriorJob.intentKey);
    if (!priorIntent
      || (priorIntent as NonNullable<typeof priorIntent>).action
        !== 'recover_create_ebay_listing') {
      deny('RECOVER_PRIOR_RECOVERY_MISMATCH');
    }
    const priorAttempt = store.getAttemptStatus(priorJobId, priorAttemptId);
    if (!priorAttempt
      || (priorAttempt as NonNullable<typeof priorAttempt>).resolution !== null) {
      deny('RECOVER_PRIOR_RECOVERY_MISMATCH');
    }
    return { intentKey: boundPriorJob.intentKey };
  };

  withRecoverBindingOptions(program
    .command('recover-create')
    .description(
      'One-action exact-target recovery cleanup for ONE unresolved create job whose dispatch '
      + 'left an unpublished offer: verify the exact recorded residue, delete the offer and '
      + 'inventory item, verify both gone, then truthfully resolve the original job as '
      + 'resolved_residue_removed. Never publishes, replays, or touches any other listing.',
    ))
    .action(async (options: RecoverBindingOptions) => {
      const command = 'recover-create';
      try {
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('RECOVER_SCOPE_CONFIRMATION_MISMATCH');
        }
        // Deterministic recovery manifest: shape-validates every identity and
        // binds the source job/attempt/intent/evidence/SKU/offer (L29).
        const recovery: DerivedListingCreateRecoveryManifest =
          deriveListingCreateRecoveryManifest({
            sourceJobId: options.jobId,
            sourceAttemptId: options.attemptId,
            sourceIntentKey: options.intentKey,
            sourceApprovalEvidenceDigest: options.evidenceDigest,
            sku: options.sku,
            offerId: options.offerId,
            priorRecoveryJobId: options.priorRecoveryJobId ?? null,
            priorRecoveryAttemptId: options.priorRecoveryAttemptId ?? null,
          });
        const workspaceDto = await readWorkspace(options.catalogId);
        const shopify = workspaceDto.catalog.shopify;
        if (!shopify || shopify.sku !== options.sku) deny('RECOVER_EXACT_TARGET_MISMATCH');
        const variantGid = (shopify as NonNullable<typeof shopify>).variantId;
        // The current fresh capture must still show the recorded residue: an
        // unpublished artifact bound to exactly this SKU.
        //
        // Older captures could establish the presence of residue while
        // leaving the offer ID unset. The current catalog may surface one
        // exact unpublished offer with no listing history. In either case
        // the offer ID's authority stays doubly
        // enforced below: `verifyRecoverySourceBindings` →
        // `requireRecordedUnpublishedOffer` re-derives the store's recorded
        // `CREATE_OFFER_UNPUBLISHED` result digest and denies unless it binds
        // exactly this offer id, and the bounded adapter's `getOffer` then
        // confirms the offer exists, carries the exact SKU, and is
        // UNPUBLISHED before any DELETE. A published offer classifies as
        // `observed` (that branch requires a non-null offer id), so it still
        // denies here, with `RECOVER_OFFER_PUBLISHED` as the backstop. When
        // the capture DOES surface an offer id, a contradiction with the
        // named offer remains a hard denial.
        const residueOutcome = classifyCreateOutcome({
          workspace: workspaceDto,
          sku: options.sku,
          approval: null,
        });
        if (residueOutcome.kind !== 'artifact'
          || (residueOutcome.observedOfferId !== null
            && residueOutcome.observedOfferId !== options.offerId)) {
          deny('RECOVER_RESIDUE_STATE_MISMATCH');
        }
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const bindings = verifyRecoverySourceBindings({
            store,
            jobId: options.jobId,
            attemptId: options.attemptId,
            intentKey: options.intentKey,
            evidenceDigest: options.evidenceDigest,
            sku: options.sku,
            offerId: options.offerId,
            variantGid,
          });
          let priorBinding: { intentKey: MigrationDigest } | null = null;
          if (options.priorRecoveryJobId !== undefined
            || options.priorRecoveryAttemptId !== undefined) {
            priorBinding = verifyPriorRecoveryBinding(
              store,
              options.priorRecoveryJobId ?? '',
              options.priorRecoveryAttemptId ?? '',
              bindings.targetIdentityKey,
            );
          }
          // Provider verification read BEFORE any store write: the offer must
          // exist, bind the exact SKU, and be UNPUBLISHED. A published offer
          // means a listing exists and this ceremony must refuse.
          //
          // `--offer-id none` (L71): a mid-create crash between the
          // inventory-item PUT and the offer POST leaves ITEM-ONLY residue.
          // Deleting the item is safe only when the provider positively
          // reports zero offers for the SKU; the recorded artifact evidence
          // still binds (a capture of item-only residue records a null
          // observed offer id, the binds(null) path).
          const adapter = createRecoverAdapter();
          const itemOnly = options.offerId === 'none';
          if (itemOnly) {
            if (await adapter.countOffersForSku(options.sku) !== 0) {
              deny('RECOVER_OFFER_PRESENT_FOR_ITEM_ONLY');
            }
          } else {
            const offerState = await adapter.getOffer(options.offerId);
            if (!offerState.found) deny('RECOVER_OFFER_NOT_FOUND');
            if (offerState.sku !== options.sku) deny('RECOVER_OFFER_SKU_MISMATCH');
            if (offerState.status === 'PUBLISHED') deny('RECOVER_OFFER_PUBLISHED');
            if (offerState.status !== 'UNPUBLISHED') deny('RECOVER_OFFER_STATE_MISMATCH');
            if (offerState.listingId !== null) deny('RECOVER_OFFER_HAS_LISTING_HISTORY');
          }

          const ceremony = reserveLifecycleJob({
            store,
            responsibility: 'listingCreate',
            action: 'recover_create_ebay_listing',
            sourceIdentity: sourceVariantIdentity(variantGid),
            targetIdentity: createTargetIdentity(options.sku),
            manifestDigest: recovery.manifestDigest,
            replayDeniedCode: 'RECOVER_INTENT_ALREADY_RECORDED',
            ownershipMissingCode: 'RECOVER_OWNERSHIP_NOT_ESTABLISHED',
            jobPrefix: 'listing-create-recovery',
            clock,
            uuid,
          });

          ceremony.markDispatching();
          let dispatchFailed = false;
          let dispatchFailureStage:
            | 'delete_offer'
            | 'verify_offer_absent'
            | 'delete_inventory_item'
            | 'verify_inventory_absent'
            | null = null;
          let dispatchFailureCode: string | null = null;
          let externalCommerceWritesAttempted = 0;
          try {
            if (!itemOnly) {
              dispatchFailureStage = 'delete_offer';
              externalCommerceWritesAttempted = 1;
              await adapter.deleteOffer(options.offerId);
              dispatchFailureStage = 'verify_offer_absent';
              const offerAfter = await adapter.getOffer(options.offerId);
              if (offerAfter.found) {
                throw new ListingLifecycleAdminError('RECOVER_OFFER_STILL_PRESENT');
              }
            }
            dispatchFailureStage = 'delete_inventory_item';
            externalCommerceWritesAttempted = itemOnly ? 1 : 2;
            await adapter.deleteInventoryItem(options.sku);
            dispatchFailureStage = 'verify_inventory_absent';
            const itemAfter = await adapter.getInventoryItem(options.sku);
            if (itemAfter.found) {
              throw new ListingLifecycleAdminError('RECOVER_INVENTORY_ITEM_STILL_PRESENT');
            }
            dispatchFailureStage = null;
          } catch (error) {
            dispatchFailed = true;
            dispatchFailureCode = safeError(error).code;
          }

          const requiredAtUtc = clock();
          store.requirePostDispatchReconciliation({
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            occurredAtUtc: requiredAtUtc,
            evidenceDigest: recovery.manifestDigest,
            audit: {
              eventId: `job:${ceremony.jobId}:reconciliation-required`,
              occurredAtUtc: requiredAtUtc,
            },
          });

          const startedAtUtc = clock();
          const freshDto = await readWorkspace(options.catalogId);
          const outcome = classifyCreateOutcome({
            workspace: freshDto,
            sku: options.sku,
            approval: null,
          });
          const recoveryResult = recordResidueRemovalReconciliation({
            store,
            intentKey: ceremony.intentKey,
            intentRole: 'recovery',
            targetIdentityKey: ceremony.targetIdentityKey,
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            recoveryDigest: recovery.manifestDigest,
            outcome,
            providerRemovalVerified: !dispatchFailed,
            startedAtUtc,
            clock,
            uuid,
          });
          let sourceResult: ReturnType<typeof recordResidueRemovalReconciliation> | null = null;
          if (recoveryResult.resolved) {
            sourceResult = recordResidueRemovalReconciliation({
              store,
              intentKey: options.intentKey as MigrationDigest,
              intentRole: 'source_create',
              targetIdentityKey: ceremony.targetIdentityKey,
              jobId: options.jobId,
              attemptId: options.attemptId,
              recoveryDigest: recovery.manifestDigest,
              outcome,
              providerRemovalVerified: !dispatchFailed,
              startedAtUtc,
              clock,
              uuid,
            });
            // A chained retry also truthfully closes the abandoned prior
            // recovery job: the residue its intent targeted is now verifiably
            // removed.
            if (priorBinding !== null) {
              recordResidueRemovalReconciliation({
                store,
                intentKey: priorBinding.intentKey,
                intentRole: 'prior_recovery',
                targetIdentityKey: ceremony.targetIdentityKey,
                jobId: options.priorRecoveryJobId as string,
                attemptId: options.priorRecoveryAttemptId as string,
                recoveryDigest: recovery.manifestDigest,
                outcome,
                providerRemovalVerified: !dispatchFailed,
                startedAtUtc,
                clock,
                uuid,
              });
            }
          }
          const fullyResolved = recoveryResult.resolved
            && sourceResult !== null && sourceResult.resolved;
          io.stdout(JSON.stringify({
            command,
            status: fullyResolved ? 'recovered-and-reconciled' : 'recovery-unresolved',
            recoveryJobId: ceremony.jobId,
            recoveryAttemptId: ceremony.attemptId,
            recoveryIntentKey: ceremony.intentKey,
            recoveryDigest: recovery.manifestDigest,
            sourceJobId: options.jobId,
            sourceAttemptId: options.attemptId,
            offerId: options.offerId,
            providerDispatchReported: !dispatchFailed,
            ...(dispatchFailed ? { dispatchFailureStage, dispatchFailureCode } : {}),
            effect: recoveryResult.resolved ? 'residue_removed' : outcome.kind,
            recoveryResolution: recoveryResult.resolved ? 'resolved_residue_removed' : null,
            sourceResolution: sourceResult?.resolved === true ? 'resolved_residue_removed' : null,
            unresolvedCode: recoveryResult.unresolvedCode,
            recoveryReconciliationRunId: recoveryResult.runId,
            ...(sourceResult === null
              ? {}
              : { sourceReconciliationRunId: sourceResult.runId }),
            externalCommerceWritesAttempted,
          }));
          if (!fullyResolved) io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({ command, status: 'denied', ...safeError(error) }));
        io.setExitCode(1);
      }
    });

  withRecoverBindingOptions(program
    .command('recover-reconcile')
    .description(
      'Zero-provider-write re-verification for an outstanding recover-create ceremony: '
      + 'when a fresh capture proves the residue removed, truthfully resolve the recovery '
      + 'and original create jobs as resolved_residue_removed.',
    ))
    .requiredOption('--recovery-job-id <id>', 'Exact recovery job id printed by recover-create')
    .requiredOption(
      '--recovery-attempt-id <id>',
      'Exact recovery attempt id printed by recover-create',
    )
    .action(async (options: RecoverBindingOptions & {
      recoveryJobId: string;
      recoveryAttemptId: string;
    }) => {
      const command = 'recover-reconcile';
      try {
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('RECOVER_SCOPE_CONFIRMATION_MISMATCH');
        }
        const recovery = deriveListingCreateRecoveryManifest({
          sourceJobId: options.jobId,
          sourceAttemptId: options.attemptId,
          sourceIntentKey: options.intentKey,
          sourceApprovalEvidenceDigest: options.evidenceDigest,
          sku: options.sku,
          offerId: options.offerId,
          priorRecoveryJobId: options.priorRecoveryJobId ?? null,
          priorRecoveryAttemptId: options.priorRecoveryAttemptId ?? null,
        });
        const workspaceDto = await readWorkspace(options.catalogId);
        const shopify = workspaceDto.catalog.shopify;
        if (!shopify || shopify.sku !== options.sku) deny('RECOVER_EXACT_TARGET_MISMATCH');
        const variantGid = (shopify as NonNullable<typeof shopify>).variantId;
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const bindings = verifyRecoverySourceBindings({
            store,
            jobId: options.jobId,
            attemptId: options.attemptId,
            intentKey: options.intentKey,
            evidenceDigest: options.evidenceDigest,
            sku: options.sku,
            offerId: options.offerId,
            variantGid,
          });
          const recoveryIntentKey = deriveIdempotencyKey({
            scopeKey: deriveScopeKey(MIGRATION_SCOPE),
            action: 'recover_create_ebay_listing',
            sourceIdentityKey: bindings.sourceIdentityKey,
            targetIdentityKey: bindings.targetIdentityKey,
            desiredStateDigest: recovery.manifestDigest,
          });
          if (store.getIntent(recoveryIntentKey) === null) {
            deny('RECOVER_INTENT_BINDING_MISMATCH');
          }
          const recoveryJob = store.getJobStatus(options.recoveryJobId);
          if (!recoveryJob
            || recoveryJob.responsibility !== 'listingCreate'
            || recoveryJob.intentKey !== recoveryIntentKey
            || recoveryJob.approvalEvidenceDigest !== recovery.manifestDigest) {
            deny('RECOVER_INTENT_BINDING_MISMATCH');
          }
          const boundRecoveryJob = recoveryJob as NonNullable<typeof recoveryJob>;
          const recoveryAttempt = store.getAttemptStatus(
            options.recoveryJobId, options.recoveryAttemptId,
          );
          if (!recoveryAttempt
            || (recoveryAttempt as NonNullable<typeof recoveryAttempt>).intentKey
              !== recoveryIntentKey) {
            deny('RECOVER_ATTEMPT_MISMATCH');
          }
          const recoveryAlreadyResolved =
            boundRecoveryJob.state === 'resolved_residue_removed';
          if (!recoveryAlreadyResolved
            && boundRecoveryJob.state !== 'reconciliation_required') {
            deny('RECOVER_STATE_MISMATCH');
          }

          // Direct zero-write provider reads: propagation delay must not
          // fabricate a removal, so resolution requires the offer AND the
          // inventory item proven gone at the provider, plus the fresh
          // capture's clean not-listed state.
          const adapter = createRecoverAdapter();
          const offerGone = options.offerId === 'none'
            ? await adapter.countOffersForSku(options.sku) === 0
            : !(await adapter.getOffer(options.offerId)).found;
          const itemState = await adapter.getInventoryItem(options.sku);
          const providerRemovalVerified = offerGone && !itemState.found;

          const startedAtUtc = clock();
          const freshDto = await readWorkspace(options.catalogId);
          const outcome = classifyCreateOutcome({
            workspace: freshDto,
            sku: options.sku,
            approval: null,
          });
          const collectionOnlyInventoryGhost = options.offerId === 'none'
            && outcome.kind === 'artifact'
            && providerRemovalVerified
            && isCollectionOnlyInventoryGhost(freshDto, options.sku);
          const removalVerified = providerRemovalVerified
            && (outcome.kind === 'absent' || collectionOnlyInventoryGhost);
          let recoveryResult: ReturnType<typeof recordResidueRemovalReconciliation> | null = null;
          if (!recoveryAlreadyResolved) {
            recoveryResult = recordResidueRemovalReconciliation({
              store,
              intentKey: recoveryIntentKey,
              intentRole: 'recovery',
              targetIdentityKey: bindings.targetIdentityKey,
              jobId: options.recoveryJobId,
              attemptId: options.recoveryAttemptId,
              recoveryDigest: recovery.manifestDigest,
              outcome,
              providerRemovalVerified,
              collectionOnlyInventoryGhost,
              startedAtUtc,
              clock,
              uuid,
            });
          }
          let sourceResult: ReturnType<typeof recordResidueRemovalReconciliation> | null = null;
          if (removalVerified) {
            sourceResult = recordResidueRemovalReconciliation({
              store,
              intentKey: options.intentKey as MigrationDigest,
              intentRole: 'source_create',
              targetIdentityKey: bindings.targetIdentityKey,
              jobId: options.jobId,
              attemptId: options.attemptId,
              recoveryDigest: recovery.manifestDigest,
              outcome,
              providerRemovalVerified,
              collectionOnlyInventoryGhost,
              startedAtUtc,
              clock,
              uuid,
            });
            // A chained ceremony's prior abandoned recovery job (still
            // unresolved) closes truthfully too once removal is proven.
            if (options.priorRecoveryJobId !== undefined
              && options.priorRecoveryAttemptId !== undefined) {
              const priorJob = store.getJobStatus(options.priorRecoveryJobId);
              if (priorJob
                && priorJob.responsibility === 'listingCreate'
                && priorJob.state === 'reconciliation_required'
                && priorJob.targetIdentityKey === bindings.targetIdentityKey) {
                recordResidueRemovalReconciliation({
                  store,
                  intentKey: priorJob.intentKey,
                  intentRole: 'prior_recovery',
                  targetIdentityKey: bindings.targetIdentityKey,
                  jobId: options.priorRecoveryJobId,
                  attemptId: options.priorRecoveryAttemptId,
                  recoveryDigest: recovery.manifestDigest,
                  outcome,
                  providerRemovalVerified,
                  collectionOnlyInventoryGhost,
                  startedAtUtc,
                  clock,
                  uuid,
                });
              }
            }
          }
          const fullyResolved = sourceResult !== null && sourceResult.resolved
            && (recoveryAlreadyResolved
              || (recoveryResult !== null && recoveryResult.resolved));
          io.stdout(JSON.stringify({
            command,
            status: fullyResolved ? 'recovered-and-reconciled' : 'recovery-unresolved',
            recoveryJobId: options.recoveryJobId,
            recoveryAttemptId: options.recoveryAttemptId,
            recoveryIntentKey,
            recoveryDigest: recovery.manifestDigest,
            sourceJobId: options.jobId,
            sourceAttemptId: options.attemptId,
            offerId: options.offerId,
            effect: removalVerified
              ? 'residue_removed'
              : outcome.kind,
            recoveryResolution: recoveryAlreadyResolved || recoveryResult?.resolved === true
              ? 'resolved_residue_removed'
              : null,
            sourceResolution: sourceResult?.resolved === true ? 'resolved_residue_removed' : null,
            unresolvedCode: outcome.kind === 'absent'
              ? (providerRemovalVerified ? null : 'RECOVER_REMOVAL_UNVERIFIED')
              : recoveryUnresolvedCode(outcome.kind),
            externalWritesPerformed: 0,
          }));
          if (!fullyResolved) io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({ command, status: 'denied', ...safeError(error) }));
        io.setExitCode(1);
      }
    });

  /**
   * Orphan-recovery source bindings (Brain L66/L68): the mirror image of
   * `verifyRecoverySourceBindings`. The source create job must be RESOLVED
   * as `resolved_existing` — the create verifiably succeeded, and only a
   * later external relist orphaned its artifacts. Everything else (intent
   * binding, evidence digest, exact target, recorded unpublished-offer
   * artifact evidence) is enforced identically.
   */
  const verifyOrphanedSourceBindings = (input: {
    store: MigrationStore;
    jobId: string;
    attemptId: string;
    intentKey: string;
    evidenceDigest: string;
    sku: string;
    offerId: string;
    supersededByListingId: string;
    variantGid: string;
  }): { sourceIdentityKey: MigrationDigest; targetIdentityKey: MigrationDigest } => {
    const { store } = input;
    const job = store.getJobStatus(input.jobId);
    if (!job || job.responsibility !== 'listingCreate') deny('RECOVER_STATE_MISMATCH');
    const boundJob = job as NonNullable<typeof job>;
    if (boundJob.state !== 'resolved_existing') deny('RECOVER_ORPHAN_SOURCE_NOT_RESOLVED');
    if (boundJob.intentKey !== input.intentKey) deny('RECOVER_INTENT_BINDING_MISMATCH');
    if (boundJob.approvalEvidenceDigest !== input.evidenceDigest) {
      deny('RECOVER_EVIDENCE_MISMATCH');
    }
    const attempt = store.getAttemptStatus(input.jobId, input.attemptId);
    if (!attempt) deny('RECOVER_ATTEMPT_MISMATCH');
    const boundAttempt = attempt as NonNullable<typeof attempt>;
    if (boundAttempt.intentKey !== input.intentKey) deny('RECOVER_INTENT_BINDING_MISMATCH');
    if (boundAttempt.resolution !== 'resolved_existing') {
      deny('RECOVER_ORPHAN_SOURCE_NOT_RESOLVED');
    }
    const intent = store.getIntent(input.intentKey);
    if (!intent) deny('RECOVER_INTENT_BINDING_MISMATCH');
    const boundIntent = intent as NonNullable<typeof intent>;
    if (boundIntent.action !== 'create_ebay_listing'
      || boundIntent.responsibility !== 'listingCreate') {
      deny('RECOVER_INTENT_BINDING_MISMATCH');
    }
    if (boundIntent.desired_state_digest !== input.evidenceDigest) {
      deny('RECOVER_EVIDENCE_MISMATCH');
    }
    const targetIdentityKey = deriveExternalIdentityKey(createTargetIdentity(input.sku));
    if (boundIntent.approval_target_identity_key !== targetIdentityKey
      || boundJob.targetIdentityKey !== targetIdentityKey) {
      deny('RECOVER_EXACT_TARGET_MISMATCH');
    }
    const sourceIdentityKey = deriveExternalIdentityKey(sourceVariantIdentity(input.variantGid));
    if (boundIntent.source_identity_key !== sourceIdentityKey) {
      deny('RECOVER_EXACT_TARGET_MISMATCH');
    }
    // The store must have authoritatively recorded the artifact for this
    // intent (a fresh `reconcile --action create` run records it even for a
    // resolved job — verified in production 2026-09-16 on 3793C001-U215).
    requireRecordedUnpublishedOffer({
      sourceApprovalEvidenceDigest: input.evidenceDigest as Digest,
      offerId: input.offerId,
      observedListingId: input.supersededByListingId,
      evidenceRuns: store.listArtifactEvidence({
        intentKey: input.intentKey,
        exceptionCode: RECOVERY_ARTIFACT_EXCEPTION_CODE,
      }),
    });
    return { sourceIdentityKey, targetIdentityKey };
  };

  /**
   * Record one zero-write reconciliation run for the ORPHAN recovery intent
   * and, when both direct provider reads and the fresh capture prove the
   * orphaned pair gone, resolve the recovery job terminally as
   * `resolved_residue_removed`. The source create job is NEVER touched — its
   * `resolved_existing` resolution remains the truth (the create succeeded).
   * `classifyCreateOutcome` cannot express this state (a live superseding
   * listing keeps the row from ever classifying `absent`), so success is
   * measured directly: zero artifacts on the capture, offer and item gone at
   * the provider.
   */
  const recordOrphanRemovalReconciliation = (input: {
    store: MigrationStore;
    intentKey: MigrationDigest;
    targetIdentityKey: MigrationDigest;
    jobId: string;
    attemptId: string;
    recoveryDigest: Digest;
    observedDigest: Digest;
    captureResidueAbsent: boolean;
    providerRemovalVerified: boolean;
    startedAtUtc: string;
    clock: () => string;
    uuid: () => string;
  }): { runId: string; resolved: boolean; unresolvedCode: string | null } => {
    const completedAtUtc = input.clock();
    const runId = `listing-orphan-recovery-run:${input.uuid()}`;
    const removed = input.captureResidueAbsent && input.providerRemovalVerified;
    const unresolvedCode = removed
      ? null
      : input.captureResidueAbsent
        ? 'RECOVER_REMOVAL_UNVERIFIED'
        : 'RECOVER_RESIDUE_STILL_PRESENT';
    const resultDigest = sha256Digest({
      schemaVersion: 1,
      responsibility: 'listingCreate',
      recoveryDigest: input.recoveryDigest,
      intentRole: 'orphan_recovery',
      captureResidueAbsent: input.captureResidueAbsent,
      providerRemovalVerified: input.providerRemovalVerified,
      observedDigest: input.observedDigest,
    });
    input.store.recordReconciliationRun({
      runId,
      responsibility: 'listingCreate',
      targetIdentityKey: input.targetIdentityKey,
      mode: 'production_canary',
      status: 'passed',
      sourceSnapshotDigest: input.recoveryDigest,
      targetSnapshotDigest: input.observedDigest,
      resultDigest,
      authoritative: removed,
      authorityEvidenceDigest: input.recoveryDigest,
      externalWritesObserved: 0,
      startedAtUtc: input.startedAtUtc,
      completedAtUtc,
      exceptions: unresolvedCode === null ? [] : [{
        exceptionId: `listing-orphan-recovery-exception:${input.uuid()}`,
        code: unresolvedCode,
        severity: 'critical' as const,
        subjectIdentityKey: input.targetIdentityKey,
        detailsDigest: resultDigest,
      }],
      targetEffectObservation: removed ? {
        observationId: `listing-orphan-recovery-observation:${input.uuid()}`,
        intentKey: input.intentKey,
        responsibility: 'listingCreate',
        effect: 'effect_residue_removed' as const,
        observedDigest: input.observedDigest,
      } : null,
      audit: { eventId: `reconciliation:${runId}`, occurredAtUtc: completedAtUtc },
    });
    if (!removed) return { runId, resolved: false, unresolvedCode };
    const reconciledAtUtc = input.clock();
    input.store.resolveUnknownAttempt({
      jobId: input.jobId,
      attemptId: input.attemptId,
      resolution: 'resolved_residue_removed',
      reconciliationRunId: runId,
      reconciliationResultDigest: resultDigest,
      reconciledAtUtc,
      audit: { eventId: `resolution:${runId}`, occurredAtUtc: reconciledAtUtc },
    });
    return { runId, resolved: true, unresolvedCode: null };
  };

  type OrphanRecoverOptions = RecoverBindingOptions & { supersededByListingId: string };

  const orphanCaptureCounts = (dto: Awaited<ReturnType<typeof readWorkspace>>): {
    artifactCount: number; offerCount: number; inventoryItemCount: number;
  } => ({
    artifactCount: dto.catalog.ebay.unpublishedArtifactCount,
    offerCount: dto.catalog.ebay.offerCount,
    inventoryItemCount: dto.catalog.ebay.inventoryItemCount,
  });

  withRecoverBindingOptions(program
    .command('recover-orphaned-artifact')
    .description(
      'One-action exact-target cleanup for ONE resolved create job whose published listing '
      + 'was superseded by an external relist, orphaning its inventory-item/offer pair: '
      + 'verify the recorded artifact evidence, verify the offer is bound to a DEAD listing '
      + 'while the named live listing sells on, delete the orphaned pair, verify both gone, '
      + 'then truthfully record the recovery. Never touches the live listing, never '
      + 'publishes, never alters the source create’s resolved_existing truth.',
    ))
    .requiredOption(
      '--superseded-by-listing-id <id>',
      'Exact LIVE eBay listing id that superseded the create (verified against the capture)',
    )
    .action(async (options: OrphanRecoverOptions) => {
      const command = 'recover-orphaned-artifact';
      try {
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('RECOVER_SCOPE_CONFIRMATION_MISMATCH');
        }
        if (options.priorRecoveryJobId !== undefined
          || options.priorRecoveryAttemptId !== undefined) {
          deny('RECOVER_ORPHAN_UNSUPPORTED_OPTION');
        }
        const recovery = deriveOrphanedArtifactRecoveryManifest({
          sourceJobId: options.jobId,
          sourceAttemptId: options.attemptId,
          sourceIntentKey: options.intentKey,
          sourceApprovalEvidenceDigest: options.evidenceDigest,
          sku: options.sku,
          offerId: options.offerId,
          supersededByListingId: options.supersededByListingId,
        });
        const workspaceDto = await readWorkspace(options.catalogId);
        const shopify = workspaceDto.catalog.shopify;
        if (!shopify || shopify.sku !== options.sku) deny('RECOVER_EXACT_TARGET_MISMATCH');
        const variantGid = (shopify as NonNullable<typeof shopify>).variantId;
        // Supersession proof, capture side: exactly one ACTIVE listing holds
        // this SKU and it is exactly the one the operator named. Anything
        // else (no live listing, a different live listing, ambiguity) means
        // this is not the orphan shape and the ceremony refuses.
        if (workspaceDto.catalog.ebay.activeMatchCount !== 1
          || workspaceDto.catalog.ebay.listingId !== options.supersededByListingId) {
          deny('RECOVER_ORPHAN_SUPERSESSION_MISMATCH');
        }
        if (workspaceDto.catalog.ebay.unpublishedArtifactCount === 0) {
          deny('RECOVER_RESIDUE_STATE_MISMATCH');
        }
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const bindings = verifyOrphanedSourceBindings({
            store,
            jobId: options.jobId,
            attemptId: options.attemptId,
            intentKey: options.intentKey,
            evidenceDigest: options.evidenceDigest,
            sku: options.sku,
            offerId: options.offerId,
            supersededByListingId: options.supersededByListingId,
            variantGid,
          });
          // Supersession proof, provider side: the offer must exist, bind
          // the exact SKU, and be bound to a listing that is NOT the live
          // one (or to none while unpublished). An offer bound to the live
          // listing is a working listing, never an orphan.
          const adapter = createRecoverAdapter();
          const offerState = await adapter.getOffer(options.offerId);
          if (!offerState.found) deny('RECOVER_OFFER_NOT_FOUND');
          if (offerState.sku !== options.sku) deny('RECOVER_OFFER_SKU_MISMATCH');
          if (offerState.listingId === options.supersededByListingId) {
            deny('RECOVER_ORPHAN_OFFER_BOUND_TO_LIVE_LISTING');
          }
          if (offerState.listingId === null && offerState.status !== 'UNPUBLISHED') {
            deny('RECOVER_OFFER_STATE_MISMATCH');
          }
          const ceremony = reserveLifecycleJob({
            store,
            responsibility: 'listingCreate',
            action: 'recover_orphaned_artifact_ebay_listing',
            sourceIdentity: sourceVariantIdentity(variantGid),
            targetIdentity: createTargetIdentity(options.sku),
            manifestDigest: recovery.manifestDigest,
            replayDeniedCode: 'RECOVER_INTENT_ALREADY_RECORDED',
            ownershipMissingCode: 'RECOVER_OWNERSHIP_NOT_ESTABLISHED',
            jobPrefix: 'listing-orphan-recovery',
            clock,
            uuid,
          });
          ceremony.markDispatching();
          let dispatchFailed = false;
          let dispatchFailureStage:
            | 'delete_offer'
            | 'verify_offer_absent'
            | 'delete_inventory_item'
            | 'verify_inventory_absent'
            | null = null;
          let dispatchFailureCode: string | null = null;
          let externalCommerceWritesAttempted = 0;
          try {
            dispatchFailureStage = 'delete_offer';
            externalCommerceWritesAttempted = 1;
            await adapter.deleteOffer(options.offerId);
            dispatchFailureStage = 'verify_offer_absent';
            const offerAfter = await adapter.getOffer(options.offerId);
            if (offerAfter.found) {
              throw new ListingLifecycleAdminError('RECOVER_OFFER_STILL_PRESENT');
            }
            dispatchFailureStage = 'delete_inventory_item';
            externalCommerceWritesAttempted = 2;
            await adapter.deleteInventoryItem(options.sku);
            dispatchFailureStage = 'verify_inventory_absent';
            const itemAfter = await adapter.getInventoryItem(options.sku);
            if (itemAfter.found) {
              throw new ListingLifecycleAdminError('RECOVER_INVENTORY_ITEM_STILL_PRESENT');
            }
            dispatchFailureStage = null;
          } catch (error) {
            dispatchFailed = true;
            dispatchFailureCode = safeError(error).code;
          }
          const requiredAtUtc = clock();
          store.requirePostDispatchReconciliation({
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            occurredAtUtc: requiredAtUtc,
            evidenceDigest: recovery.manifestDigest,
            audit: {
              eventId: `job:${ceremony.jobId}:reconciliation-required`,
              occurredAtUtc: requiredAtUtc,
            },
          });
          const startedAtUtc = clock();
          const freshDto = await readWorkspace(options.catalogId);
          const counts = orphanCaptureCounts(freshDto);
          const outcome = classifyCreateOutcome({
            workspace: freshDto,
            sku: options.sku,
            approval: null,
          });
          const recoveryResult = recordOrphanRemovalReconciliation({
            store,
            intentKey: ceremony.intentKey,
            targetIdentityKey: ceremony.targetIdentityKey,
            jobId: ceremony.jobId,
            attemptId: ceremony.attemptId,
            recoveryDigest: recovery.manifestDigest,
            observedDigest: outcome.observedDigest,
            captureResidueAbsent: counts.artifactCount === 0
              && counts.offerCount === 0 && counts.inventoryItemCount === 0,
            providerRemovalVerified: !dispatchFailed,
            startedAtUtc,
            clock,
            uuid,
          });
          io.stdout(JSON.stringify({
            command,
            status: recoveryResult.resolved ? 'recovered-and-reconciled' : 'recovery-unresolved',
            recoveryJobId: ceremony.jobId,
            recoveryAttemptId: ceremony.attemptId,
            recoveryIntentKey: ceremony.intentKey,
            recoveryDigest: recovery.manifestDigest,
            sourceJobId: options.jobId,
            sourceAttemptId: options.attemptId,
            offerId: options.offerId,
            supersededByListingId: options.supersededByListingId,
            liveListingIntact: freshDto.catalog.ebay.listingId === options.supersededByListingId,
            providerDispatchReported: !dispatchFailed,
            ...(dispatchFailed ? { dispatchFailureStage, dispatchFailureCode } : {}),
            effect: recoveryResult.resolved ? 'residue_removed' : 'residue_uncertain',
            recoveryResolution: recoveryResult.resolved ? 'resolved_residue_removed' : null,
            unresolvedCode: recoveryResult.unresolvedCode,
            recoveryReconciliationRunId: recoveryResult.runId,
            externalCommerceWritesAttempted,
          }));
          if (!recoveryResult.resolved) io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({ command, status: 'denied', ...safeError(error) }));
        io.setExitCode(1);
      }
    });

  withRecoverBindingOptions(program
    .command('recover-orphaned-reconcile')
    .description(
      'Zero-provider-write re-verification for an outstanding recover-orphaned-artifact '
      + 'ceremony: when direct provider reads and a fresh capture prove the orphaned pair '
      + 'gone, truthfully resolve the recovery job as resolved_residue_removed. The source '
      + 'create job’s resolved_existing truth is never altered.',
    ))
    .requiredOption(
      '--superseded-by-listing-id <id>',
      'Exact live listing id bound into the recovery manifest by recover-orphaned-artifact',
    )
    .requiredOption('--recovery-job-id <id>', 'Exact recovery job id printed by recover-orphaned-artifact')
    .requiredOption(
      '--recovery-attempt-id <id>',
      'Exact recovery attempt id printed by recover-orphaned-artifact',
    )
    .action(async (options: OrphanRecoverOptions & {
      recoveryJobId: string;
      recoveryAttemptId: string;
    }) => {
      const command = 'recover-orphaned-reconcile';
      try {
        if (options.confirmScope !== deriveScopeKey(MIGRATION_SCOPE)) {
          deny('RECOVER_SCOPE_CONFIRMATION_MISMATCH');
        }
        const recovery = deriveOrphanedArtifactRecoveryManifest({
          sourceJobId: options.jobId,
          sourceAttemptId: options.attemptId,
          sourceIntentKey: options.intentKey,
          sourceApprovalEvidenceDigest: options.evidenceDigest,
          sku: options.sku,
          offerId: options.offerId,
          supersededByListingId: options.supersededByListingId,
        });
        const workspaceDto = await readWorkspace(options.catalogId);
        const shopify = workspaceDto.catalog.shopify;
        if (!shopify || shopify.sku !== options.sku) deny('RECOVER_EXACT_TARGET_MISMATCH');
        const variantGid = (shopify as NonNullable<typeof shopify>).variantId;
        const store = openMigration({
          databasePath: options.migrationStore,
          expectedScope: MIGRATION_SCOPE,
        });
        const clock = createMonotonicClock(now);
        try {
          const bindings = verifyOrphanedSourceBindings({
            store,
            jobId: options.jobId,
            attemptId: options.attemptId,
            intentKey: options.intentKey,
            evidenceDigest: options.evidenceDigest,
            sku: options.sku,
            offerId: options.offerId,
            supersededByListingId: options.supersededByListingId,
            variantGid,
          });
          const recoveryIntentKey = deriveIdempotencyKey({
            scopeKey: deriveScopeKey(MIGRATION_SCOPE),
            action: 'recover_orphaned_artifact_ebay_listing',
            sourceIdentityKey: bindings.sourceIdentityKey,
            targetIdentityKey: bindings.targetIdentityKey,
            desiredStateDigest: recovery.manifestDigest,
          });
          if (store.getIntent(recoveryIntentKey) === null) {
            deny('RECOVER_INTENT_BINDING_MISMATCH');
          }
          const recoveryJob = store.getJobStatus(options.recoveryJobId);
          if (!recoveryJob
            || recoveryJob.responsibility !== 'listingCreate'
            || recoveryJob.intentKey !== recoveryIntentKey
            || recoveryJob.approvalEvidenceDigest !== recovery.manifestDigest) {
            deny('RECOVER_INTENT_BINDING_MISMATCH');
          }
          const boundRecoveryJob = recoveryJob as NonNullable<typeof recoveryJob>;
          const recoveryAttempt = store.getAttemptStatus(
            options.recoveryJobId, options.recoveryAttemptId,
          );
          if (!recoveryAttempt
            || (recoveryAttempt as NonNullable<typeof recoveryAttempt>).intentKey
              !== recoveryIntentKey) {
            deny('RECOVER_ATTEMPT_MISMATCH');
          }
          const alreadyResolved = boundRecoveryJob.state === 'resolved_residue_removed';
          if (!alreadyResolved && boundRecoveryJob.state !== 'reconciliation_required') {
            deny('RECOVER_STATE_MISMATCH');
          }
          const adapter = createRecoverAdapter();
          const offerState = await adapter.getOffer(options.offerId);
          const itemState = await adapter.getInventoryItem(options.sku);
          const providerRemovalVerified = !offerState.found && !itemState.found;
          const startedAtUtc = clock();
          const freshDto = await readWorkspace(options.catalogId);
          const counts = orphanCaptureCounts(freshDto);
          const outcome = classifyCreateOutcome({
            workspace: freshDto,
            sku: options.sku,
            approval: null,
          });
          let recoveryResult:
            | ReturnType<typeof recordOrphanRemovalReconciliation>
            | null = null;
          if (!alreadyResolved) {
            recoveryResult = recordOrphanRemovalReconciliation({
              store,
              intentKey: recoveryIntentKey,
              targetIdentityKey: bindings.targetIdentityKey,
              jobId: options.recoveryJobId,
              attemptId: options.recoveryAttemptId,
              recoveryDigest: recovery.manifestDigest,
              observedDigest: outcome.observedDigest,
              captureResidueAbsent: counts.artifactCount === 0
                && counts.offerCount === 0 && counts.inventoryItemCount === 0,
              providerRemovalVerified,
              startedAtUtc,
              clock,
              uuid,
            });
          }
          const resolved = alreadyResolved || recoveryResult?.resolved === true;
          io.stdout(JSON.stringify({
            command,
            status: resolved ? 'recovered-and-reconciled' : 'recovery-unresolved',
            recoveryJobId: options.recoveryJobId,
            recoveryAttemptId: options.recoveryAttemptId,
            offerId: options.offerId,
            supersededByListingId: options.supersededByListingId,
            liveListingIntact: freshDto.catalog.ebay.listingId === options.supersededByListingId,
            providerRemovalVerified,
            recoveryResolution: resolved ? 'resolved_residue_removed' : null,
            unresolvedCode: recoveryResult?.unresolvedCode ?? null,
            ...(recoveryResult === null
              ? {}
              : { recoveryReconciliationRunId: recoveryResult.runId }),
            externalWritesPerformed: 0,
          }));
          if (!resolved) io.setExitCode(1);
        } finally {
          store.close();
        }
      } catch (error) {
        io.stderr(JSON.stringify({ command, status: 'denied', ...safeError(error) }));
        io.setExitCode(1);
      }
    });

  return program;
}
