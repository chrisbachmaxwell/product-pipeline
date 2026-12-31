import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPublishAllStatus, initPublishAllSchedule, releasePublishLock, requestPublishAllStop, startPublishAllRun, tryAcquirePublishLock,
  type PublishAllDependencies,
} from './publish-all.js';

const PROBE = ['dist/listing-lifecycle-admin/index.js', 'reconcile', '--action', 'create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--migration-store', '/tmp/unused.sqlite',
  '--revision-digest', '{revisionDigest}', '--description-template', 'ucg-branded-v2',
  '--job-id', '{jobId}', '--attempt-id', '{attemptId}', '--accept-absent'];
const REVISION = `sha256:${'e'.repeat(64)}`;
const OPEN = {
  jobId: 'listing-create-job:1', attemptId: 'listing-create-attempt:1',
  evidenceDigest: REVISION, intentKey: REVISION, dispatchedAtUtc: '2025-01-01T00:00:00Z',
};

function active(sku = '2514A002-U457', id = 1) {
  return {
    id: `shopify-variant:gid://shopify/ProductVariant/${id}`,
    shopify: { sku, title: 'Canon lens', available: 1, productStatus: 'ACTIVE' }, lifecycleStatus: 'active', readyToList: false,
    audit: { verified: true },
    ebay: {
      sku, listingId: String(147000000000 + id), offerId: String(490000000 + id),
      activeMatchCount: 1, inventoryItemCount: 1, offerCount: 1, unpublishedArtifactCount: 0,
    },
  };
}

function harness(rows = [active()]) {
  const runStep = vi.fn(async (_argv: readonly string[]) => ({
    json: {
      command: 'reconcile', status: 'unresolved', action: 'create', externalWritesPerformed: 0,
      jobId: OPEN.jobId, attemptId: OPEN.attemptId, resolution: null, unresolvedCode: 'CREATE_OFFER_UNPUBLISHED',
    },
  }));
  const dependencies = {
    getSnapshot: vi.fn(async () => ({ rows })),
    refreshSnapshot: vi.fn(async () => ({ rows })),
    agingUnresolvedCreateSkus: () => new Set(rows.map((row) => row.shopify.sku)),
    latestRevisionDigest: () => REVISION,
    findUnresolvedCreate: () => OPEN,
    findUnresolvedRecovery: vi.fn(() => null),
    draftService: { get: vi.fn(), save: vi.fn() },
    sleep: vi.fn(async () => undefined),
    runStep,
  } satisfies PublishAllDependencies;
  return dependencies;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('PUBLISH_ALL_INTERVAL_MINUTES', '300');
  vi.stubEnv('PUBLISH_PREFLIGHT_ARGV', JSON.stringify(['cli.js', 'preflight-create']));
  vi.stubEnv('PUBLISH_DISPATCH_ARGV', JSON.stringify(['cli.js', 'dispatch-create']));
  vi.stubEnv('PUBLISH_RECONCILE_ARGV', JSON.stringify(PROBE));
  vi.stubEnv('PUBLISH_RECOVER_ARGV', JSON.stringify(['cli.js', 'recover-create']));
  vi.stubEnv('PUBLISH_RECOVER_RECONCILE_ARGV', JSON.stringify(['cli.js', 'recover-reconcile']));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  releasePublishLock();
});

