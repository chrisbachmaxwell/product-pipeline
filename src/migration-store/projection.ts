import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { CURRENT_SCHEMA_VERSION } from './schema.js';
import {
  openMigrationStoreReadOnly,
  PRODUCTION_ENABLED_RESPONSIBILITIES,
} from './store.js';
import {
  MIGRATION_RESPONSIBILITIES,
  type Digest,
  type IntegrationScope,
  type OwnershipOwner,
  type OperationalStoreMonitoring,
  type Responsibility,
} from './types.js';

export type MigrationStoreProjectionCounts = {
  externalIdentities: number;
  orderWatermarks: number;
  orderLinks: number;
  orderPages: number;
  orderObservations: number;
  orderObservationResolutions: number;
  cursorAdvances: number;
  ownershipVersions: number;
  idempotencyIntents: number;
  actionApprovals: number;
  approvalConsumptions: number;
  executionJobs: number;
  intentAttempts: number;
  attemptResolutions: number;
  reconciliationRuns: number;
  reconciliationExceptions: number;
  listingReviseObservations: number;
  targetEffectObservations: number;
  auditEvents: number;
};

export type MigrationStoreOwnershipProjection = {
  responsibility: Responsibility;
  configured: boolean;
  version: number | null;
  owner: OwnershipOwner | null;
  singleWriterVerified: boolean;
};

export type MigrationStoreProjection = {
  status: 'verified' | 'unavailable' | 'invalid';
  schemaVersion: typeof CURRENT_SCHEMA_VERSION | null;
  scope: {
    scopeKey: Digest;
    shopifyStoreDomain: string;
    ebayEnvironment: IntegrationScope['ebayEnvironment'];
    ebayMarketplaceId: string;
  } | null;
  access: {
    writable: false;
    readOnly: true;
    externallyWired: false;
    externalWritesSupported: false;
    historicalBackfillAllowed: false;
  };
  counts: MigrationStoreProjectionCounts | null;
  ownership: MigrationStoreOwnershipProjection[];
  orders: {
    watermarkUtc: string | null;
    watermarkEstablished: boolean;
    eligibleForCreation: 0;
    historicalBackfillAllowed: false;
  };
  audit: {
    valid: boolean;
    recordCount: number;
    headHash: string | null;
  };
  monitoring: OperationalStoreMonitoring | null;
  readiness: {
    canaryReady: false;
    cutoverReady: false;
    blockers: string[];
  };
};

const ACCESS = Object.freeze({
  writable: false,
  readOnly: true,
  externallyWired: false,
  externalWritesSupported: false,
  historicalBackfillAllowed: false,
} as const);

const RESPONSIBILITY_BLOCKER_SLUG = {
  orderImport: 'order-import',
  price: 'price',
  inventory: 'inventory',
  listingCreate: 'listing-create',
  listingRevise: 'listing-revise',
  listingEndRelist: 'listing-end-relist',
  mapping: 'mapping',
  fulfillment: 'fulfillment',
  feedback: 'feedback',
  reconciliation: 'reconciliation',
} as const satisfies Record<Responsibility, string>;

function deniedProjection(status: 'unavailable' | 'invalid'): MigrationStoreProjection {
  return {
    status,
    schemaVersion: null,
    scope: null,
    access: ACCESS,
    counts: null,
    ownership: [],
    orders: {
      watermarkUtc: null,
      watermarkEstablished: false,
      eligibleForCreation: 0,
      historicalBackfillAllowed: false,
    },
    audit: { valid: false, recordCount: 0, headHash: null },
    monitoring: null,
    readiness: {
      canaryReady: false,
      cutoverReady: false,
      blockers: [
        status === 'unavailable'
          ? 'migration-store-unavailable'
          : 'migration-store-integrity-invalid',
        'external-writes-not-supported',
        'operator-cutover-approval-required',
      ],
    },
  };
}

