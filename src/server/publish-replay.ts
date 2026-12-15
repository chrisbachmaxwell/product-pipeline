import { findUnresolvedListingCreateFromArgv } from './migration-state-reader.js';
import { substituteArgv, type StepRunner } from './order-import-trigger.js';

// Use the same observation window for the startup sweep and a replay check.
export const UNRESOLVED_CREATE_STUCK_MS = 60 * 60_000;

const OPEN = 'The previous publish is still unconfirmed. Wait for verification before publishing again.';
const UNAVAILABLE = 'The previous attempt could not be verified. Publishing stopped to avoid a duplicate listing.';

/**
 * Only for CREATE_INTENT_ALREADY_RECORDED, after the CLI's fresh target check.
 * A null result permits preparing another revision, never another dispatch of
 * this one. Keep this separate from recovery, which can delete eBay artifacts.
 */
export async function priorCreateBlocker(input: Readonly<{
  catalogId: string;
  sku: string;
  revisionDigest: string;
  dispatchArgv: readonly string[];
  reconcileArgv: readonly string[] | null;
  runStep: StepRunner;
  lookup?: (sku: string) => ReturnType<typeof findUnresolvedListingCreateFromArgv>;
}>): Promise<string | null> {
  const { catalogId, sku, revisionDigest, reconcileArgv: argv } = input;
  const lookup = input.lookup ?? ((target: string) =>
    findUnresolvedListingCreateFromArgv(input.dispatchArgv, target, true));
  try {
    const open = lookup(sku);
    if (open === null) return null;
    if (!argv || argv[1] !== 'reconcile' || !argv.includes('--action')
      || argv[argv.indexOf('--action') + 1] !== 'create') return OPEN;
    // Never add absent-state authority. If already armed, respect the
    // propagation window even for a manual click immediately after a failure.
    if (argv.includes('--accept-absent')) {
      const age = Date.now() - Date.parse(open.reservedAtUtc ?? '');
      if (!Number.isFinite(age) || age < UNRESOLVED_CREATE_STUCK_MS) return OPEN;
    }
    const { jobId, attemptId } = open;
    const { json } = await input.runStep(substituteArgv(argv, {
      catalogId, sku, revisionDigest, jobId, attemptId,
    }));
    if (json?.command !== 'reconcile' || json.action !== 'create'
      || json.jobId !== jobId || json.attemptId !== attemptId || json.externalWritesPerformed !== 0) {
      return UNAVAILABLE;
    }
    if (json.status === 'unresolved' && json.unresolvedCode === 'CREATE_OFFER_UNPUBLISHED') {
      return 'eBay still has an unpublished offer from the previous attempt. Check the listing for cleanup before publishing again.';
    }
    if (json.status === 'reconciled' && json.resolution === 'resolved_existing') {
      return 'The previous attempt was found on eBay. Refresh Listings to check its status.';
    }
    if (json.status !== 'reconciled' || json.resolution !== 'confirmed_missing'
      || json.effect !== 'created_state_absent' || json.listingId !== null || json.offerId !== null
      || lookup(sku) !== null) return OPEN;
    return null;
  } catch {
    return UNAVAILABLE;
  }
}
