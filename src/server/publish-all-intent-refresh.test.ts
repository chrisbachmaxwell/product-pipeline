import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeListingControlStore } from '../listing-control-store/index.js';
import { createLiveListingCatalogCache } from './live-listing-catalog-source.js';
import type { LiveListingCatalogRow, LiveListingCatalogSnapshot } from './live-listing-catalog.js';
import { LISTING_DRAFT_SCOPE, createListingDraftService } from './listing-draft-service.js';
import { createListingWorkspaceReader } from './listing-workspace-reader.js';
import {
  cancelWindowRecheck, getPublishAllStatus, releasePublishLock, scheduleWindowRecheck, startPublishAllRun,
  type PublishAllDependencies,
} from './publish-all.js';

/**
 * Incident #278: Publish All skipped CAN70210-U762 and 2187-U148 with "A
 * previous attempt already used this draft — open the item and publish from
 * there". The L105 replay path refreshes the draft into a new revision (one
 * manifest is one intent forever), but it gave up with that manual
 * instruction when (a) the refresh save was refused once (e.g. stale, L134)
 * or (b) an earlier create was still open on the ledger, which the startup
 * sweep only re-checks for the 20 newest open creates. This drives the real
 * reader and draft service (temporary local store).
 */

const PRODUCT = 'gid://shopify/Product/10310708035894';
const VARIANT = 'gid://shopify/ProductVariant/55396000563794';
const CATALOG_ID = `shopify-variant:${VARIANT}`;
const SKU = 'CAN70210-U762';
const MANIFEST = `sha256:${'d'.repeat(64)}`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  delete process.env.PUBLISH_PREFLIGHT_ARGV;
  delete process.env.PUBLISH_DISPATCH_ARGV;
  delete process.env.PUBLISH_RECONCILE_ARGV;
  delete process.env.PUBLISH_RECOVER_ARGV;
  delete process.env.PUBLISH_RECOVER_RECONCILE_ARGV;
  releasePublishLock();
});

function databasePath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-all-intent-refresh-'));
  fs.chmodSync(root, 0o700); roots.push(root);
  const target = path.join(root, 'drafts.sqlite');
  initializeListingControlStore({ databasePath: target, scope: LISTING_DRAFT_SCOPE,
    createdAtUtc: '2026-11-24T21:00:00.000Z' }).close();
  return target;
}

function snapshot(): LiveListingCatalogSnapshot {
  const observedAtUtc = new Date().toISOString();
  const row = {
    id: CATALOG_ID,
    readyToList: true,
    shopify: {
      productId: PRODUCT, variantId: VARIANT, sku: SKU, title: 'Sony RX1R II Compact Camera',
      variantTitle: 'Default', productStatus: 'ACTIVE', primaryImageUrl: null, imageCount: 1,
      available: 1, price: { amount: '1999.95', currency: 'USD' }, productTags: ['condition-excellent'],
    },
    ebay: {
      sku: SKU, state: 'not_listed', listingId: null, offerId: null, url: null,
      activeMatchCount: 0, inventoryItemCount: 0, offerCount: 0, unpublishedArtifactCount: 0,
    },
    lifecycleStatus: 'not_listed',
    lastVerifiedAtUtc: observedAtUtc,
    audit: { verified: true, evidenceState: 'live_verified', unresolvedCount: 0,
      attentionReasons: [], recoverySupported: false, currentRemoteStateVerified: true },
  } as unknown as LiveListingCatalogRow;
  return { observedAtUtc, rows: [row] } as unknown as LiveListingCatalogSnapshot;
}

/**
 * `moves(read)` decides whether the store content changed before the given
 * (1-based) workspace read; each change alters the description, so the
 * source digest of that read differs from the one before it.
 */