function fixedCounts(counts: Record<string, number>): MigrationStoreProjectionCounts {
  return {
    externalIdentities: counts.external_identities,
    orderWatermarks: counts.order_watermarks,
    orderLinks: counts.order_links,
    orderPages: counts.order_pages,
    orderObservations: counts.order_observations,
    orderObservationResolutions: counts.order_observation_resolutions,
    cursorAdvances: counts.cursor_advances,
    ownershipVersions: counts.ownership_versions,
    idempotencyIntents: counts.idempotency_intents,
    actionApprovals: counts.action_approvals,
    approvalConsumptions: counts.approval_consumptions,
    executionJobs: counts.execution_jobs,
    intentAttempts: counts.intent_attempts,
    attemptResolutions: counts.attempt_resolutions,
    reconciliationRuns: counts.reconciliation_runs,
    reconciliationExceptions: counts.reconciliation_exceptions,
    listingReviseObservations: counts.listing_revise_observations,
    targetEffectObservations: counts.target_effect_observations,
    auditEvents: counts.audit_events,
  };
}

/**
 * Returns a fixed, redacted, non-authorizing view of a migration store. This
 * facade never returns the underlying handle, database path, raw rows,
 * approval identifiers, or verification error details.
 */
export function inspectMigrationStoreReadOnly(input: {
  databasePath: string;
  expectedScope: IntegrationScope;
  nowUtc?: string;
}): MigrationStoreProjection {
  try {
    if (
      typeof input.databasePath !== 'string'
      || input.databasePath.length === 0
      || input.databasePath.includes('\u0000')
      || input.databasePath.startsWith('file:')
      || input.databasePath === ':memory:'
      || !path.isAbsolute(input.databasePath)
      || path.resolve(input.databasePath) !== input.databasePath
    ) {
      return deniedProjection('invalid');
    }

    try {
      fs.lstatSync(input.databasePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return deniedProjection('unavailable');
      }
      return deniedProjection('invalid');
    }

    const store = openMigrationStoreReadOnly(input);
    try {
      const counts = fixedCounts(store.getCounts());
      const ownership = MIGRATION_RESPONSIBILITIES.map((responsibility) => {
        const current = store.getCurrentOwnership(responsibility);
        return {
          responsibility,
          configured: current !== null,
          version: current?.version ?? null,
          owner: current?.owner ?? null,
          singleWriterVerified: current?.singleWriterVerified ?? false,
        } satisfies MigrationStoreOwnershipProjection;
      });
      const storedWatermark = store.getOrderWatermark();
      if (
        store.writable !== false
        || store.externallyWired !== false
        || store.externalWritesSupported !== false
      ) {
        throw new Error('Read-only projection received a writable or externally wired store');
      }
      if (store.scope.ebayEnvironment === 'production') {
        // A production watermark is valid only once the operator has recorded
        // the ProductPipeline single-writer orderImport ownership chain (the
        // Marketplace Connect disable evidence); otherwise it is forbidden.
        const orderImportOwnership = ownership.find(
          (entry) => entry.responsibility === 'orderImport',
        );
        if (
          storedWatermark !== null
          && !(
            orderImportOwnership?.configured === true
            && orderImportOwnership.owner === 'product_pipeline'
            && orderImportOwnership.singleWriterVerified === true
          )
        ) {
          throw new Error('Production migration state contains a forbidden watermark');
        }
        const noIncumbentResponsibilities = new Set([
          'listingCreate',
          'listingRevise',
          'listingEndRelist',
        ]);
        const verifiedIncumbentResponsibilities = new Set([
          'orderImport',
          'price',
          'inventory',
          'fulfillment',
        ]);
        const stagedOwners = new Set(['marketplace_connect', 'paused', 'product_pipeline']);
        // Production execution authority is valid only for the reviewed
        // replacement slice: Class A chains that never name Marketplace
        // Connect, Class B chains staged from the v1 Marketplace Connect
        // baseline, and execution rows scoped exclusively to the seven enabled
        // writer responsibilities. Any other configured writer state
        // (mapping or feedback) is forbidden.
        const ownershipValid = ownership.every((entry) => {
          if (!entry.configured) return true;
          if (noIncumbentResponsibilities.has(entry.responsibility)) {
            return entry.owner !== 'marketplace_connect'
              && entry.singleWriterVerified === true;
          }
          return verifiedIncumbentResponsibilities.has(entry.responsibility)
            && entry.owner !== null
            && stagedOwners.has(entry.owner)
            && entry.singleWriterVerified === true;
        });
        if (
          !ownershipValid
          || store.countExecutionRowsOutsideResponsibilities(
            PRODUCTION_ENABLED_RESPONSIBILITIES,
          ) !== 0
        ) {
          throw new Error('Production migration state contains forbidden execution authority');
        }
      }
      const watermark = storedWatermark;
      const audit = store.verifyAuditChain();
      const monitoring = store.getOperationalMonitoring(
        input.nowUtc ?? new Date().toISOString(),
      );
      const blockers = [
        ...ownership
          .filter((entry) => !entry.configured)
          .map((entry) => `ownership-${RESPONSIBILITY_BLOCKER_SLUG[entry.responsibility]}-unrecorded`),
        ...(watermark ? [] : ['order-watermark-not-established']),
        'external-writes-not-supported',
        'operator-cutover-approval-required',
      ];

      return {
        status: 'verified',
        schemaVersion: CURRENT_SCHEMA_VERSION,
        scope: {
          scopeKey: store.scopeKey,
          shopifyStoreDomain: store.scope.shopifyStoreDomain,
          ebayEnvironment: store.scope.ebayEnvironment,
          ebayMarketplaceId: store.scope.ebayMarketplaceId,
        },
        access: ACCESS,
        counts,
        ownership,
        orders: {
          watermarkUtc: watermark?.boundaryExclusiveUtc ?? null,
          watermarkEstablished: watermark !== null,
          eligibleForCreation: 0,
          historicalBackfillAllowed: false,
        },
        audit: {
          valid: audit.valid,
          recordCount: audit.recordCount,
          headHash: audit.headHash,
        },
        monitoring,
        readiness: {
          canaryReady: false,
          cutoverReady: false,
          blockers,
        },
      };
    } finally {
      store.close();
    }
  } catch {
    return deniedProjection('invalid');
  }
}