describe('existing live listing checks', () => {
  it.each([false, true])('hands a startup read to one manual batch with no overlap (stop %s)', async stop => {
    const h = harness([active(), active('SECOND', 2)]);
    const batch = harness([]);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    h.runStep.mockImplementationOnce(async () => {
      await gate;
      throw new Error('probe unavailable');
    });
    initPublishAllSchedule(h);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(startPublishAllRun('schedule', batch).started).toBe(false);
    const manual = startPublishAllRun('shopify-user:123', batch);
    expect(manual.started).toBe(true);
    const current = getPublishAllStatus();
    expect(current).toMatchObject({ state: 'running', currentStep: expect.stringContaining('Waiting'), currentSku: null });
    expect(startPublishAllRun('shopify-user:234', batch).started).toBe(false);
    if (stop) expect(requestPublishAllStop(current.startedAtUtc!)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(batch.getSnapshot).not.toHaveBeenCalled();
    expect(tryAcquirePublishLock()).toBe(false);
    finish();
    await manual.run;
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
    expect(batch.getSnapshot).toHaveBeenCalledTimes(stop ? 0 : 1);
    expect(getPublishAllStatus().state).toBe(stop ? 'stopped' : 'finished');
    expect(tryAcquirePublishLock()).toBe(true);
  });

  it('checks aged attempts once after startup without starting a batch or needing recovery authority', async () => {
    vi.stubEnv('PUBLISH_RECOVER_ARGV', undefined);
    vi.stubEnv('PUBLISH_RECOVER_RECONCILE_ARGV', undefined);
    const h = harness([active(), { ...active('READY', 2), readyToList: true, lifecycleStatus: 'not_listed' }]);
    const before = getPublishAllStatus();
    initPublishAllSchedule(h);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(h.runStep.mock.calls).toEqual([[[
      PROBE[0], 'reconcile', '--action', 'create', '--catalog-id', active().id, '--sku', active().shopify.sku,
      '--migration-store', '/tmp/unused.sqlite', '--revision-digest', REVISION, '--description-template', 'ucg-branded-v2',
      '--job-id', OPEN.jobId, '--attempt-id', OPEN.attemptId,
    ]]]);
    expect(h.draftService.save).not.toHaveBeenCalled();
    expect(h.refreshSnapshot).not.toHaveBeenCalled();
    expect(getPublishAllStatus()).toEqual(before);
    expect(tryAcquirePublishLock()).toBe(true);
  });

  it('does no catalog work when idle, unarmed or busy, or with the wrong command or target', async () => {
    const h = harness();
    const start = async (deps: PublishAllDependencies) => {
      initPublishAllSchedule(deps);
      await vi.advanceTimersByTimeAsync(60_000);
    };
    await start({ ...h, agingUnresolvedCreateSkus: () => new Set() });
    vi.stubEnv('PUBLISH_ALL_INTERVAL_MINUTES', '0');
    await start(h);
    vi.stubEnv('PUBLISH_ALL_INTERVAL_MINUTES', '300');
    for (const argv of [
      PROBE.map(arg => arg === 'reconcile' ? 'dispatch-create' : arg),
      PROBE.map(arg => arg === '{attemptId}' ? 'wrong-id' : arg),
      [...PROBE, '--action=end'],
    ]) {
      vi.stubEnv('PUBLISH_RECONCILE_ARGV', JSON.stringify(argv));
      await start(h);
    }
    vi.stubEnv('PUBLISH_RECONCILE_ARGV', JSON.stringify(PROBE));
    expect(tryAcquirePublishLock()).toBe(true);
    await start(h);
    expect(tryAcquirePublishLock()).toBe(false);
    expect(h.getSnapshot).not.toHaveBeenCalled();
    expect(h.runStep).not.toHaveBeenCalled();
  });

  it('yields to a publish between startup checks, even if a read failed', async () => {
    const h = harness([active(), active('SECOND', 2)]);
    h.runStep.mockRejectedValueOnce(new Error('unreadable'));
    h.sleep.mockImplementationOnce(async () => { expect(tryAcquirePublishLock()).toBe(true); });
    initPublishAllSchedule(h);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(h.sleep).toHaveBeenCalledTimes(1);
    expect(tryAcquirePublishLock()).toBe(false);
  });

  it('never passes active or ambiguous listings to cleanup, even after an artifact response', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => active(`TEST-${index}`, index + 1));
    rows[0].ebay.activeMatchCount = 2;
    rows[1].audit.verified = false;
    const h = harness(rows);
    await startPublishAllRun('operator', h).run;
    expect(h.runStep).not.toHaveBeenCalled();
    await startPublishAllRun('schedule', h).run;
    const commands = h.runStep.mock.calls.map(([argv]) => argv);
    expect(commands).toHaveLength(10);
    expect(commands.every(argv => argv[1] === 'reconcile' && !argv.includes('--accept-absent'))).toBe(true);
    expect(commands[0]).toContain('TEST-2');
    expect(h.findUnresolvedRecovery).not.toHaveBeenCalled();
    expect(h.refreshSnapshot).not.toHaveBeenCalled();
    expect(h.draftService.save).not.toHaveBeenCalled();
  });

  it('skips an archived or out-of-stock Shopify item even when a stale listing still appears active', async () => {
    const archived = active('OLD-1');
    archived.shopify.productStatus = 'ARCHIVED';
    const empty = active('OUT-2', 2);
    empty.shopify.available = 0;
    const h = harness([archived, empty]);
    initPublishAllSchedule(h);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.runStep).not.toHaveBeenCalled();
  });

  it('bounds startup work and checks the exact attempt age and draft again', async () => {
    const h = harness(Array.from({ length: 15 }, (_, index) => active(`TEST-${index}`, index + 1)));
    initPublishAllSchedule({
      ...h, findUnresolvedCreate: sku => sku === 'TEST-0' ? { ...OPEN, dispatchedAtUtc: new Date().toISOString() } : OPEN,
      latestRevisionDigest: id => id.endsWith('/2') ? null : REVISION,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.runStep).toHaveBeenCalledTimes(10);
    expect(h.runStep.mock.calls[0][0]).toContain('TEST-2');
  });

  it.each([false, true])('uses the latest matching readback without replaying the publish (verified %s)', async verified => {
    const { shopify, id } = active();
    const calls: string[] = [];
    const receipt = { listingId: '123456789012', offerId: '490000001', jobId: OPEN.jobId, attemptId: OPEN.attemptId };
    const check = {
      ...receipt, command: 'reconcile', action: 'create', externalWritesPerformed: 0, status: 'unresolved',
      unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', specificsStatus: 'mismatch', resolution: null,
      specificsDifferences: [{ field: 'MPN', source: 'inventory', reason: 'different' }],
    };
    const success = {
      ...receipt, command: 'reconcile', action: 'create', externalWritesPerformed: 0,
      status: 'reconciled', resolution: 'resolved_existing', specificsStatus: 'verified',
    };
    const h = harness();
    h.draftService.get.mockResolvedValue({
      revision: { revisionDigest: REVISION }, base: { sourceDigest: REVISION, ebayDigest: REVISION },
      sections: {
        listing: { title: { draft: null }, category: { draft: null, shopify: '3323' },
          conditionDescription: { draft: null, shopify: null } },
        content: { itemSpecifics: { draft: JSON.stringify({ Brand: ['Canon'] }), shopify: null } },
      },
    });
    await startPublishAllRun('operator', {
      ...h, getSnapshot: async () => ({ rows: [{ shopify, id, readyToList: true }] }),
      getCategoryAspects: async () => ({ available: true, aspects: [{ name: 'Brand', required: true }] }),
      findUnresolvedCreate: () => null,
      runStep: async (argv) => {
        calls.push(argv[1]);
        if (argv[1] === 'preflight-create') return { json: { status: 'preview', manifestDigest: REVISION } };
        if (argv[1] === 'dispatch-create') return { json: {
          ...receipt, status: 'dispatched-unresolved', specificsStatus: 'unverified', unresolvedCode: 'CREATE_STATE_UNVERIFIED',
        } };
        if (calls.length === 3) return { json: check };
        if (calls.length === 4 && verified) return { json: success };
        if (calls.length === 4) return { json: { ...success, attemptId: 'wrong' } };
        if (calls.length === 5) return { json: { ...success, externalWritesPerformed: 1 } };
        return { json: { ...success, offerId: '490000002' } };
      },
    }).run;
    expect(calls).toEqual(['preflight-create', 'dispatch-create', ...Array(verified ? 2 : 4).fill('reconcile')]);
    const item = getPublishAllStatus().items[0];
    expect(item).toMatchObject({ status: verified ? 'published' : 'failed', listingId: receipt.listingId });
    if (!verified) {
      expect(item.reason).toContain('Live on eBay. Check item specifics');
      expect(item.reason).toContain('MPN');
      expect(item.reason).toContain('Do not publish again');
    }
  });
});
