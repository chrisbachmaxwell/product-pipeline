import express, { type Request } from 'express';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writerQuarantineMiddleware } from '../../safety/writer-quarantine.js';
import { apiClient } from '../../web/hooks/useApi.js';
import { createApiKeyAuth, type ApiPrincipal } from '../middleware/auth.js';
import { listingDraftJsonParser, listingDraftJsonErrorHandler } from './listing-drafts.js';
import { createListingPublishRouter } from './listing-publish.js';
import { createPriceResync } from '../price-resync.js';

const CATALOG_ID = 'shopify-variant:gid://shopify/ProductVariant/55484011184419';
const REVISION = `sha256:${'b'.repeat(64)}`;
const MANIFEST = `sha256:${'c'.repeat(64)}`;
const PREFLIGHT = ['dist/listing-lifecycle-admin/index.js', 'preflight-create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}'];
const DISPATCH = ['dist/listing-lifecycle-admin/index.js', 'dispatch-create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}',
  '--manifest-digest', '{manifestDigest}', '--migration-store', '/data/x'];

const RECONCILE = ['dist/listing-lifecycle-admin/index.js', 'reconcile', '--action', 'create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}',
  '--migration-store', '/data/x', '--job-id', '{jobId}', '--attempt-id', '{attemptId}'];
const RECOVER = ['dist/listing-lifecycle-admin/index.js', 'recover-create',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--job-id', '{jobId}',
  '--attempt-id', '{attemptId}', '--intent-key', '{intentKey}',
  '--evidence-digest', '{evidenceDigest}', '--offer-id', '{offerId}'];
const RECOVER_RECONCILE = ['dist/listing-lifecycle-admin/index.js', 'recover-reconcile',
  '--catalog-id', '{catalogId}', '--sku', '{sku}', '--job-id', '{jobId}',
  '--attempt-id', '{attemptId}', '--intent-key', '{intentKey}',
  '--evidence-digest', '{evidenceDigest}', '--offer-id', '{offerId}',
  '--recovery-job-id', '{recoveryJobId}', '--recovery-attempt-id', '{recoveryAttemptId}'];
const UNRESOLVED_CREATE = {
  jobId: 'listing-create-job:11111111-1111-1111-1111-111111111111',
  attemptId: 'listing-create-attempt:22222222-2222-2222-2222-222222222222',
  intentKey: `sha256:${'d'.repeat(64)}`,
  evidenceDigest: `sha256:${'e'.repeat(64)}`,
};

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function post(app: express.Express, path: string, body: unknown) {
  const base = await listen(app);
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}

function principal(kind: ApiPrincipal['kind']): ApiPrincipal {
  return kind === 'shopify_session'
    ? { kind, actorId: 'shopify-user:123', subject: '123',
      shopifyStoreDomain: 'usedcameragear.myshopify.com' }
    : { kind, actorId: kind, subject: null, shopifyStoreDomain: null };
}

function harness(options: {
  kind: ApiPrincipal['kind'];
  priceResync?: ReturnType<typeof createPriceResync>;
  account?: Partial<ApiPrincipal>;
  armed?: boolean;
  preflightJson?: Record<string, unknown> | null;
  dispatchJson?: Record<string, unknown> | null;
  reconcileJson?: Record<string, unknown> | null;
  recoverJson?: Record<string, unknown> | null;
  recoverReconcileJson?: Record<string, unknown> | null;
  unresolvedCreate?: {
    jobId: string; attemptId: string; intentKey: string; evidenceDigest: string;
  } | null;
  unresolvedRecovery?: {
    recoveryJobId: string; recoveryAttemptId: string;
  } | null;
  revisionDigest?: string | null;
}) {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const app = express();
  app.use((req, _res, next) => {
    (req as Request & { apiPrincipal?: ApiPrincipal }).apiPrincipal = { ...principal(options.kind), ...options.account };
    next();
  });
  app.use('/api', writerQuarantineMiddleware);
  app.post('/api/listing-publish', listingDraftJsonParser);
  app.post('/api/listing-recovery', listingDraftJsonParser);
  app.use(listingDraftJsonErrorHandler);
  app.use(createListingPublishRouter({
    priceResync: options.priceResync,
    preflightArgv: options.armed === false ? null : PREFLIGHT,
    dispatchArgv: options.armed === false ? null : DISPATCH,
    reconcileArgv: options.armed === false ? null : RECONCILE,
    recoverArgv: options.armed === false ? null : RECOVER,
    recoverReconcileArgv: options.armed === false ? null : RECOVER_RECONCILE,
    refreshCatalog: async () => undefined,
    lookupUnresolvedCreate: () => options.unresolvedCreate ?? null,
    lookupUnresolvedRecovery: () => options.unresolvedRecovery ?? null,
    latestRevisionDigest: () => options.revisionDigest ?? REVISION,
    sleep: async (ms) => { sleeps.push(ms); },
    runStep: async (argv) => {
      calls.push([...argv]);
      if (argv[1] === 'preflight-create') return { json: options.preflightJson ?? null };
      if (argv[1] === 'reconcile') return { json: options.reconcileJson ?? null };
      if (argv[1] === 'recover-create') return { json: options.recoverJson ?? null };
      if (argv[1] === 'recover-reconcile') return { json: options.recoverReconcileJson ?? null };
      return { json: options.dispatchJson ?? null };
    },
  }));
  return { app, calls, sleeps };
}