export type UnresolvedListingCreateProjection = Readonly<{
  jobId: string;
  attemptId: string;
  intentKey: string;
  evidenceDigest: string;
  reservedAtUtc?: string;
  dispatchedAtUtc?: string;
}>;

export type UnresolvedListingCreateRecoveryProjection = Readonly<{
  recoveryJobId: string;
  recoveryAttemptId: string;
}>;

/**
 * READ-ONLY lookup for the operator's publish-recovery retry: the most
 * recent listing-create job targeting the SKU whose attempt has no recorded
 * resolution. Same database-path discipline as inspectMigrationStoreReadOnly;
 * opens read-only, runs one SELECT, writes nothing. The identifiers returned
 * are re-verified by the recovery ceremonies before any provider action.
 */
export function findUnresolvedListingCreateReadOnly(input: {
  databasePath: string;
  sku: string;
  /** A replay decision must distinguish no open job from a failed read. */
  strict?: boolean;
}): UnresolvedListingCreateProjection | null {
  function unavailable(): null {
    if (input.strict) throw new Error('CREATE_LEDGER_UNAVAILABLE');
    return null;
  }
  const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
  const SHA256 = /^sha256:[0-9a-f]{64}$/;
  if (
    typeof input.databasePath !== 'string'
    || input.databasePath.length === 0
    || input.databasePath.startsWith('file:')
    || input.databasePath === ':memory:'
    || !path.isAbsolute(input.databasePath)
    || path.resolve(input.databasePath) !== input.databasePath
    || typeof input.sku !== 'string'
    || input.sku.length === 0
    || input.sku.length > 128
  ) {
    return unavailable();
  }
  try {
    const database = new Database(input.databasePath, { readonly: true, fileMustExist: true });
    try {
      const row = database.prepare(
        'SELECT j.job_id AS jobId, a.attempt_id AS attemptId, j.intent_key AS intentKey, '
        + 'j.approval_evidence_digest AS evidenceDigest, j.reserved_at_utc AS reservedAtUtc, '
        + 'a.recorded_at_utc AS dispatchedAtUtc '
        + 'FROM execution_jobs j '
        + 'JOIN external_identities e ON e.identity_key = j.target_identity_key '
        + 'JOIN intent_attempts a ON a.job_id = j.job_id '
        + 'LEFT JOIN attempt_resolutions r ON r.attempt_id = a.attempt_id '
        + "WHERE e.binding_key = ? AND j.job_id LIKE 'listing-create-job:%' "
        + 'AND r.resolution_id IS NULL '
        + 'ORDER BY j.reserved_at_utc DESC LIMIT 1',
      ).get(`ebay-inventory-sku:${input.sku}`) as Record<string, unknown> | undefined;
      if (!row) return null;
      const { jobId, attemptId, intentKey, evidenceDigest } = row;
      if (typeof jobId !== 'string' || !SAFE_ID.test(jobId)
        || typeof attemptId !== 'string' || !SAFE_ID.test(attemptId)
        || typeof intentKey !== 'string' || !SHA256.test(intentKey)
        || typeof evidenceDigest !== 'string' || !SHA256.test(evidenceDigest)) {
        return unavailable();
      }
      return Object.freeze({
        jobId, attemptId, intentKey, evidenceDigest,
        ...(input.strict && typeof row.dispatchedAtUtc === 'string' ? { dispatchedAtUtc: row.dispatchedAtUtc } : {}),
        ...(input.strict && typeof row.reservedAtUtc === 'string' ? { reservedAtUtc: row.reservedAtUtc } : {}),
      });
    } finally {
      database.close();
    }
  } catch {
    return unavailable();
  }
}

