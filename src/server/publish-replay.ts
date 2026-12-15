import { findUnresolvedListingCreateFromArgv } from './migration-state-reader.js';
import { substituteArgv, type StepRunner } from './order-import-trigger.js';

// Use the same observation window for the startup sweep and a replay check.
export const UNRESOLVED_CREATE_STUCK_MS = 60 * 60_000;

/** At most this many open creates for one SKU are re-checked per replay. */
const MAX_OPEN_CREATES_CHECKED = 5;

const UNAVAILABLE = 'The previous attempt could not be verified. Publishing stopped to avoid a duplicate listing.';

/**
 * Incident #289: every non-terminal outcome used to collapse into one
 * "still unconfirmed, wait" text, even the ones waiting can never clear.
 * Each reason now names its cause with a code (the watchdog groups by the
 * first code), and only the propagation window promises a re-check.
 */
const NOT_ARMED = 'The previous publish is still open and the zero-write eBay re-check is not configured '
  + '(PRIOR_CREATE_RECHECK_NOT_ARMED: PUBLISH_RECONCILE_ARGV must run `reconcile --action create`). '
  + 'Publishing stopped to avoid a duplicate listing.';
const STILL_OPEN = 'The previous publish was re-checked but the ledger still shows it open '
  + '(PRIOR_CREATE_STILL_OPEN). Publishing stopped to avoid a duplicate listing.';

function windowReason(recheckAfterMs: number): string {
  const at = new Date(recheckAfterMs).toISOString().slice(11, 16);
  return 'The previous publish is under an hour old and eBay may not show it yet '
    + `(PRIOR_CREATE_CONFIRMING). It is re-checked automatically on the next run after ${at} UTC.`;
}

function unresolvedReason(code: string, absenceArmed: boolean): string {
  if (code === 'CREATED_STATE_NOT_YET_OBSERVED' && !absenceArmed) {
    return 'eBay shows nothing from the previous publish, but closing it as missing is not armed '
      + '(PRIOR_CREATE_ABSENCE_NOT_ARMED: CREATED_STATE_NOT_YET_OBSERVED; PUBLISH_RECONCILE_ARGV has no '
      + '--accept-absent). Publishing stopped to avoid a duplicate listing.';
  }
  return `eBay could not confirm the previous publish yet (PRIOR_CREATE_UNRESOLVED: ${code}) `
    + '— the next run re-checks it.';
}

function supersededReason(code: string): string {
  return 'An earlier publish attempt for this SKU used an older version of the draft and is still open '
    + `(PRIOR_CREATE_DRAFT_SUPERSEDED: ${code}). The re-check can only verify the latest draft version, `
    + 'so publishing stopped to avoid a duplicate listing.';
}

/** The reconcile CLI refuses a job whose approval no longer matches the latest draft revision. */
const SUPERSEDED_CODES: ReadonlySet<string> = new Set([
  'CREATE_INTENT_NOT_FOUND', 'CREATE_DRAFT_REVISION_MISMATCH',
]);

/** `reconcile --action create` in any argv layout (`--action=create` too). */
export function isCreateReconcileArgv(argv: readonly string[] | null | undefined): argv is readonly string[] {
  if (!argv || !argv.includes('reconcile')) return false;
  const index = argv.indexOf('--action');
  return (index >= 0 && argv[index + 1] === 'create') || argv.includes('--action=create');
}

export type PriorCreateCheck = Readonly<{
  /** Why a new revision must not be prepared; null permits one. */
  reason: string | null;
  /**
   * Set only when the earliest blocker is the propagation window: the epoch
   * ms after which a re-check can close the attempt. Nothing else waits out.
   */
  recheckAfterMs: number | null;
}>;

/**
 * Only for CREATE_INTENT_ALREADY_RECORDED, after the CLI's fresh target check.
 * A null reason permits preparing another revision, never another dispatch of
 * this one. Keep this separate from recovery, which can delete eBay artifacts.
 *
 * Every open create for the SKU is re-checked newest first (incident #289):
 * closing the newest and then reporting "wait" for the next one left the
 * item blocked with nothing scheduled to look at it again.
 */
