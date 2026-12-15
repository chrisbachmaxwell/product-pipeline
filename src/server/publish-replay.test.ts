import { describe, expect, it } from 'vitest';
import { checkPriorCreate, isCreateReconcileArgv, UNRESOLVED_CREATE_STUCK_MS } from './publish-replay.js';

/**
 * Incident #289: after #279/#288 deployed, Publish All skipped CAN70210-U762
 * and 2187-U148 (the #278 SKUs) with "The previous publish is still
 * unconfirmed. Wait for verification before publishing again." That one text
 * covered five different states, and only one of them (the propagation
 * window) ever clears by waiting. Closing the newest open create and finding
 * another, a reconcile that stayed unresolved, and an unrecognized argv layout
 * all said "wait" forever, and nothing was scheduled to re-check the window.
 */

const SKU = 'CAN70210-U762';
const REVISION = `sha256:${'a'.repeat(64)}`;
const NOW = Date.parse('2026-12-15T16:58:00.000Z');
const OLD = '2026-12-09T20:00:00.000Z';
const STORE = ['--migration-store', '/tmp/unused-migration.sqlite'];
const RECONCILE = ['dist/listing-lifecycle-admin/index.js', 'reconcile', '--action', 'create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--job-id', '{jobId}', '--attempt-id', '{attemptId}',
  '--revision-digest', '{revisionDigest}', ...STORE];
const ARMED = [...RECONCILE, '--accept-absent'];

function job(n: number, reservedAtUtc = OLD) {
  return {
    jobId: `listing-create-job:${n}`, attemptId: `listing-create-attempt:${n}`,
    intentKey: `sha256:${String(n).repeat(64).slice(0, 64)}`, evidenceDigest: `sha256:${'d'.repeat(64)}`,
    reservedAtUtc,
  };
}

function missing(argv: readonly string[]) {
  return {
    command: 'reconcile', status: 'reconciled', action: 'create',
    jobId: argv[argv.indexOf('--job-id') + 1], attemptId: argv[argv.indexOf('--attempt-id') + 1],
    effect: 'created_state_absent', resolution: 'confirmed_missing', unresolvedCode: null,
    offerId: null, listingId: null, externalWritesPerformed: 0,
  };
}

function harness(open: Array<ReturnType<typeof job>>, reconcileArgv: readonly string[] | null,
  answer: (argv: readonly string[]) => Record<string, unknown> | null = missing) {
  const ledger = [...open];
  const steps: string[][] = [];
  return {
    steps,
    check: () => checkPriorCreate({
      catalogId: 'shopify-variant:gid://shopify/ProductVariant/1', sku: SKU, revisionDigest: REVISION,
      dispatchArgv: ['cli.js', 'dispatch-create', ...STORE], reconcileArgv,
      now: () => NOW,
      lookup: () => ledger[0] ?? null,
      runStep: async (argv) => {
        steps.push([...argv]);
        const json = answer(argv);
        if (json?.resolution === 'confirmed_missing') ledger.shift();
        return { json };
      },
    }),
  };
}