/**
 * READ-ONLY lookup for a recovery ceremony that already removed provider
 * residue but has not yet observed the clean catalog state. Retrying the
 * original recovery write would violate its single-use intent; callers use
 * these exact identifiers only with the zero-provider-write
 * `recover-reconcile` ceremony.
 */
export function findUnresolvedListingCreateRecoveryReadOnly(input: {
  databasePath: string;
  sku: string;
}): UnresolvedListingCreateRecoveryProjection | null {
  const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
  if (
    typeof input.databasePath !== 'string'
    || input.databasePath.length === 0
    || input.databasePath.startsWith('file:')
    || input.databasePath === ':memory:'
    || !path.isAbsolute(input.databasePath)
    || path.resolve(input.databasePath) !== input.databasePath
    || typeof input.sku !== 'string'
    || input.sku.length === 0
    || input.sku.length > 128
  ) {
    return null;
  }
  try {
    const database = new Database(input.databasePath, { readonly: true, fileMustExist: true });
    try {
      const row = database.prepare(
        'SELECT j.job_id AS recoveryJobId, a.attempt_id AS recoveryAttemptId '
        + 'FROM execution_jobs j '
        + 'JOIN external_identities e ON e.identity_key = j.target_identity_key '
        + 'JOIN intent_attempts a ON a.job_id = j.job_id '
        + 'LEFT JOIN attempt_resolutions r ON r.attempt_id = a.attempt_id '
        + "WHERE e.binding_key = ? AND j.job_id LIKE 'listing-create-recovery-job:%' "
        + 'AND r.resolution_id IS NULL '
        + 'ORDER BY j.reserved_at_utc DESC LIMIT 1',
      ).get(`ebay-inventory-sku:${input.sku}`) as Record<string, unknown> | undefined;
      if (!row) return null;
      const { recoveryJobId, recoveryAttemptId } = row;
      if (typeof recoveryJobId !== 'string' || !SAFE_ID.test(recoveryJobId)
        || typeof recoveryAttemptId !== 'string' || !SAFE_ID.test(recoveryAttemptId)) {
        return null;
      }
      return Object.freeze({ recoveryJobId, recoveryAttemptId });
    } finally {
      database.close();
    }
  } catch {
    return null;
  }
}

// The signed-in warning may distinguish these failure classes. Never project
// arbitrary exception text, provider fields or approval evidence.
const CREATE_CHECK_CODES = [
  'CREATE_SPECIFICS_MISMATCH', 'CREATE_SPECIFICS_UNVERIFIED', 'CREATE_DESCRIPTION_MISMATCH',
  'CREATE_STATE_UNVERIFIED', 'CREATE_OFFER_UNPUBLISHED', 'CREATED_STATE_NOT_YET_OBSERVED',
] as const;