export async function checkPriorCreate(input: Readonly<{
  catalogId: string;
  sku: string;
  revisionDigest: string;
  dispatchArgv: readonly string[];
  reconcileArgv: readonly string[] | null;
  runStep: StepRunner;
  lookup?: (sku: string) => ReturnType<typeof findUnresolvedListingCreateFromArgv>;
  now?: () => number;
}>): Promise<PriorCreateCheck> {
  const { catalogId, sku, revisionDigest, reconcileArgv: argv } = input;
  const now = input.now ?? Date.now;
  const lookup = input.lookup ?? ((target: string) =>
    findUnresolvedListingCreateFromArgv(input.dispatchArgv, target, true));
  const blocked = (reason: string): PriorCreateCheck => ({ reason, recheckAfterMs: null });
  try {
    const closed = new Set<string>();
    for (let checked = 0; checked < MAX_OPEN_CREATES_CHECKED; checked += 1) {
      const open = lookup(sku);
      if (open === null) return { reason: null, recheckAfterMs: null };
      // The ledger still returns an attempt this check already closed.
      if (closed.has(open.jobId)) return blocked(STILL_OPEN);
      if (!isCreateReconcileArgv(argv)) return blocked(NOT_ARMED);
      // Never add absent-state authority. If already armed, respect the
      // propagation window even for a manual click immediately after a failure.
      const absenceArmed = argv.includes('--accept-absent');
      if (absenceArmed) {
        const reservedMs = Date.parse(open.reservedAtUtc ?? '');
        if (!Number.isFinite(reservedMs)) return blocked(UNAVAILABLE);
        const recheckAfterMs = reservedMs + UNRESOLVED_CREATE_STUCK_MS;
        if (now() < recheckAfterMs) return { reason: windowReason(recheckAfterMs), recheckAfterMs };
      }
      const { jobId, attemptId } = open;
      const { json } = await input.runStep(substituteArgv(argv, {
        catalogId, sku, revisionDigest, jobId, attemptId,
      }));
      if (json?.command === 'reconcile' && json.status === 'denied'
        && typeof json.code === 'string' && SUPERSEDED_CODES.has(json.code)) {
        return blocked(supersededReason(json.code));
      }
      if (json?.command !== 'reconcile' || json.action !== 'create'
        || json.jobId !== jobId || json.attemptId !== attemptId || json.externalWritesPerformed !== 0) {
        return blocked(UNAVAILABLE);
      }
      if (json.status === 'unresolved' && json.unresolvedCode === 'CREATE_OFFER_UNPUBLISHED') {
        return blocked('eBay still has an unpublished offer from the previous attempt. '
          + 'Check the listing for cleanup before publishing again.');
      }
      if (json.status === 'reconciled' && json.resolution === 'resolved_existing') {
        return blocked('The previous attempt was found on eBay. Refresh Listings to check its status.');
      }
      if (json.status === 'unresolved') {
        return blocked(unresolvedReason(
          typeof json.unresolvedCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(json.unresolvedCode)
            ? json.unresolvedCode : 'unknown',
          absenceArmed,
        ));
      }
      if (json.status !== 'reconciled' || json.resolution !== 'confirmed_missing'
        || json.effect !== 'created_state_absent' || json.listingId !== null || json.offerId !== null) {
        return blocked(UNAVAILABLE);
      }
      closed.add(jobId);
    }
    return lookup(sku) === null ? { reason: null, recheckAfterMs: null } : blocked(STILL_OPEN);
  } catch {
    return blocked(UNAVAILABLE);
  }
}

/** The reason only; see {@link checkPriorCreate}. */
export async function priorCreateBlocker(
  input: Parameters<typeof checkPriorCreate>[0],
): Promise<string | null> {
  return (await checkPriorCreate(input)).reason;
}
