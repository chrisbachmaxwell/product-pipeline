import express, { type Request } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { writerQuarantineMiddleware } from '../../safety/writer-quarantine.js';
import type { ApiPrincipal } from '../middleware/auth.js';
import { listingDraftJsonParser, listingDraftJsonErrorHandler } from './listing-drafts.js';
import { createListingPublishAllRouter } from './listing-publish-all.js';
import { getPublishAllStatus, tryAcquirePublishLock, releasePublishLock } from '../publish-all.js';

const CATALOG_ID = 'shopify-variant:gid://shopify/ProductVariant/55484011184419';
const REVISION = `sha256:${'b'.repeat(64)}`;
const MANIFEST = `sha256:${'c'.repeat(64)}`;

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function principal(kind: ApiPrincipal['kind']): ApiPrincipal {
  return kind === 'shopify_session'
    ? { kind, actorId: 'shopify-user:123', subject: '123',
      shopifyStoreDomain: 'usedcameragear.myshopify.com' }
    : { kind, actorId: kind, subject: null, shopifyStoreDomain: null };
}

function harness(options: {
  kind: ApiPrincipal['kind'];
  session?: ApiPrincipal;
  beforeStep?: (command: string) => Promise<void>;
  pause?: (ms: number) => Promise<void>;
  armed?: boolean;
  review?: string[];
  changes?: boolean;
  preflightJson?: Record<string, unknown> | null;
  dispatchJson?: Record<string, unknown> | null;
  prior?: (sku: string) => typeof OPEN | null;
  skus?: string[];
  reconcile?: (accept: boolean, sku: string) => Record<string, unknown> | null;
}) {
  const calls: string[][] = [];
  const saves: string[] = [];
  const app = express();
  app.use((req, _res, next) => {
    (req as Request & { apiPrincipal?: ApiPrincipal }).apiPrincipal = options.session ?? principal(options.kind);
    next();
  });
  app.use('/api', writerQuarantineMiddleware);
  app.post('/api/listing-publish-all', listingDraftJsonParser);
  app.use(listingDraftJsonErrorHandler);
  app.use(createListingPublishAllRouter({
    armedCheck: () => options.armed !== false,
    getSnapshot: async () => ({ rows: (options.skus ?? ['2882A001-U002']).map((sku, index) => ({
      id: index ? CATALOG_ID + index : CATALOG_ID,
      readyToList: true,
      shopify: { sku, title: 'Camera Lens' },
    })) }),
    draftService: {
      get: async () => ({
        specificsReview: { review: options.review ?? [], modelId: null, notes: [], changed: options.changes ?? false },
        revision: { revisionDigest: REVISION },
        base: { sourceDigest: `sha256:${'d'.repeat(64)}`, ebayDigest: `sha256:${'e'.repeat(64)}` },
        sections: {
          listing: {
            title: { draft: null },
            category: { draft: null, shopify: '3323' },
            conditionDescription: { draft: null, shopify: null },
          },
          content: { itemSpecifics: { draft: JSON.stringify({ Brand: ['Canon'] }), shopify: null } },
        },
      }),
      save: async (_request, actor) => {
        saves.push(actor);
        return { revision: { revisionDigest: FRESH } };
      },
    },
    getCategoryAspects: async () => ({
      available: true,
      aspects: [{ name: 'Brand', required: true }],
    }),
    findUnresolvedCreate: options.prior ?? (() => null),
    agingUnresolvedCreateSkus: () => new Set(['2882A001-U002']),
    latestRevisionDigest: () => REVISION,
    runStep: async (argv) => {
      calls.push([...argv]);
      await options.beforeStep?.(argv[1]);
      if (argv[1] === 'reconcile') {
        return { json: options.reconcile?.(argv.includes('--accept-absent'), argv[argv.indexOf('--sku') + 1]!) ?? null };
      }
      if (argv[1] === 'preflight-create') {
        return { json: options.preflightJson ?? { status: 'preview', manifestDigest: MANIFEST } };
      }
      return { json: options.dispatchJson
        ?? { status: 'created-and-reconciled', specificsStatus: 'verified', listingId: '147000000001' } };
    },
    sleep: options.pause ?? (async () => undefined),
  }));
  return { app, calls, saves };
}