export type IncidentLedgerSignals = Readonly<{
  /**
   * The oldest eBay order observation with no resolution. The poll cursor
   * is strictly ordered, so ONE stuck order freezes every order behind it
   * (L77) — this is the single highest-severity signal in the system.
   */
  oldestUnresolvedOrder: {
    orderId: string;
    observedAtUtc: string;
    sourceCreatedMs?: number;
    fifthLatestIntentMs?: number | null;
  } | null;
  /** Unresolved listing-create jobs (no attempt resolution yet). */
  unresolvedCreates: ReadonlyArray<{
    sku: string; jobId: string; reservedAtUtc: string;
    latestCode?: typeof CREATE_CHECK_CODES[number];
  }>;
  /** Unresolved fulfillment (tracking push) jobs — a buyer is waiting. */
  unresolvedFulfillments: ReadonlyArray<{ subject: string; reservedAtUtc: string }>;
  /**
   * SKUs whose recent inventory dispatches keep closing confirmed_missing —
   * the L75 signature of a provider-rejected sell-out end. Grouped since
   * `sinceUtc`, only groups of three or more.
   */
  repeatedEndFailures: ReadonlyArray<{ sku: string; count: number; lastAtUtc: string }>;
  /** Same signature on the PRICE path (L87): eBay refusing price revises. */
  repeatedPriceFailures: ReadonlyArray<{ sku: string; count: number; lastAtUtc: string }>;
}>;

/**
 * READ-ONLY incident signals for the watchdog (L75): the ledger records
 * every failure truthfully; this surfaces the shapes that demand a human.
 * Same database-path discipline as the other read-only projections.
 */