function harness(
  moves: (read: number) => boolean,
  dispatch: (revisionDigest: string) => Record<string, unknown>,
  beforeSave: (actor: string, saveNumber: number) => boolean = () => false,
) {
  const cache = createLiveListingCatalogCache(async () => snapshot());
  let reads = 0;
  let version = 0;
  const readWorkspace = createListingWorkspaceReader({
    getSnapshot: cache,
    getSnapshotStatus: cache.status,
    getEbayAccessToken: async () => 'unused',
    readEbayDetail: async () => { throw new Error('not listed'); },
    readShopifyContent: async () => {
      reads += 1;
      if (moves(reads)) version += 1;
      return {
        descriptionHtml: `<p>Clean camera, revision ${version}.</p>`,
        imageUrls: ['https://cdn.shopify.com/s/files/1/0862/5451/8563/files/rx1r.jpg'],
        brand: 'Sony', mpn: 'DSC-RX1RM2', upc: null,
      };
    },
  });
  const db = databasePath();
  const draftService = createListingDraftService({
    readWorkspace, databasePath: () => db, writerInstanceReady: () => true,
  });
  const steps: string[][] = [];
  const saves: string[] = [];
  const service = {
    get: (catalogId: string) => draftService.get(catalogId),
    save: async (request: Parameters<typeof draftService.save>[0], actor: string) => {
      saves.push(actor);
      // `beforeSave` returning true moves the store content after the
      // payload was built, so this save sees a new source digest (stale).
      if (beforeSave(actor, saves.length)) version += 1;
      return draftService.save(request, actor);
    },
  };
  const dependencies: PublishAllDependencies = {
    getSnapshot: async () => cache.refresh(),
    draftService: service as unknown as PublishAllDependencies['draftService'],
    getCategoryAspects: async () => ({ available: true, aspects: [] }),
    fillAspects: null,
    findUnresolvedCreate: () => null,
    latestRevisionDigest: () => null,
    agingUnresolvedCreateSkus: () => new Set(),
    runStep: async (argv) => {
      steps.push([...argv]);
      if (argv[1] === 'preflight-create') return { json: { status: 'preview', manifestDigest: MANIFEST } };
      return { json: dispatch(argv[argv.indexOf('--revision-digest') + 1]!) };
    },
    sleep: async () => undefined,
  };
  return { dependencies, steps, saves, bump: () => { version += 1; } };
}

function arm(): void {
  process.env.PUBLISH_PREFLIGHT_ARGV = JSON.stringify(['cli.js', 'preflight-create',
    '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}']);
  process.env.PUBLISH_DISPATCH_ARGV = JSON.stringify(['cli.js', 'dispatch-create',
    '--catalog-id', '{catalogId}', '--sku', '{sku}', '--revision-digest', '{revisionDigest}',
    '--manifest-digest', '{manifestDigest}']);
}

function armRecovery(): void {
  const store = ['--migration-store', '/tmp/unused-migration.sqlite'];
  process.env.PUBLISH_RECONCILE_ARGV = JSON.stringify(['cli.js', 'reconcile', '--action', 'create', '--job-id', '{jobId}',
    '--attempt-id', '{attemptId}', '--revision-digest', '{revisionDigest}', ...store]);
  process.env.PUBLISH_RECOVER_ARGV = JSON.stringify(['cli.js', 'recover-create', '--job-id', '{jobId}', ...store]);
  process.env.PUBLISH_RECOVER_RECONCILE_ARGV = JSON.stringify(['cli.js', 'recover-reconcile',
    '--recovery-job-id', '{recoveryJobId}', ...store]);
}

const DENIED = { command: 'dispatch-create', status: 'denied', code: 'CREATE_INTENT_ALREADY_RECORDED' };
const OPEN = {
  jobId: 'listing-create-job:278', attemptId: 'listing-create-attempt:278',
  intentKey: `sha256:${'7'.repeat(64)}`, evidenceDigest: MANIFEST,
};

const CHECK = {
  command: 'reconcile', action: 'create', jobId: OPEN.jobId, attemptId: OPEN.attemptId,
  externalWritesPerformed: 0, listingId: null, offerId: null,
};
const MISSING = { ...CHECK, status: 'reconciled', resolution: 'confirmed_missing', effect: 'created_state_absent' };

