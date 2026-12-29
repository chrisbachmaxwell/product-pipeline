import { deriveIdempotencyKey, type Digest, type MigrationStore } from '../migration-store/index.js';
import { sha256Digest } from '../listing-control-store/index.js';

type AuditContext = {
  store: MigrationStore;
  clock: () => string;
  uuid: () => string;
};
type RestockJob = {
  intentKey: Digest;
  targetIdentityKey: Digest;
  responsibility: 'inventory' | 'price';
  evidenceDigest: Digest;
};

// A price change uses its own offer identity, price ownership and single-use
// approval. Exactly one price action can belong to any one relist attempt.
export function restockPriceIntent(scopeKey: Digest, sourceIdentityKey: Digest, targetIdentityKey: Digest,
  parentIntentKey: Digest) {
  const desiredStateDigest = sha256Digest({ kind: 'retained_offer_price', parentIntentKey });
  const intentKey = deriveIdempotencyKey({
    scopeKey, sourceIdentityKey, targetIdentityKey, action: 'update_ebay_price', desiredStateDigest,
  });
  return { intentKey, desiredStateDigest, targetIdentityKey };
}

export function priceEvidence(parentApproval: Digest, cents: number): Digest {
  return sha256Digest({ kind: 'retained_offer_price_usd', parentApproval, cents });
}

export function beginRestockAttempt(context: AuditContext, action: RestockJob & {
  sourceIdentityKey: Digest;
  desiredStateDigest: Digest;
  occasion: number;
  ownershipVersion: number;
  ttl: number;
  attemptEvidenceDigest?: Digest;
}) {
  const { store, clock, uuid } = context;
  const { intentKey, targetIdentityKey, responsibility, ownershipVersion, evidenceDigest } = action;
  const createdAtUtc = clock();
  store.createIdempotencyIntent({
    action: responsibility === 'price' ? 'update_ebay_price' : 'update_ebay_inventory',
    sourceIdentityKey: action.sourceIdentityKey, targetIdentityKey,
    desiredStateDigest: action.desiredStateDigest, occasion: action.occasion, createdAtUtc,
    audit: { eventId: `intent:${intentKey.slice(7, 27)}`, occurredAtUtc: createdAtUtc },
  });
  const approvalToken = `price-inventory-approval:${uuid()}`;
  const issuedAtUtc = clock();
  const expiresAtUtc = new Date(Date.parse(issuedAtUtc) + action.ttl).toISOString();
  const approval = { approvalToken, intentKey, responsibility, targetIdentityKey, ownershipVersion, evidenceDigest };
  store.issueActionApproval({
    ...approval, issuedAtUtc, expiresAtUtc,
    audit: { eventId: `approval:${uuid()}`, occurredAtUtc: issuedAtUtc },
  });
  const jobId = `price-inventory-job:${uuid()}`;
  const attemptId = `price-inventory-attempt:${uuid()}`;
  const reservedAtUtc = clock();
  store.reserveExecutionJob({
    ...approval, jobId, approvalEvidenceDigest: evidenceDigest, reservedAtUtc,
    audit: { eventId: `job:${jobId}:reserved`, occurredAtUtc: reservedAtUtc },
  });
  const dispatchAtUtc = clock();
  store.markDispatchingOutcomeUnknown({
    jobId, attemptId, approvalToken, approvalEvidenceDigest: evidenceDigest,
    occurredAtUtc: dispatchAtUtc, evidenceDigest: action.attemptEvidenceDigest ?? evidenceDigest,
    audit: { eventId: `job:${jobId}:dispatching`, occurredAtUtc: dispatchAtUtc },
  });
  return { jobId, attemptId, expiresAtUtc };
}

export function requireRestockCheck(context: AuditContext, attempt: { jobId: string; attemptId: string },
  evidenceDigest: Digest) {
  const occurredAtUtc = context.clock();
  context.store.requirePostDispatchReconciliation({
    jobId: attempt.jobId, attemptId: attempt.attemptId, occurredAtUtc, evidenceDigest,
    audit: { eventId: `job:${attempt.jobId}:reconciliation-required`, occurredAtUtc },
  });
}

// Called only after positive readback of an exact state. A failed read
// leaves the attempt open for explicit verification, never a new dispatch.
export function resolveRestockCheck(context: AuditContext, input: RestockJob & {
  jobId: string;
  attemptId: string;
  effect: 'effect_observed' | 'effect_absent';
  authorityEvidenceDigest: Digest;
  observedDigest: Digest;
  startedAtUtc: string;
}) {
  const { store, clock, uuid } = context;
  const { intentKey, responsibility, targetIdentityKey, effect, observedDigest } = input;
  const completedAtUtc = clock();
  const runId = `price-inventory-run:${uuid()}`;
  const resultDigest = sha256Digest({ ...input, completedAtUtc });
  store.recordReconciliationRun({
    runId, responsibility, targetIdentityKey, mode: 'production_canary', status: 'passed',
    authoritative: true, sourceSnapshotDigest: input.evidenceDigest, targetSnapshotDigest: observedDigest,
    resultDigest, authorityEvidenceDigest: input.authorityEvidenceDigest, externalWritesObserved: 0,
    startedAtUtc: input.startedAtUtc, completedAtUtc, exceptions: [],
    targetEffectObservation: {
      observationId: `price-inventory-observation:${uuid()}`, intentKey, responsibility, effect, observedDigest,
    },
    audit: { eventId: `reconciliation:${runId}`, occurredAtUtc: completedAtUtc },
  });
  const reconciledAtUtc = clock();
  store.resolveUnknownAttempt({
    jobId: input.jobId, attemptId: input.attemptId,
    resolution: effect === 'effect_observed' ? 'resolved_existing' : 'confirmed_missing',
    reconciliationRunId: runId, reconciliationResultDigest: resultDigest, reconciledAtUtc,
    audit: { eventId: `resolution:${runId}`, occurredAtUtc: reconciledAtUtc },
  });
}