async function request(app: express.Express, method: 'GET' | 'POST', body?: unknown, query = '') {
  const base = await listen(app);
  const response = await fetch(`${base}/api/listing-publish-all${query}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}

async function waitForFinish(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (getPublishAllStatus().state !== 'running') return;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

const PREFLIGHT_ENV = JSON.stringify(['dist/listing-lifecycle-admin/index.js', 'preflight-create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}']);
const DISPATCH_ENV = JSON.stringify(['dist/listing-lifecycle-admin/index.js', 'dispatch-create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}',
  '--manifest-digest', '{manifestDigest}', '--migration-store', '/data/x']);

const FRESH = `sha256:${'f'.repeat(64)}`;
const OPEN = {
  jobId: 'listing-create-job:289', attemptId: 'listing-create-attempt:289',
  intentKey: `sha256:${'5'.repeat(64)}`, evidenceDigest: MANIFEST,
  dispatchedAtUtc: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
};
const ABSENT = {
  command: 'reconcile', action: 'create', reconciliationRunId: 'run-1', jobId: OPEN.jobId, attemptId: OPEN.attemptId,
  externalWritesPerformed: 0, listingId: null, offerId: null, effect: 'created_state_absent',
  status: 'unresolved', resolution: null, unresolvedCode: 'CREATED_STATE_NOT_YET_OBSERVED',
};
const CLOSED = { ...ABSENT, reconciliationRunId: 'run-2', status: 'reconciled', resolution: 'confirmed_missing', unresolvedCode: null };
function armVerification() {
  armEnv();
  process.env.PUBLISH_RECONCILE_ARGV = JSON.stringify(['dist/listing-lifecycle-admin/index.js', 'reconcile',
    '--action', 'create', '--catalog-id', '{catalogId}', '--sku', '{sku}', '--migration-store', '/data/x',
    '--revision-digest', '{revisionDigest}', '--job-id', '{jobId}', '--attempt-id', '{attemptId}']);
  process.env.PUBLISH_RECOVER_ARGV = JSON.stringify(['cli.js', 'recover-create']);
  process.env.PUBLISH_RECOVER_RECONCILE_ARGV = JSON.stringify(['cli.js', 'recover-reconcile']);
}

function armEnv(): void {
  process.env.PUBLISH_PREFLIGHT_ARGV = PREFLIGHT_ENV;
  process.env.PUBLISH_DISPATCH_ARGV = DISPATCH_ENV;
}

afterEach(() => {
  delete process.env.PUBLISH_PREFLIGHT_ARGV;
  delete process.env.PUBLISH_DISPATCH_ARGV;
  delete process.env.PUBLISH_RECONCILE_ARGV;
  delete process.env.PUBLISH_RECOVER_ARGV;
  delete process.env.PUBLISH_RECOVER_RECONCILE_ARGV;
  releasePublishLock();
});

describe('listing publish-all route', () => {
  it('skips conflicting identifiers before issuing a publish and refreshes eligible old drafts first', async () => {
    armEnv();
    const conflict = harness({ kind: 'shopify_session', review: ['Check the UPC.'] });
    await request(conflict.app, 'POST', {});
    await waitForFinish();
    expect(conflict.calls).toEqual([]);
    expect(conflict.saves).toEqual([]);
    expect(getPublishAllStatus().items[0]).toMatchObject({ status: 'skipped', reason: 'Check the UPC.' });
    const older = harness({ kind: 'shopify_session', changes: true });
    await request(older.app, 'POST', {});
    await waitForFinish();
    expect(older.saves).toEqual(['publish-all-specifics']);
    expect(older.calls[0]).toContain(FRESH);
    expect(older.calls[1]).toContain(FRESH);
  });

  it.each([undefined, 'mismatch', 'unverified'])('never replays or claims an unchecked listing (%s)', async specificsStatus => {
    armEnv();
    const h = harness({ kind: 'shopify_session', dispatchJson: {
      status: 'dispatched-and-reconciled', listingId: '147000000001', specificsStatus,
    } });
    await request(h.app, 'POST', {});
    await waitForFinish();
    expect(getPublishAllStatus().items[0]).toMatchObject({
      status: 'failed', listingId: '147000000001', reason: expect.stringContaining('Seller Hub'),
    });
    expect(h.calls.map(c => c[1])).toEqual(['preflight-create', 'dispatch-create']);
  });

  it('starts a run, publishes each ready item through the ceremonies, reports progress', async () => {
    armEnv();
    const h = harness({ kind: 'shopify_session' });
    const started = await request(h.app, 'POST', {});
    expect(started.status).toBe(202);
    await waitForFinish();
    const status = getPublishAllStatus();
    expect(status.state).toBe('finished');
    expect(status.items).toEqual([expect.objectContaining({
      sku: '2882A001-U002', status: 'published', listingId: '147000000001',
    })]);
    expect(h.calls.map((call) => call[1])).toEqual(['preflight-create', 'dispatch-create']);
    expect(h.calls[1].join(' ')).toContain(MANIFEST);
    expect(h.calls[1].join(' ')).not.toContain('{');
  });

  it('requires the exact Shopify session for both GET and POST', async () => {
    armEnv();
    const h = harness({ kind: 'operator_api_key' });
    expect((await request(h.app, 'POST', {})).status).toBe(403);
    expect((await request(h.app, 'GET')).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it('stops the exact running batch after its in-flight check and never dispatches the next step', async () => {
    armEnv();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let checking!: () => void;
    const inFlight = new Promise<void>((resolve) => { checking = resolve; });
    const h = harness({
      kind: 'shopify_session', skus: ['CANON-1', 'NIKON-2'],
      beforeStep: async (command) => {
        if (command === 'preflight-create') { checking(); await gate; }
      },
    });
    const started = await request(h.app, 'POST', {});
    const body = { stopRun: started.body.startedAtUtc, verifyPrevious: [] };
    try {
      expect(started.status).toBe(202);
      await inFlight;
      const stale = await request(h.app, 'POST', { ...body, stopRun: '2001-01-01T00:00:00.000Z' });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('PUBLISH_RUN_CHANGED');
      expect(getPublishAllStatus().stopRequested).toBe(false);
      const stop = await request(h.app, 'POST', body);
      expect(stop.status).toBe(202);
      expect(stop.body).toMatchObject({ state: 'running', startedAtUtc: body.stopRun, stopRequested: true });
      expect(tryAcquirePublishLock()).toBe(false);
    } finally {
      release();
      await waitForFinish();
    }
    expect(getPublishAllStatus().state).toBe('stopped');
    expect((await request(h.app, 'POST', body)).status).toBe(409);
    expect(h.calls.map(argv => argv[1])).toEqual(['preflight-create']);
    expect(tryAcquirePublishLock()).toBe(true);
  });

  it.each(['pause', 'dispatch'])('stops during %s without abandoning a receipt or starting the next listing', async phase => {
    armVerification();
    let blocked!: () => void;
    const ready = new Promise<void>(resolve => { blocked = resolve; });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const receipt = { jobId: OPEN.jobId, attemptId: OPEN.attemptId, listingId: '147000000001', offerId: '45123' };
    const h = harness({
      kind: 'shopify_session', skus: ['ONE', 'TWO'],
      pause: async ms => { if (phase === 'pause' && ms === 40_000) { blocked(); await gate; } },
      beforeStep: async command => { if (phase === 'dispatch' && command === 'dispatch-create') { blocked(); await gate; } },
      dispatchJson: { ...receipt, status: 'dispatched-unresolved', specificsStatus: 'unverified' },
      reconcile: () => ({ ...receipt, command: 'reconcile', action: 'create', externalWritesPerformed: 0,
        status: 'reconciled', resolution: 'resolved_existing', specificsStatus: 'verified' }),
    });
    const started = await request(h.app, 'POST', {});
    await ready;
    try {
      const stop = await request(h.app, 'POST', { stopRun: started.body.startedAtUtc, verifyPrevious: [] });
      expect(stop.status).toBe(202);
      if (phase === 'pause') {
        await waitForFinish();
        expect(getPublishAllStatus().state).toBe('stopped');
      }
    } finally {
      finish();
      await waitForFinish();
    }
    expect(getPublishAllStatus()).toMatchObject({
      state: 'stopped', stopReason: 'Stopped by the operator.', currentSku: null, stopRequested: false,
    });
    expect(h.calls.map(args => args[1])).toEqual(phase === 'pause'
      ? ['preflight-create'] : ['preflight-create', 'dispatch-create', 'reconcile']);
    expect(getPublishAllStatus().items).toHaveLength(phase === 'pause' ? 0 : 1);
  });

  it('rejects malformed stop requests, extra keys and alternate paths without starting a batch', async () => {
    armEnv();
    const h = harness({ kind: 'shopify_session' });
    const stopRun = new Date().toISOString();
    for (const body of [
      { stopRun }, { stopRun, verifyPrevious: true }, { stopRun, verifyPrevious: [], unexpected: true },
      { stopRun, verifyPrevious: [{ sku: 'CANON-1', approval: 'a'.repeat(64) }] },
      { stopRun: 'bad-date', verifyPrevious: [] }, { stopRun: null, verifyPrevious: [] },
      { stoprun: stopRun }, { verifyPrevious: [] }, [],
    ]) {
      expect((await request(h.app, 'POST', body)).status).toBe(400);
    }
    for (const path of ['?stop=1', '/stop', '/']) {
      expect((await request(h.app, 'POST', { stopRun, verifyPrevious: [] }, path)).status).toBe(423);
    }
    expect(h.calls).toEqual([]);
    expect(h.saves).toEqual([]);
  });

  it('requires an authenticated actor from the exact Shopify store to stop a batch', async () => {
    const staff = principal('shopify_session');
    for (const session of [
      principal('operator_api_key'), { ...staff, actorId: 'shopify-user:456' },
      { ...staff, shopifyStoreDomain: 'other.myshopify.com' },
    ]) {
      const h = harness({ kind: session.kind, session });
      const result = await request(h.app, 'POST', { stopRun: new Date().toISOString(), verifyPrevious: [] });
      expect(result.status).toBe(403);
      expect(h.calls).toEqual([]);
    }
  });

  it('refuses when publish argv is not armed', async () => {
    const h = harness({ kind: 'shopify_session', armed: false });
    const response = await request(h.app, 'POST', {});
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('PUBLISH_NOT_ARMED');
  });

  it('distinguishes invalid configuration from a busy publisher', async () => {
    armEnv();
    process.env.PUBLISH_DISPATCH_ARGV = '[]';
    const h = harness({ kind: 'shopify_session' });
    const response = await request(h.app, 'POST', {});
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('PUBLISH_NOT_ARMED');
    expect(h.calls).toEqual([]);
    expect(tryAcquirePublishLock()).toBe(true);
  });

  it('refuses while another publish holds the shared lock', async () => {
    armEnv();
    expect(tryAcquirePublishLock()).toBe(true);
    const h = harness({ kind: 'shopify_session' });
    const response = await request(h.app, 'POST', {});
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('PUBLISH_BUSY');
    expect(response.body.error).toContain('This batch did not start');
    expect(h.calls).toHaveLength(0);
  });

  it('records a skip with a plain-language reason for a required-field refusal', async () => {
    armEnv();
    const h = harness({
      kind: 'shopify_session',
      preflightJson: { status: 'denied', code: 'CREATE_REQUIRED_FIELD_MISSING', field: 'condition' },
    });
    const started = await request(h.app, 'POST', {});
    expect(started.status).toBe(202);
    await waitForFinish();
    const status = getPublishAllStatus();
    expect(status.state).toBe('finished');
    expect(status.items[0]).toMatchObject({ status: 'skipped' });
    expect(status.items[0]!.reason).toContain('condition');
  });
});


describe('reviewing unconfirmed eBay publishes (incident #289)', () => {
  it('previews without executing and requires two exact reads, a new draft and a fresh preflight', async () => {
    armVerification();
    let open = true;
    const h = harness({
      kind: 'shopify_session', prior: () => open ? OPEN : null,
      reconcile: (accept) => {
        if (!accept) return ABSENT;
        open = false;
        return CLOSED;
      },
    });
    const preview = await request(h.app, 'GET', undefined, '?review=prior');
    expect(preview.status).toBe(200);
    expect(preview.body.priorAttempts).toEqual([{ sku: '2882A001-U002', approval: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(h.calls).toEqual([]);
    expect(h.saves).toEqual([]);
    const approved = { verifyPrevious: preview.body.priorAttempts };
    expect((await request(h.app, 'POST', approved)).status).toBe(202);
    await waitForFinish();
    expect(getPublishAllStatus().items[0]?.status).toBe('published');
    expect(h.calls.map((args) => args[1])).toEqual(['reconcile', 'reconcile', 'preflight-create', 'dispatch-create']);
    expect(h.calls[0]).toEqual(expect.arrayContaining([OPEN.jobId, OPEN.attemptId, REVISION, CATALOG_ID]));
    expect(h.calls[0]).not.toContain('--accept-absent');
    expect(h.calls[1]).toEqual([...h.calls[0]!, '--accept-absent']);
    expect(h.calls[2]).toContain(FRESH);
    expect(h.calls[3]).toContain(FRESH);
    expect(h.saves).toEqual(['publish-all-intent-refresh']);
    // A stale second request cannot spend the same operator confirmation again.
    await request(h.app, 'POST', approved);
    await waitForFinish();
    expect(getPublishAllStatus().items[0]?.status).toBe('skipped');
    expect(h.calls).toHaveLength(4);
  });

  it('binds each approval to its own SKU and blocks only the lens where eBay finds an offer', async () => {
    armVerification();
    const skus = ['CAN70210-U762', '2187-U148'];
    let closed = false;
    const h = harness({
      kind: 'shopify_session', skus,
      prior: (sku) => sku === skus[0] && closed ? null : { ...OPEN, attemptId: sku },
      reconcile: (accept, sku) => {
        if (!accept) return { ...ABSENT, attemptId: sku };
        if (sku === skus[0]) {
          closed = true;
          return { ...CLOSED, attemptId: sku };
        }
        return { ...ABSENT, reconciliationRunId: 'run-2', attemptId: sku, unresolvedCode: 'CREATE_OFFER_UNPUBLISHED' };
      },
    });
    const { body } = await request(h.app, 'GET', undefined, '?review=prior');
    expect(body.priorAttempts).toMatchObject(skus.map((sku) => ({ sku })));
    await request(h.app, 'POST', { verifyPrevious: body.priorAttempts });
    await waitForFinish();
    expect(getPublishAllStatus().items).toMatchObject([
      { sku: skus[0], status: 'published' }, { sku: skus[1], status: 'skipped', reason: expect.stringContaining('offer') },
    ]);
    expect(h.calls.filter((args) => args[1] === 'dispatch-create')).toEqual([expect.arrayContaining([skus[0]])]);
  });

  it.each([
    ['an incomplete capture', { ...ABSENT, unresolvedCode: 'CREATE_STATE_UNVERIFIED' }],
    ['an unpublished offer', { ...ABSENT, unresolvedCode: 'CREATE_OFFER_UNPUBLISHED' }],
    ['a listing', { ...ABSENT, listingId: '147001122' }],
    ['an offer', { ...ABSENT, offerId: '353' }],
    ['another job', { ...ABSENT, jobId: 'different' }],
    ['a write', { ...ABSENT, externalWritesPerformed: 1 }],
    ['a lost result', null],
    ['a premature terminal response', CLOSED],
  ] as const)('stops before accepting absence on %s', async (_label, json) => {
    armVerification();
    const h = harness({ kind: 'shopify_session', prior: () => OPEN, reconcile: () => json });
    const { body } = await request(h.app, 'GET', undefined, '?review=prior');
    await request(h.app, 'POST', { verifyPrevious: body.priorAttempts });
    await waitForFinish();
    expect(getPublishAllStatus().items[0]?.status).toBe('skipped');
    expect(h.calls.map((args) => args[1])).toEqual(['reconcile']);
    expect(h.calls[0]).not.toContain('--accept-absent');
    expect(h.saves).toEqual([]);
  });

  it.each(['moved', 'still-open', 'existing', 'unverified', 'same-capture'] as const)(
    'never dispatches when the attempt is %s on the second check', async (kind) => {
      armVerification();
      let checked = false;
      let accepted = false;
      const h = harness({
        kind: 'shopify_session',
        prior: () => {
          if (accepted && kind === 'same-capture') return null;
          return checked && kind === 'moved' ? { ...OPEN, attemptId: 'another' } : OPEN;
        },
        reconcile: (accept) => {
          checked = true;
          accepted = accept;
          if (!accept) return ABSENT;
          if (kind === 'same-capture') return { ...CLOSED, reconciliationRunId: 'run-1' };
          if (kind === 'existing') return { ...CLOSED, resolution: 'resolved_existing', listingId: '14700000' };
          if (kind === 'unverified') return { ...ABSENT, reconciliationRunId: 'run-2', unresolvedCode: 'CREATE_STATE_UNVERIFIED' };
          return CLOSED;
        },
      });
      const { body } = await request(h.app, 'GET', undefined, '?review=prior');
      await request(h.app, 'POST', { verifyPrevious: body.priorAttempts });
      await waitForFinish();
      expect(getPublishAllStatus().items[0]?.status).toBe('skipped');
      expect(h.calls).toHaveLength(kind === 'moved' ? 1 : 2);
      expect(h.calls.every((args) => args[1] === 'reconcile')).toBe(true);
      expect(h.saves).toEqual([]);
    });

  it('excludes recent attempts and refuses an invalid request or a failed ledger review', async () => {
    armVerification();
    const h = harness({ kind: 'shopify_session', prior: () => ({ ...OPEN, dispatchedAtUtc: new Date().toISOString() }) });
    expect((await request(h.app, 'GET', undefined, '?review=prior')).body.priorAttempts).toEqual([]);
    expect((await request(h.app, 'POST', { verifyPrevious: true })).status).toBe(400);
    expect(h.calls).toEqual([]);
    const broken = harness({ kind: 'shopify_session', prior: () => { throw new Error('private'); } });
    expect((await request(broken.app, 'GET', undefined, '?review=prior')).status).toBe(503);
    expect(broken.calls).toEqual([]);
    const denied = harness({ kind: 'operator_api_key', prior: () => OPEN });
    expect((await request(denied.app, 'GET', undefined, '?review=prior')).status).toBe(403);
  });
});