const validBody = { catalogId: CATALOG_ID, sku: '2882A001-U002', revisionDigest: REVISION };

describe('price resync in the embedded app', () => {
  const request = { resyncPrices: true };
  const route = '/api/listing-publish';
  const status = '/api/listing-price-sync';

  it('queues only a price check, returns a bounded report and never calls listing creation', async () => {
    const report = {
      checked: 3, updated: 1, unchanged: 2, failed: 0, remaining: 0, unconfirmed: 0,
      updatedSkus: ['CAM-1'], unconfirmedSkus: [], failedSkus: [],
    };
    const run = vi.fn(async () => ({ ok: true, summary: 'private', report }));
    const h = harness({ kind: 'shopify_session', armed: false, priceResync: createPriceResync(run) });
    const base = await listen(h.app);
    expect(await (await fetch(base + status)).json()).toEqual({ state: 'idle' });
    expect(run).not.toHaveBeenCalled();
    expect(await post(h.app, route, request)).toMatchObject({ status: 202, body: { state: 'running' } });
    const result = await fetch(base + status);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.json()).toEqual({
      state: 'finished', startedAtUtc: expect.any(String), completedAtUtc: expect.any(String), report,
    });
    expect((await post(h.app, route, request)).status).toBe(429);
    expect(run).toHaveBeenCalledOnce();
    expect(h.calls).toHaveLength(0);
  });

  it('requires the exact Shopify operator and store for start and status', async () => {
    const run = vi.fn();
    for (const account of [
      { kind: 'operator_api_key' as const }, { kind: 'test_mode' as const }, { subject: null },
      { shopifyStoreDomain: 'other.myshopify.com' }, { actorId: 'shopify-user:999' },
    ]) {
      const h = harness({ kind: 'shopify_session', account, priceResync: createPriceResync(run) });
      expect((await fetch((await listen(h.app)) + status)).status).toBe(403);
      expect((await post(h.app, route, request)).status).toBe(403);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed on mixed payloads, unarmed prices and other write routes', async () => {
    const run = vi.fn();
    const h = harness({ kind: 'shopify_session', priceResync: createPriceResync(run) });
    for (const body of [
      { resyncPrices: false }, { resyncPrices: 'true' }, { ...request, ...validBody },
      { ...request, restockOffer: {} }, { ...request, argv: ['--field', 'quantity'] },
    ]) expect((await post(h.app, route, body)).status).toBe(400);
    for (const path of [status, route + '?field=price', route + '/']) {
      expect((await post(h.app, path, request)).status).toBe(423);
    }
    const disabled = harness({ kind: 'shopify_session', priceResync: createPriceResync(null) });
    expect((await post(disabled.app, route, request)).status).toBe(409);
    expect(h.calls.concat(disabled.calls)).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('listing publish route', () => {
  it('mounts the strict JSON parser on the live recovery route before the router', () => {
    const serverSource = readFileSync(
      fileURLToPath(new URL('../index.ts', import.meta.url)),
      'utf8',
    );
    const parserMount = "app.post('/api/listing-recovery', listingDraftJsonParser);";
    expect(serverSource).toContain(parserMount);
    expect(serverSource.indexOf(parserMount))
      .toBeLessThan(serverSource.indexOf('app.use(listingPublishRoutes);'));
  });

  it.each([undefined, 'mismatch', 'unverified'])('keeps an active listing with %s specifics out of cleanup', async specificsStatus => {
    const h = harness({
      kind: 'shopify_session', preflightJson: { status: 'preview', manifestDigest: MANIFEST },
      dispatchJson: { status: 'dispatched-and-reconciled', listingId: '147000000001', specificsStatus },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('PUBLISH_SPECIFICS_UNCONFIRMED');
    expect(h.calls).toHaveLength(2);
  });

  it('reports the affected read without leaking arbitrary labels or treating a live mismatch as residue', async () => {
    const h = harness({
      kind: 'shopify_session', preflightJson: { status: 'preview', manifestDigest: MANIFEST },
      dispatchJson: { status: 'dispatched-unresolved', listingId: '147000000001', specificsStatus: 'mismatch',
        unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', specificsDifferences: [
          { field: 'Model', source: 'listing', reason: 'catalog' },
          { field: 'private custom text', source: 'inventory', reason: 'missing' },
        ] },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(409);
    expect(response.body.error).toContain('Live on eBay. Check item specifics');
    expect(response.body.error).toContain('Model catalog differs on listing');
    expect(response.body.error).not.toContain('private custom text');
    expect(h.calls).toHaveLength(2);
  });

  it.each(['dispatched-and-reconciled', 'created-and-reconciled'])(
    'publishes when the ceremony verifies %s', async (status) => {
    const h = harness({
      kind: 'shopify_session',
      preflightJson: { status: 'preview', manifestDigest: MANIFEST },
      dispatchJson: { status, specificsStatus: 'verified', listingId: '147000000001', offerId: '9-1' },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status, listingId: '147000000001' });
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]).toContain(CATALOG_ID);
    expect(h.calls[1]).toContain(MANIFEST);
    expect(h.calls[1].join(' ')).not.toContain('{');
  });

  it('recovers an expired Shopify session before any handler runs and only dispatches once', async () => {
    const app = express();
    const verify = vi.fn(async (token: string) => token === 'fresh.session.token' ? principal('shopify_session') : null);
    app.use('/api', createApiKeyAuth({ production: () => true, testMode: () => false, sessionTokenVerifier: verify }));
    app.use('/api', writerQuarantineMiddleware);
    app.post('/api/listing-publish', listingDraftJsonParser);
    const calls: string[] = [];
    app.use(createListingPublishRouter({
      preflightArgv: PREFLIGHT, dispatchArgv: DISPATCH, refreshCatalog: async () => undefined,
      runStep: async (argv) => {
        calls.push(argv[1]!);
        return { json: argv[1] === 'preflight-create' ? { manifestDigest: MANIFEST }
          : { status: 'dispatched-and-reconciled', specificsStatus: 'verified', listingId: '147000000001' } };
      },
    }));
    const origin = await listen(app);
    const idToken = vi.fn(async () => 'fresh.session.token');
    vi.stubGlobal('window', { location: { origin }, shopify: { idToken } });
    try {
      await expect(apiClient.post('/listing-publish', validBody)).resolves.toMatchObject({ listingId: '147000000001' });
      expect(idToken).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(['preflight-create', 'dispatch-create']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers a draft update for a closed prior attempt without approving another dispatch', async () => {
    const h = harness({
      kind: 'shopify_session',
      preflightJson: { status: 'preview', manifestDigest: MANIFEST },
      dispatchJson: { status: 'denied', code: 'CREATE_INTENT_ALREADY_RECORDED' },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'PUBLISH_DRAFT_SPENT' });
    expect(h.calls.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create']);
  });

  it('does not offer a replacement or run cleanup for an unresolved earlier publish', async () => {
    const h = harness({
      kind: 'shopify_session',
      preflightJson: { status: 'preview', manifestDigest: MANIFEST },
      dispatchJson: { status: 'denied', code: 'CREATE_INTENT_ALREADY_RECORDED' },
      unresolvedCreate: UNRESOLVED_CREATE,
      reconcileJson: { ...UNRESOLVED_CREATE, command: 'reconcile', action: 'create', externalWritesPerformed: 0,
        status: 'unresolved', unresolvedCode: 'CREATE_OFFER_UNPUBLISHED', offerId: '1234' },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'PUBLISH_PRIOR_BLOCKED' });
    expect(h.calls.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create', 'reconcile']);
    expect(h.calls[2]).toEqual(expect.arrayContaining([UNRESOLVED_CREATE.jobId, UNRESOLVED_CREATE.attemptId, REVISION]));
  });

  it('automatically reconciles an interrupted publish that returned no offer ID', async () => {
    const h = harness({
      kind: 'shopify_session',
      preflightJson: { status: 'preview', manifestDigest: MANIFEST },
      dispatchJson: { ...UNRESOLVED_CREATE, status: 'dispatched-unresolved', offerId: null },
      reconcileJson: { status: 'unresolved', unresolvedCode: 'CREATE_OFFER_UNPUBLISHED', offerId: null },
      recoverJson: {
        recoveryJobId: 'listing-create-recovery-job:33333333-3333-3333-3333-333333333333',
        recoveryAttemptId: 'listing-create-recovery-attempt:44444444-4444-4444-4444-444444444444',
      },
      recoverReconcileJson: { status: 'recovered-and-reconciled' },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ code: 'PUBLISH_UNRESOLVED', cleanup: 'removed' });
    expect(h.calls.map((call) => call[1])).toEqual([
      'preflight-create', 'dispatch-create', 'reconcile', 'recover-create', 'recover-reconcile',
    ]);
    expect(h.calls[3]).toEqual(expect.arrayContaining(['--offer-id', 'none', UNRESOLVED_CREATE.jobId]));
  });

  it('refuses without an exact Shopify session — the click IS the approval', async () => {
    for (const kind of ['operator_api_key', 'test_mode'] as const) {
      const h = harness({ kind });
      const response = await post(h.app, '/api/listing-publish', validBody);
      expect(response.status).toBe(403);
      expect(h.calls).toHaveLength(0);
    }
  });

  it('refuses when the operator has not armed the publish argv', async () => {
    const h = harness({ kind: 'shopify_session', armed: false });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('PUBLISH_NOT_ARMED');
  });

  it('rejects identifiers that fail the strict grammars before any spawn', async () => {
    const h = harness({ kind: 'shopify_session' });
    for (const body of [
      { ...validBody, catalogId: 'row-1; rm -rf /' },
      { ...validBody, revisionDigest: 'sha256:short' },
      { ...validBody, sku: 'bad sku with space ' },
      {},
    ]) {
      const response = await post(h.app, '/api/listing-publish', body);
      expect(response.status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });

  it('surfaces a preflight refusal with its ceremony code and never dispatches', async () => {
    const h = harness({
      kind: 'shopify_session',
      preflightJson: { status: 'denied', code: 'CREATE_REQUIRED_FIELD_MISSING' },
    });
    const response = await post(h.app, '/api/listing-publish', validBody);
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: 'CREATE_REQUIRED_FIELD_MISSING', stage: 'preflight' });
    expect(h.calls).toHaveLength(1);
  });

  it('recovery retry: ledger lookup feeds the chain, offer id comes from reconcile', async () => {
    const h = harness({
      kind: 'shopify_session',
      unresolvedCreate: UNRESOLVED_CREATE,
      reconcileJson: { status: 'unresolved', unresolvedCode: 'CREATE_OFFER_UNPUBLISHED', offerId: '267000000011' },
      recoverJson: {
        status: 'recovery-unresolved',
        recoveryJobId: 'listing-create-recovery-job:33333333-3333-3333-3333-333333333333',
        recoveryAttemptId: 'listing-create-recovery-attempt:44444444-4444-4444-4444-444444444444',
      },
      recoverReconcileJson: { status: 'recovered-and-reconciled' },
    });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'removed' });
    expect(h.calls.map((call) => call[1]))
      .toEqual(['reconcile', 'recover-create', 'recover-reconcile']);
    expect(h.calls[1]).toContain('267000000011');
    expect(h.calls[2].join(' ')).not.toContain('{');
    expect(h.sleeps).toEqual([30_000]);
  });

  it('reports a completed recovery without trying to reconcile its already resolved jobs', async () => {
    const h = harness({
      kind: 'shopify_session',
      unresolvedCreate: UNRESOLVED_CREATE,
      reconcileJson: { status: 'unresolved', unresolvedCode: 'CREATE_OFFER_UNPUBLISHED', offerId: '267000000011' },
      recoverJson: { status: 'recovered-and-reconciled' },
    });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'removed' });
    expect(h.calls.map((call) => call[1])).toEqual(['reconcile', 'recover-create']);
    expect(h.sleeps).toEqual([]);
  });

  it('recovery retry selects the ceremony item-only mode when no offer id is observed', async () => {
    const h = harness({
      kind: 'shopify_session',
      unresolvedCreate: UNRESOLVED_CREATE,
      reconcileJson: {
        status: 'unresolved',
        unresolvedCode: 'CREATE_OFFER_UNPUBLISHED',
        offerId: null,
      },
      recoverJson: {
        status: 'recovery-unresolved',
        recoveryJobId: 'listing-create-recovery-job:33333333-3333-3333-3333-333333333333',
        recoveryAttemptId: 'listing-create-recovery-attempt:44444444-4444-4444-4444-444444444444',
      },
      recoverReconcileJson: { status: 'recovered-and-reconciled' },
    });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'removed' });
    expect(h.calls.map((call) => call[1]))
      .toEqual(['reconcile', 'recover-create', 'recover-reconcile']);
    expect(h.calls[1]).toContain('none');
    expect(h.sleeps).toEqual([30_000]);
  });

  it('settles an existing recovery with zero provider writes instead of deleting again', async () => {
    const h = harness({
      kind: 'shopify_session',
      unresolvedCreate: UNRESOLVED_CREATE,
      unresolvedRecovery: {
        recoveryJobId: 'listing-create-recovery-job:33333333-3333-3333-3333-333333333333',
        recoveryAttemptId: 'listing-create-recovery-attempt:44444444-4444-4444-4444-444444444444',
      },
      reconcileJson: {
        status: 'unresolved',
        unresolvedCode: 'CREATED_STATE_NOT_YET_OBSERVED',
        offerId: null,
      },
      recoverReconcileJson: { status: 'recovered-and-reconciled' },
    });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'removed' });
    expect(h.calls.map((call) => call[1])).toEqual(['reconcile', 'recover-reconcile']);
    expect(h.calls[1]).toContain('none');
    expect(h.calls[1]).toContain('listing-create-recovery-job:33333333-3333-3333-3333-333333333333');
    expect(h.sleeps).toEqual([]);
  });

  it('recovery retry: nothing unresolved in the ledger is a 404, no ceremony spawns', async () => {
    const h = harness({ kind: 'shopify_session', unresolvedCreate: null });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('RECOVERY_NOTHING_UNRESOLVED');
    expect(response.body.error).toContain('verify the inventory item and offers on eBay');
    expect(h.calls).toHaveLength(0);
  });

  it('recovery retry: a non-residue reconcile outcome stops the chain before any delete', async () => {
    const h = harness({
      kind: 'shopify_session',
      unresolvedCreate: UNRESOLVED_CREATE,
      reconcileJson: { status: 'reconciled', resolution: 'resolved_existing' },
    });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ status: 'skipped', code: 'RECOVERY_UNRESOLVED' });
    expect(h.calls.map((call) => call[1])).toEqual(['reconcile']);
  });

  it('recovery retry requires the same session bar as publishing', async () => {
    const h = harness({ kind: 'operator_api_key', unresolvedCreate: UNRESOLVED_CREATE });
    const response = await post(h.app, '/api/listing-recovery',
      { catalogId: CATALOG_ID, sku: '2882A001-U002' });
    expect(response.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it('other POST /api routes stay quarantined', async () => {
    const h = harness({ kind: 'shopify_session' });
    const response = await post(h.app, '/api/sync/trigger', {});
    expect(response.status).toBe(423);
  });
});