describe('prior create re-check before refreshing a used draft (incident #289)', () => {
  it('re-checks every open create for the SKU instead of waiting on the second one', async () => {
    const { check, steps } = harness([job(2), job(1)], ARMED);
    await expect(check()).resolves.toEqual({ reason: null, recheckAfterMs: null });
    expect(steps.map((argv) => argv[argv.indexOf('--job-id') + 1]))
      .toEqual(['listing-create-job:2', 'listing-create-job:1']);
    expect(steps.every((argv) => argv.includes(REVISION))).toBe(true);
  });

  it('names an open create from a superseded draft revision instead of saying wait', async () => {
    const { check } = harness([job(2), job(1)], ARMED, (argv) => argv.includes('listing-create-job:1')
      ? { command: 'reconcile', status: 'denied', code: 'CREATE_INTENT_NOT_FOUND' } : missing(argv));
    const result = await check();
    expect(result.reason).toContain('PRIOR_CREATE_DRAFT_SUPERSEDED: CREATE_INTENT_NOT_FOUND');
    expect(result.reason).not.toContain('Wait for verification');
    expect(result.recheckAfterMs).toBeNull();
  });

  it('says plainly when absence cannot be accepted because --accept-absent is not armed', async () => {
    const { check } = harness([job(1)], RECONCILE, (argv) => ({
      ...missing(argv), status: 'unresolved', resolution: null, unresolvedCode: 'CREATED_STATE_NOT_YET_OBSERVED',
    }));
    const result = await check();
    expect(result.reason).toContain('PRIOR_CREATE_ABSENCE_NOT_ARMED');
    expect(result.recheckAfterMs).toBeNull();
  });

  it('carries the reconcile code for any other unresolved outcome', async () => {
    const { check } = harness([job(1)], ARMED, (argv) => ({
      ...missing(argv), status: 'unresolved', resolution: null, unresolvedCode: 'CREATE_STATE_UNVERIFIED',
    }));
    expect((await check()).reason).toContain('PRIOR_CREATE_UNRESOLVED: CREATE_STATE_UNVERIFIED');
  });

  it('waits out the propagation window with a re-check time and runs nothing', async () => {
    const reserved = new Date(NOW - 10 * 60_000).toISOString();
    const { check, steps } = harness([job(1, reserved)], ARMED);
    const result = await check();
    expect(result.recheckAfterMs).toBe(Date.parse(reserved) + UNRESOLVED_CREATE_STUCK_MS);
    expect(result.reason).toContain('PRIOR_CREATE_CONFIRMING');
    expect(result.reason).toContain('17:48 UTC');
    expect(steps).toHaveLength(0);
  });

  it('reports a ledger that still returns an attempt it just closed', async () => {
    const steps: string[][] = [];
    const result = await checkPriorCreate({
      catalogId: 'c', sku: SKU, revisionDigest: REVISION, dispatchArgv: [], reconcileArgv: ARMED,
      now: () => NOW, lookup: () => job(1),
      runStep: async (argv) => { steps.push([...argv]); return { json: missing(argv) }; },
    });
    expect(result.reason).toContain('PRIOR_CREATE_STILL_OPEN');
    expect(steps).toHaveLength(1);
  });

  it('runs the zero-write re-check for every argv layout of reconcile --action create', async () => {
    for (const argv of [
      ['--enable-source-maps', 'dist/cli.js', 'reconcile', '--action', 'create', '--job-id', '{jobId}',
        '--attempt-id', '{attemptId}', '--accept-absent'],
      ['dist/cli.js', 'reconcile', '--action=create', '--job-id', '{jobId}', '--attempt-id', '{attemptId}',
        '--accept-absent'],
    ]) {
      const { check, steps } = harness([job(1)], argv);
      await expect(check()).resolves.toEqual({ reason: null, recheckAfterMs: null });
      expect(steps).toHaveLength(1);
    }
    expect(isCreateReconcileArgv(['cli.js', 'recover-reconcile', '--action', 'create'])).toBe(false);
    expect(isCreateReconcileArgv(['cli.js', 'reconcile', '--action', 'end'])).toBe(false);
    const { check } = harness([job(1)], ['cli.js', 'recover-reconcile']);
    expect((await check()).reason).toContain('PRIOR_CREATE_RECHECK_NOT_ARMED');
  });

  it('never closes anything on an unknown or contradictory reconcile answer', async () => {
    for (const answer of [
      () => null,
      (argv: readonly string[]) => ({ ...missing(argv), offerId: '123' }),
      (argv: readonly string[]) => ({ ...missing(argv), externalWritesPerformed: 1 }),
    ]) {
      const { check } = harness([job(1)], ARMED, answer);
      expect((await check()).reason).toContain('could not be verified');
    }
  });
});