describe('publish-all replay-denied draft refresh (incident #278)', () => {
  it('refreshes an unchanged spent draft into a new revision and publishes it', async () => {
    arm();
    const revisions: string[] = [];
    const { dependencies, steps, saves } = harness(() => false, (revisionDigest) => {
      revisions.push(revisionDigest);
      return revisions.length === 1 ? DENIED : { status: 'dispatched-and-reconciled', listingId: '147000000278' };
    });
    const { run } = startPublishAllRun('test', dependencies);
    await run;
    expect(getPublishAllStatus().items[0]).toMatchObject({ sku: SKU, status: 'published', listingId: '147000000278' });
    expect(saves).toEqual(['publish-all', 'publish-all-intent-refresh']);
    expect(revisions[1]).not.toBe(revisions[0]);
    expect(steps.map((argv) => argv[1])).toEqual([
      'preflight-create', 'dispatch-create', 'preflight-create', 'dispatch-create']);
  });

  it('re-reads once when the refresh save is refused as stale, then publishes', async () => {
    arm();
    const revisions: string[] = [];
    // The store content moves after the refresh payload was built.
    const { dependencies, saves } = harness(() => false, (revisionDigest) => {
      revisions.push(revisionDigest);
      return revisions.length === 1 ? DENIED : { status: 'dispatched-and-reconciled', listingId: '147000000279' };
    }, (actor, saveNumber) => actor === 'publish-all-intent-refresh' && saveNumber === 2);
    const { run } = startPublishAllRun('test', dependencies);
    await run;
    expect(getPublishAllStatus().items[0]).toMatchObject({ status: 'published', listingId: '147000000279' });
    expect(saves).toEqual(['publish-all', 'publish-all-intent-refresh', 'publish-all-intent-refresh']);
  });

  it('names the refusal and promises a retry when the refresh is refused twice', async () => {
    arm();
    const { dependencies, steps } = harness(() => false, () => DENIED,
      (actor) => actor === 'publish-all-intent-refresh');
    const { run } = startPublishAllRun('test', dependencies);
    await run;
    const item = getPublishAllStatus().items[0]!;
    expect(item.status).toBe('skipped');
    expect(item.reason).toContain('refreshing it was refused (LISTING_DRAFT_STALE)');
    expect(item.reason).toContain('the next run retries it');
    expect(item.reason).not.toContain('open the item');
    expect(steps.filter((argv) => argv[1] === 'dispatch-create')).toHaveLength(1);
  });

  it('re-checks an older attempt when absence confirmation is armed, then refreshes and publishes', async () => {
    arm();
    armRecovery();
    process.env.PUBLISH_RECONCILE_ARGV = JSON.stringify([
      ...JSON.parse(process.env.PUBLISH_RECONCILE_ARGV!), '--accept-absent',
    ]);
    let open = true;
    const revisions: string[] = [];
    const base = harness(() => false, (revisionDigest) => {
      revisions.push(revisionDigest);
      return revisions.length === 1 ? DENIED : { status: 'dispatched-and-reconciled', listingId: '147000000280' };
    });
    const dependencies: PublishAllDependencies = {
      ...base.dependencies,
      findUnresolvedCreate: () => (open ? { ...OPEN, reservedAtUtc: '2026-01-01T00:00:00.000Z' } : null),
      findUnresolvedRecovery: () => null,
      runStep: async (argv) => {
        if (argv[1] === 'reconcile') {
          base.steps.push([...argv]);
          // The zero-write reconcile closes the earlier attempt as missing.
          open = false;
          return { json: MISSING };
        }
        return base.dependencies.runStep!(argv);
      },
    };
    const { run } = startPublishAllRun('test', dependencies);
    await run;
    expect(getPublishAllStatus().items[0]).toMatchObject({ status: 'published', listingId: '147000000280' });
    const reconcile = base.steps.find((argv) => argv[1] === 'reconcile')!;
    expect(reconcile).toContain('--accept-absent');
    expect(reconcile).toContain(OPEN.jobId);
    expect(reconcile).toContain(revisions[0]);
    expect(base.steps.map((argv) => argv[1])).toEqual([
      'preflight-create', 'dispatch-create', 'reconcile', 'preflight-create', 'dispatch-create']);
    expect(base.saves).toEqual(['publish-all', 'publish-all-intent-refresh']);
  });

  it('never refreshes or cleans up an unpublished offer from the replay path', async () => {
    arm();
    armRecovery();
    const base = harness(() => false, () => DENIED);
    const dependencies: PublishAllDependencies = {
      ...base.dependencies,
      findUnresolvedCreate: () => OPEN,
      findUnresolvedRecovery: () => null,
      runStep: async (argv) => {
        if (argv[1] === 'reconcile') {
          base.steps.push([...argv]);
          return { json: { ...CHECK, status: 'unresolved', unresolvedCode: 'CREATE_OFFER_UNPUBLISHED', offerId: '1234' } };
        }
        return base.dependencies.runStep!(argv);
      },
    };
    const { run } = startPublishAllRun('test', dependencies);
    await run;
    const item = getPublishAllStatus().items[0]!;
    expect(item.status).toBe('skipped');
    expect(item.reason).toContain('unpublished offer');
    expect(item.reason).not.toContain('open the item');
    expect(base.saves).toEqual(['publish-all']);
    expect(base.steps.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create', 'reconcile']);
  });

  it.each([
    ['existing listing', { ...CHECK, status: 'reconciled', resolution: 'resolved_existing',
      effect: 'created_state_observed', listingId: '147000000280' }],
    ['mismatched attempt', { ...MISSING, attemptId: 'wrong' }],
    ['contradictory offer', { ...MISSING, offerId: '123' }],
    ['unknown outcome', null],
  ] as const)('does not retry on %s even if the ledger has since closed', async (_label, json) => {
    arm();
    armRecovery();
    const base = harness(() => false, () => DENIED);
    let open = true;
    const { run } = startPublishAllRun('test', {
      ...base.dependencies,
      findUnresolvedCreate: () => open ? OPEN : null,
      runStep: async (argv) => {
        if (argv[1] !== 'reconcile') return base.dependencies.runStep!(argv);
        base.steps.push([...argv]);
        open = false;
        return { json };
      },
    });
    await run;
    expect(getPublishAllStatus().items[0]!.status).toBe('skipped');
    expect(base.saves).toEqual(['publish-all']);
    expect(base.steps.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create', 'reconcile']);
  });

  it('requires a readable dispatch ledger before refreshing a used draft', async () => {
    arm();
    const base = harness(() => false, () => DENIED);
    const { run } = startPublishAllRun('test', { ...base.dependencies, findUnresolvedCreate: undefined });
    await run;
    expect(getPublishAllStatus().items[0]!.reason).toContain('could not be verified');
    expect(base.saves).toEqual(['publish-all']);
    expect(base.steps.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create']);
  });

  it('does not accept an absent result during the propagation window', async () => {
    arm();
    armRecovery();
    process.env.PUBLISH_RECONCILE_ARGV = JSON.stringify([
      ...JSON.parse(process.env.PUBLISH_RECONCILE_ARGV!), '--accept-absent',
    ]);
    const base = harness(() => false, () => DENIED);
    const { run } = startPublishAllRun('test', {
      ...base.dependencies, findUnresolvedCreate: () => ({ ...OPEN, reservedAtUtc: new Date().toISOString() }),
    });
    await run;
    expect(getPublishAllStatus().items[0]!.status).toBe('skipped');
    expect(base.saves).toEqual(['publish-all']);
    expect(base.steps.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create']);
  });

  it('incident #289: closes every open earlier attempt, then refreshes and publishes', async () => {
    arm();
    armRecovery();
    process.env.PUBLISH_RECONCILE_ARGV = JSON.stringify([
      ...JSON.parse(process.env.PUBLISH_RECONCILE_ARGV!), '--accept-absent',
    ]);
    // Two attempts are open on the ledger; the old code closed the newest
    // and then skipped with "still unconfirmed, wait" for the second.
    const ledger = [
      { ...OPEN, jobId: 'listing-create-job:289b', attemptId: 'listing-create-attempt:289b',
        reservedAtUtc: '2026-12-09T20:40:00.000Z' },
      { ...OPEN, reservedAtUtc: '2026-12-09T20:00:00.000Z' },
    ];
    const revisions: string[] = [];
    const base = harness(() => false, (revisionDigest) => {
      revisions.push(revisionDigest);
      return revisions.length === 1 ? DENIED : { status: 'dispatched-and-reconciled', listingId: '147000000289' };
    });
    const rechecks: number[] = [];
    const { run } = startPublishAllRun('test', {
      ...base.dependencies,
      findUnresolvedCreate: () => ledger[0] ?? null,
      findUnresolvedRecovery: () => null,
      scheduleWindowRecheck: (atMs) => { rechecks.push(atMs); },
      runStep: async (argv) => {
        if (argv[1] !== 'reconcile') return base.dependencies.runStep!(argv);
        base.steps.push([...argv]);
        const closed = ledger.shift()!;
        return { json: { ...MISSING, jobId: closed.jobId, attemptId: closed.attemptId } };
      },
    });
    await run;
    expect(getPublishAllStatus().items[0]).toMatchObject({ status: 'published', listingId: '147000000289' });
    expect(base.steps.map((argv) => argv[1])).toEqual([
      'preflight-create', 'dispatch-create', 'reconcile', 'reconcile', 'preflight-create', 'dispatch-create']);
    expect(rechecks).toEqual([]);
  });

  it('incident #289: an attempt inside its confirmation window schedules one re-check run', async () => {
    arm();
    armRecovery();
    process.env.PUBLISH_RECONCILE_ARGV = JSON.stringify([
      ...JSON.parse(process.env.PUBLISH_RECONCILE_ARGV!), '--accept-absent',
    ]);
    const reservedAtUtc = new Date(Date.now() - 15 * 60_000).toISOString();
    const base = harness(() => false, () => DENIED);
    const rechecks: number[] = [];
    const { run } = startPublishAllRun('test', {
      ...base.dependencies,
      findUnresolvedCreate: () => ({ ...OPEN, reservedAtUtc }),
      scheduleWindowRecheck: (atMs) => { rechecks.push(atMs); },
    });
    await run;
    const item = getPublishAllStatus().items[0]!;
    expect(item.status).toBe('skipped');
    expect(item.reason).toContain('re-checked automatically');
    expect(rechecks).toEqual([Date.parse(reservedAtUtc) + 60 * 60_000]);
    expect(base.saves).toEqual(['publish-all']);
    expect(base.steps.map((argv) => argv[1])).toEqual(['preflight-create', 'dispatch-create']);
  });

  it('incident #289: the window re-check only brings an ARMED schedule forward, once', () => {
    vi.useFakeTimers();
    try {
      delete process.env.PUBLISH_ALL_INTERVAL_MINUTES;
      scheduleWindowRecheck(Date.now() + 60_000);
      expect(vi.getTimerCount()).toBe(0);
      process.env.PUBLISH_ALL_INTERVAL_MINUTES = '300';
      scheduleWindowRecheck(Date.now() + 30 * 60_000);
      scheduleWindowRecheck(Date.now() + 10 * 60_000);
      expect(vi.getTimerCount()).toBe(1);
      // Publish All is not armed here, so the run cannot start; the re-check
      // retries a bounded number of times and then stops.
      vi.advanceTimersByTime(33 * 60_000);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(3 * 10 * 60_000);
      expect(vi.getTimerCount()).toBe(0);
      scheduleWindowRecheck(Date.now() + 60_000);
      delete process.env.PUBLISH_ALL_INTERVAL_MINUTES;
      vi.advanceTimersByTime(10 * 60_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cancelWindowRecheck();
      delete process.env.PUBLISH_ALL_INTERVAL_MINUTES;
      vi.useRealTimers();
    }
  });

  it('refreshes an unavailable workspace once and requires a new preflight', async () => {
    arm();
    let refreshes = 0;
    let dispatches = 0;
    const base = harness(() => false, () => ++dispatches === 1
      ? DENIED : { status: 'dispatched-and-reconciled', listingId: '147000000280' },
    (actor, number) => {
      if (actor === 'publish-all-intent-refresh' && number === 2) {
        throw Object.assign(new Error(), { code: 'LISTING_DRAFT_UNAVAILABLE', detail: 'workspace_stale' });
      }
      return false;
    });
    const { run } = startPublishAllRun('test', {
      ...base.dependencies, refreshSnapshot: async () => { refreshes += 1; return base.dependencies.getSnapshot!(); },
    });
    await run;
    expect(refreshes).toBe(1);
    expect(getPublishAllStatus().items[0]!.status).toBe('published');
    expect(base.steps.map((argv) => argv[1])).toEqual([
      'preflight-create', 'dispatch-create', 'preflight-create', 'dispatch-create']);
  });

  it('still skips, without looping, when the refreshed revision is replay-denied too', async () => {
    arm();
    const { dependencies, steps } = harness(() => false, () => DENIED);
    const { run } = startPublishAllRun('test', dependencies);
    await run;
    const item = getPublishAllStatus().items[0]!;
    expect(item.status).toBe('skipped');
    expect(item.reason).toContain('the next run retries it');
    expect(steps.filter((argv) => argv[1] === 'dispatch-create')).toHaveLength(2);
  });
});
