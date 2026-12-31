import { createHash } from 'node:crypto';
import { findUnresolvedListingCreateFromArgv } from './migration-state-reader.js';
import { substituteArgv, type StepRunner } from './order-import-trigger.js';

export const UNRESOLVED_CREATE_STUCK_MS = 60 * 60_000;
const UNAVAILABLE = 'The previous attempt could not be verified. Publishing stopped to avoid a duplicate listing.';
const CHANGED = 'The previous attempt or draft changed. Review it again from Publish all ready.';
const RECENT = 'The previous attempt is less than an hour old. Wait for eBay to update, then use Publish all ready.';
const NOT_ARMED = 'Create verification is not configured. Check PUBLISH_RECONCILE_ARGV before retrying.';
const UNVERIFIED = 'eBay returned incomplete or conflicting information for this SKU. Check Seller Hub before retrying.';
const NEEDS_APPROVAL = 'eBay showed no listing. Choose Publish all ready to verify again and approve closing this attempt.';

type OpenCreate = NonNullable<ReturnType<typeof findUnresolvedListingCreateFromArgv>>;
type Target = Readonly<{ catalogId: string; sku: string; revisionDigest: string }>;
export type PriorApproval = Readonly<{ sku: string; approval: string }>;

// This fingerprint binds a signed-in operator's confirmation to the exact
// attempt and draft they reviewed. It grants no authentication or API access.
export function priorApproval(actor: string, target: Target, open: OpenCreate): string {
  return createHash('sha256').update(JSON.stringify([
    'verify-missing-create-v1', actor, target.catalogId, target.sku, target.revisionDigest,
    open.jobId, open.attemptId, open.intentKey, open.evidenceDigest,
  ])).digest('hex');
}

export function observationWindowPassed(open: OpenCreate): boolean {
  const since = Date.parse(open.dispatchedAtUtc ?? open.reservedAtUtc ?? '');
  return Number.isFinite(since) && Date.now() - since >= UNRESOLVED_CREATE_STUCK_MS;
}

function createCheck(argv: readonly string[]): boolean {
  // The operator's Node argv can include interpreter flags before the entry point.
  const entry = argv.findIndex((arg) => !arg.startsWith('-'));
  return entry >= 0 && argv[entry + 1] === 'reconcile'
    && (argv.includes('--action=create') || (argv.includes('--action') && argv[argv.indexOf('--action') + 1] === 'create'));
}

/** An unattended check may only observe an existing create. The CLI must
 * receive the selected job, attempt and saved revision, never a fixed target
 * in a stale argv template or an operator's absence approval. */
export function createObservationTemplate(argv: readonly string[] | null): readonly string[] | null {
  if (!argv || !createCheck(argv)) return null;
  const probe = argv.filter((arg) => arg !== '--accept-absent');
  const exact = (flag: string, value: string) => {
    const options = probe.filter((arg) => arg === flag || arg.startsWith(flag + '='));
    return options.length === 1 && (options[0] === flag + '=' + value
      || (options[0] === flag && probe[probe.indexOf(flag) + 1] === value));
  };
  return exact('--action', 'create') && exact('--sku', '{sku}') && exact('--catalog-id', '{catalogId}')
    && exact('--revision-digest', '{revisionDigest}') && exact('--job-id', '{jobId}')
    && exact('--attempt-id', '{attemptId}') && !probe.some((arg) => arg.startsWith('--accept-absent'))
    ? probe : null;
}

export function matchesCreateCheck(
  json: Record<string, unknown> | null, jobId: string, attemptId: string,
): json is Record<string, unknown> & { command: 'reconcile' } {
  return json?.command === 'reconcile' && json.action === 'create'
    && json.jobId === jobId && json.attemptId === attemptId && json.externalWritesPerformed === 0;
}

/** Only a closed attempt permits preparing another revision. Never run cleanup here. */
export async function priorCreateBlocker(input: Target & Readonly<{
  dispatchArgv: readonly string[];
  reconcileArgv: readonly string[] | null;
  runStep: StepRunner;
  lookup?: (sku: string) => OpenCreate | null;
  confirmation?: { actor: string; approval: string; pause: () => Promise<void> };
}>): Promise<string | null> {
  const { catalogId, sku, revisionDigest, reconcileArgv: argv, confirmation } = input;
  const lookup = input.lookup ?? ((target: string) =>
    findUnresolvedListingCreateFromArgv(input.dispatchArgv, target, true));
  try {
    const open = lookup(sku);
    if (open === null) return confirmation ? CHANGED : null;
    if (!argv || !createCheck(argv)) return NOT_ARMED;
    if (confirmation && priorApproval(confirmation.actor, input, open) !== confirmation.approval) return CHANGED;
    const aged = observationWindowPassed(open);
    if (!aged && (confirmation || argv.includes('--accept-absent'))) return RECENT;
    const { jobId, attemptId } = open;
    const args = substituteArgv(argv, { catalogId, sku, revisionDigest, jobId, attemptId });
    // A confirmed batch always starts with a non-terminal probe. The flag
    // belongs to one exact follow-up, never to a shared template or schedule.
    const probe = confirmation ? args.filter((arg) => arg !== '--accept-absent') : args;
    let firstRun: string | undefined;
    for (let pass = 0; pass < 2; pass += 1) {
      const { json } = await input.runStep(pass === 0 ? probe : [...probe, '--accept-absent']);
      if (!matchesCreateCheck(json, jobId, attemptId)) {
        if (json?.status === 'denied' && json.code === 'CREATE_INTENT_NOT_FOUND') {
          return 'This draft no longer matches the original publish attempt. Check its revision and description template.';
        }
        return UNAVAILABLE;
      }
      if (confirmation) {
        if (typeof json.reconciliationRunId !== 'string' || json.reconciliationRunId.length === 0
          || json.reconciliationRunId === firstRun) return UNAVAILABLE;
        firstRun = json.reconciliationRunId;
      }
      if (json.status === 'unresolved' && json.unresolvedCode === 'CREATE_OFFER_UNPUBLISHED') {
        return 'eBay still has an unpublished offer from the previous attempt. Check the listing for cleanup before publishing again.';
      }
      if (json.status === 'reconciled' && json.resolution === 'resolved_existing') {
        return 'The previous attempt was found on eBay. Refresh Listings to check its status.';
      }
      if (json.effect !== 'created_state_absent' || json.listingId !== null || json.offerId !== null) return UNVERIFIED;
      if (json.status === 'reconciled' && json.resolution === 'confirmed_missing') {
        if (confirmation && (pass === 0 || json.unresolvedCode !== null)) return UNAVAILABLE;
        return lookup(sku) === null ? null : 'Another publish attempt for this SKU still needs verification.';
      }
      // CREATE_STATE_UNVERIFIED and artifact captures must never qualify,
      // even if the CLI reports the same effect label and null identifiers.
      if (pass !== 0 || json.status !== 'unresolved' || json.resolution !== null
        || json.unresolvedCode !== 'CREATED_STATE_NOT_YET_OBSERVED') return UNVERIFIED;
      if (!aged) return RECENT;
      if (!confirmation) return NEEDS_APPROVAL;
      await confirmation.pause();
      const current = lookup(sku);
      if (!current || !observationWindowPassed(current)
        || priorApproval(confirmation.actor, input, current) !== confirmation.approval) return CHANGED;
    }
    return UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}