export function readIncidentLedgerSignalsReadOnly(input: {
  databasePath: string;
  sinceUtc: string;
}): IncidentLedgerSignals | null {
  if (
    typeof input.databasePath !== 'string'
    || input.databasePath.length === 0
    || input.databasePath.startsWith('file:')
    || input.databasePath === ':memory:'
    || !path.isAbsolute(input.databasePath)
    || path.resolve(input.databasePath) !== input.databasePath
    || typeof input.sinceUtc !== 'string'
    || Number.isNaN(Date.parse(input.sinceUtc))
  ) {
    return null;
  }
  try {
    const database = new Database(input.databasePath, { readonly: true, fileMustExist: true });
    try {
      // A SKU can be reused. Bind the check to the same approved manifest
      // and dispatch window. Rank before reading exceptions so a later
      // unknown or clean result cannot revive a superseded diagnosis.
      const unresolved = database.prepare(`
        WITH pending AS (
          SELECT e.binding_key AS binding, j.job_id AS jobId, j.reserved_at_utc AS reservedAtUtc,
                 j.scope_key, j.target_identity_key, j.approval_evidence_digest, a.recorded_epoch_ms
          FROM execution_jobs j
          JOIN external_identities e ON e.identity_key = j.target_identity_key
          JOIN intent_attempts a ON a.job_id = j.job_id
          LEFT JOIN attempt_resolutions r ON r.attempt_id = a.attempt_id
          WHERE j.job_id LIKE 'listing-create-job:%' AND j.responsibility = 'listingCreate'
            AND r.resolution_id IS NULL
          ORDER BY j.reserved_at_utc DESC LIMIT 20
        ), checks AS (
          SELECT p.jobId, run.run_id, run.result_digest,
                 ROW_NUMBER() OVER (PARTITION BY p.jobId ORDER BY run.completed_epoch_ms DESC, run.rowid DESC) AS rank
          FROM pending p JOIN reconciliation_runs run
            ON run.scope_key = p.scope_key AND run.target_identity_key = p.target_identity_key
           AND run.responsibility = 'listingCreate' AND run.mode = 'production_canary'
           AND run.source_snapshot_digest = p.approval_evidence_digest
           AND run.started_epoch_ms >= p.recorded_epoch_ms AND run.completed_epoch_ms <= ?
           AND run.status = 'passed' AND run.external_writes_observed = 0
        )
        SELECT p.binding, p.jobId, p.reservedAtUtc, CASE WHEN COUNT(x.code) = 1 THEN MAX(x.code) END AS code
        FROM pending p LEFT JOIN checks c ON c.jobId = p.jobId AND c.rank = 1
        LEFT JOIN reconciliation_exceptions x ON x.run_id = c.run_id
          AND x.subject_identity_key = p.target_identity_key AND x.details_digest = c.result_digest
        GROUP BY p.jobId ORDER BY p.reservedAtUtc DESC
      `).all(Date.now()) as Array<{ binding: string; jobId: string; reservedAtUtc: string; code: unknown }>;
      const rejectionGroups = (responsibility: string) => database.prepare(
        'SELECT e.binding_key AS binding, COUNT(*) AS count, MAX(j.reserved_at_utc) AS lastAtUtc '
        + 'FROM execution_jobs j '
        + 'JOIN external_identities e ON e.identity_key = j.target_identity_key '
        + 'JOIN intent_attempts a ON a.job_id = j.job_id '
        + 'JOIN attempt_resolutions r ON r.attempt_id = a.attempt_id '
        + "WHERE j.responsibility = ? AND r.resolution = 'confirmed_missing' "
        + 'AND j.reserved_at_utc > ? '
        + 'GROUP BY e.binding_key HAVING COUNT(*) >= 3 '
        + 'ORDER BY lastAtUtc DESC LIMIT 20',
      ).all(responsibility, input.sinceUtc) as Array<{ binding: string; count: number; lastAtUtc: string }>;
      const failures = rejectionGroups('inventory');
      const priceFailures = rejectionGroups('price');
      const sku = (binding: string): string => binding.replace(/^ebay-inventory-sku:/, '')
        .replace(/^ebay-listing:/, 'listing ');
      const unresolvedFulfillments = database.prepare(
        'SELECT e.binding_key AS binding, MAX(j.reserved_at_utc) AS reservedAtUtc '
        + 'FROM execution_jobs j '
        + 'JOIN external_identities e ON e.identity_key = j.target_identity_key '
        + 'JOIN intent_attempts a ON a.job_id = j.job_id '
        + 'LEFT JOIN attempt_resolutions r ON r.attempt_id = a.attempt_id '
        + "WHERE j.responsibility = 'fulfillment' AND r.resolution_id IS NULL "
        + 'GROUP BY e.binding_key ORDER BY reservedAtUtc ASC LIMIT 10',
      ).all() as Array<{ binding: string; reservedAtUtc: string }>;
      const stuckOrder = database.prepare(
        `SELECT o.observation_id AS observationId, o.observed_at_utc AS observedAtUtc,
           o.source_created_epoch_ms AS sourceCreatedMs,
           (SELECT i.created_epoch_ms FROM idempotency_intents i
            WHERE i.scope_key = o.scope_key AND i.action = 'import_shopify_order'
            ORDER BY i.created_epoch_ms DESC LIMIT 1 OFFSET 4) AS fifthLatestIntentMs
         FROM order_observations o
         LEFT JOIN order_observation_resolutions r ON r.observation_id = o.observation_id
         WHERE r.observation_id IS NULL
         ORDER BY o.observed_at_utc, o.source_created_epoch_ms, o.observation_id LIMIT 1`,
      ).get() as {
        observationId: string; observedAtUtc: string; sourceCreatedMs: number; fifthLatestIntentMs: number | null;
      } | undefined;
      return Object.freeze({
        oldestUnresolvedOrder: stuckOrder === undefined ? null : Object.freeze({
          orderId: stuckOrder.observationId.replace(/^observation:/, ''),
          observedAtUtc: stuckOrder.observedAtUtc,
          sourceCreatedMs: stuckOrder.sourceCreatedMs,
          fifthLatestIntentMs: stuckOrder.fifthLatestIntentMs,
        }),
        unresolvedCreates: unresolved.map((row) => {
          const latestCode = CREATE_CHECK_CODES.find((code) => code === row.code);
          return Object.freeze({
            sku: sku(row.binding), jobId: row.jobId, reservedAtUtc: row.reservedAtUtc,
            ...(latestCode ? { latestCode } : {}),
          });
        }),
        unresolvedFulfillments: unresolvedFulfillments.map((row) => Object.freeze({
          subject: sku(row.binding), reservedAtUtc: row.reservedAtUtc,
        })),
        repeatedEndFailures: failures.map((row) => Object.freeze({
          sku: sku(row.binding), count: row.count, lastAtUtc: row.lastAtUtc,
        })),
        repeatedPriceFailures: priceFailures.map((row) => Object.freeze({
          sku: sku(row.binding), count: row.count, lastAtUtc: row.lastAtUtc,
        })),
      });
    } finally {
      database.close();
    }
  } catch {
    return null;
  }
}
