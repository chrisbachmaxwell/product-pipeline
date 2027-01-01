/**
 * L76: the watchdog's detection logic — the alarm surface L75 proved was
 * missing. Pure-function tests over the emergency shapes plus the runner's
 * persistence rule and diagnosis/escalation wiring, all with injected
 * dependencies (no network, no filesystem outside a temp state file).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateIncidentCandidates,
  getIncidents,
  incidentIssueMarker,
  matchOpenIncidentIssue,
  publishBlockCandidates,
  runWatchdogOnce,
  type Incident,
} from './incident-watchdog.js';
import { OPERATOR_DATA_SKIP_REASONS } from './publish-all.js';
import { publishVerificationNote, safeSpecificsNote } from './publish-specifics.js';

const NOW = Date.parse('2026-09-25T20:00:00.000Z');
const FRESH = new Date(NOW - 60_000).toISOString();

function row(sku: string, available: number | null, listingId: string | null) {
  return {
    shopify: { sku, title: sku, available, productStatus: 'ACTIVE' },
    ebay: { listingId },
  };
}

function activeRow(sku: string) {
  return {
    ...row(sku, 1, null), lifecycleStatus: 'active',
    ebay: { sku, listingId: '147000000009', activeMatchCount: 1 },
    audit: { verified: true, attentionReasons: [] },
  };
}

function agingSignals(...skus: string[]) {
  return {
    oldestUnresolvedOrder: null, unresolvedFulfillments: [], repeatedPriceFailures: [], repeatedEndFailures: [],
    unresolvedCreates: skus.map((sku) => ({
      sku, jobId: sku, reservedAtUtc: new Date(NOW - 2 * 3_600_000).toISOString(),
      latestCode: 'CREATE_SPECIFICS_MISMATCH' as const,
    })),
  };
}

describe('evaluateIncidentCandidates', () => {
  it('distinguishes live listing verification from failed publication using the latest check', () => {
    const signals = agingSignals('ACTIVE');
    const review = (latestCode: 'CREATE_SPECIFICS_MISMATCH' | 'CREATE_SPECIFICS_UNVERIFIED'
      | 'CREATE_DESCRIPTION_MISMATCH' | undefined) => evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [activeRow('ACTIVE')] },
      signals: { ...signals, unresolvedCreates: [{ ...signals.unresolvedCreates[0]!, latestCode }] },
      nowMs: NOW,
    })[0]!;
    expect(review('CREATE_SPECIFICS_MISMATCH').title).toContain('ACTIVE is live on eBay. Item specifics differ');
    expect(review('CREATE_DESCRIPTION_MISMATCH').title).toContain('description differs');
    expect(review('CREATE_SPECIFICS_UNVERIFIED').title).toContain('Verify item specifics');
    expect(review(undefined).title).toContain('Verify the listing');
    expect(review(undefined).detail).toContain('Do not publish again or clear the offer');
  });

  it('requires a fresh, unique exact active match to announce a live listing', () => {
    const live = activeRow('ACTIVE');
    for (const snapshot of [
      { observedAtUtc: FRESH, rows: [live], refreshFailed: true },
      { observedAtUtc: new Date(NOW - 6 * 60_000).toISOString(), rows: [live] },
      { observedAtUtc: FRESH, rows: [live, live] },
      { observedAtUtc: FRESH, rows: [{ ...live, lifecycleStatus: 'attention' }] },
      { observedAtUtc: FRESH, rows: [{ ...live, audit: { verified: false, attentionReasons: [] } }] },
      ...[{ sku: 'active' }, { activeMatchCount: 2 }, { listingId: null }, { restockOffer: {} }]
        .map((overrides) => ({ observedAtUtc: FRESH, rows: [{ ...live, ebay: { ...live.ebay, ...overrides } }] })),
    ]) {
      expect(evaluateIncidentCandidates({ snapshot, signals: agingSignals('ACTIVE'), nowMs: NOW })[0]?.title)
        .toBe('A publish for ACTIVE has been unresolved for over an hour');
    }
  });

  it('flags a zero-stock item whose eBay listing is still live as critical', () => {
    const candidates = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LEICA-1', 0, '147000000001')] },
      signals: { oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] },
      nowMs: NOW,
    });
    expect(candidates).toEqual([expect.objectContaining({
      code: 'OVERSELL_EXPOSURE', severity: 'critical', sku: 'LEICA-1',
    })]);
  });

  it('flags repeated end rejections — critical while live, warning once ended (L75)', () => {
    const signals = {
      oldestUnresolvedOrder: null,
      unresolvedCreates: [],
      unresolvedFulfillments: [],
      repeatedPriceFailures: [],
      repeatedEndFailures: [{ sku: 'LEICA-1', count: 34, lastAtUtc: FRESH }],
    };
    const live = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LEICA-1', 0, '147000000001')] },
      signals, nowMs: NOW,
    });
    expect(live.find((candidate) => candidate.code === 'END_DISPATCH_REJECTED'))
      .toMatchObject({ severity: 'critical' });
    // IN-STOCK churn (the 16437396 chronic zombie) must never page as a
    // sell-out emergency.
    const inStock = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LEICA-1', 106, '147000000001')] },
      signals, nowMs: NOW,
    });
    expect(inStock.find((candidate) => candidate.code === 'END_DISPATCH_REJECTED'))
      .toMatchObject({ severity: 'warning' });
    const ended = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LEICA-1', 0, null)] },
      signals, nowMs: NOW,
    });
    expect(ended.find((candidate) => candidate.code === 'END_DISPATCH_REJECTED'))
      .toMatchObject({ severity: 'warning' });
  });

  it('flags aging unresolved creates and stale snapshots as warnings', () => {
    const candidates = evaluateIncidentCandidates({
      snapshot: {
        observedAtUtc: new Date(NOW - 50 * 60_000).toISOString(),
        rows: [row('OK-1', 3, '147000000009'), row('STUCK-1', 1, null)],
      },
      signals: {
        oldestUnresolvedOrder: null,
        unresolvedFulfillments: [],
        repeatedPriceFailures: [],
        unresolvedCreates: [
          { sku: 'STUCK-1', jobId: 'j1', reservedAtUtc: new Date(NOW - 2 * 3_600_000).toISOString() },
          { sku: 'FRESH-1', jobId: 'j2', reservedAtUtc: new Date(NOW - 5 * 60_000).toISOString() },
          // Vanished SKU (sold+archived, no catalog row): bookkeeping, not
          // an incident.
          { sku: 'GONE-1', jobId: 'j3', reservedAtUtc: new Date(NOW - 9 * 3_600_000).toISOString() },
        ],
        repeatedEndFailures: [],
      },
      nowMs: NOW,
    });
    expect(candidates.map((candidate) => candidate.code).sort())
      .toEqual(['SNAPSHOT_STALE', 'UNRESOLVED_CREATE_AGING']);
    expect(candidates.find((candidate) => candidate.code === 'UNRESOLVED_CREATE_AGING')?.sku)
      .toBe('STUCK-1');
  });

  it('stays silent on a healthy store', () => {
    expect(evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('OK-1', 2, '147000000009'), row('OK-2', 1, null)] },
      signals: { oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] },
      nowMs: NOW,
    })).toEqual([]);
  });

  it('clears old publish warnings for freshly verified retained offers and resumes warning on restock', () => {
    const signals = {
      oldestUnresolvedOrder: null, unresolvedFulfillments: [], repeatedPriceFailures: [], repeatedEndFailures: [],
      unresolvedCreates: ['RETAINED', 'DRAFT'].map((sku) => ({
        sku, jobId: sku, reservedAtUtc: new Date(NOW - 2 * 3_600_000).toISOString(),
      })),
    };
    const rows = [
      { ...row('RETAINED', 0, null), lifecycleStatus: 'sold_out' },
      { ...row('DRAFT', 0, null), lifecycleStatus: 'attention' },
    ];
    const warned = (observedAtUtc: string, listingRows: typeof rows, refreshFailed = false) => evaluateIncidentCandidates({
      snapshot: { observedAtUtc, rows: listingRows, refreshFailed }, signals, nowMs: NOW,
    }).filter((candidate) => candidate.code === 'UNRESOLVED_CREATE_AGING').map((candidate) => candidate.sku);
    expect(warned(FRESH, rows)).toEqual(['DRAFT']);
    expect(warned(FRESH, rows, true)).toEqual(['RETAINED', 'DRAFT']);
    expect(warned(new Date(NOW - 6 * 60_000).toISOString(), rows)).toEqual(['RETAINED', 'DRAFT']);
    expect(warned(FRESH, [{ ...row('RETAINED', 1, null), lifecycleStatus: 'attention' }, rows[1]!]))
      .toEqual(['RETAINED', 'DRAFT']);
  });
});

describe('runWatchdogOnce', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

  function tempStateFile(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'incident-watchdog-'));
    roots.push(root);
    return path.join(root, 'incidents.json');
  }

  it('omits an intentional stop warning but keeps failed items from the partial run', async () => {
    const stateFile = tempStateFile();
    const run = (stopReason: string) => runWatchdogOnce({
      stateFile, now: () => NOW,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [] }),
      getLedgerSignals: () => agingSignals(),
      getPublishStatus: () => ({ state: 'stopped', stopReason, items: [
        { sku: 'A', title: 'A', status: 'failed', reason: 'Preflight refused A: CREATE_IDENTITY_MISMATCH' },
      ] }),
      diagnose: async () => 'Preflight failed', openIssue: async () => null, learningsContext: () => '',
    });
    await run('Stopped by the operator.');
    expect(getIncidents().map((item) => item.code)).toEqual(['PUBLISH_ITEM_BLOCKED']);
    await run('Three consecutive preflight failures');
    expect(getIncidents().map((item) => item.code)).toEqual(['PUBLISH_RUN_STOPPED', 'PUBLISH_ITEM_BLOCKED']);
  });

  it('keeps one warning per aging verification and retains other failures and the grouped issue', async () => {
    const issues: Incident[] = [];
    const reason = 'Live on eBay. Check item specifics (PRIVATE_FIELD) in Seller Hub.';
    await runWatchdogOnce({
      stateFile: tempStateFile(), now: () => NOW,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [activeRow('A'), activeRow('B')] }),
      getLedgerSignals: () => agingSignals('A', 'B'),
      getPublishStatus: () => ({ state: 'finished', stopReason: null, items: [
        { sku: 'A', title: 'A', status: 'failed', reason },
        { sku: 'B', title: 'B', status: 'failed', reason: 'eBay may have published this item. Check Seller Hub.' },
        { sku: 'C', title: 'C', status: 'failed', reason },
        { sku: 'D', title: 'D', status: 'failed', reason: 'Preflight refused D: CREATE_IDENTITY_MISMATCH' },
        { sku: 'A', title: 'A', status: 'failed', reason: 'Live on eBay. Check the description in Seller Hub.' },
      ] }),
      diagnose: async () => 'Verification pending',
      openIssue: async (incident) => { issues.push(incident); return null; },
      learningsContext: () => '',
    });
    expect(getIncidents().map((incident) => incident.sku)).toEqual(['A', 'B', 'C', 'D', 'A']);
    expect(getIncidents()[2]!.title).toContain('C — Live on eBay. Check item specifics');
    expect(getIncidents()[3]!.title).toContain('could not publish');
    expect(getIncidents()[4]!.title).toContain('Check the description');
    expect(issues[0]!.title).toContain('2 items');
    expect(JSON.stringify([issues, getIncidents()])).not.toContain('PRIVATE_FIELD');
  });

  it('requires oversell exposure to persist across two sightings, then diagnoses and escalates', async () => {
    const stateFile = tempStateFile();
    const diagnosed: Incident[] = [];
    const issues: Incident[] = [];
    const dependencies = {
      stateFile,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [row('LEICA-1', 0, '147000000001')] }),
      getLedgerSignals: () => ({ oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] }),
      diagnose: async (incident: Incident) => { diagnosed.push(incident); return 'WHAT HAPPENED: test'; },
      openIssue: async (incident: Incident) => { issues.push(incident); return 'https://github.com/x/y/issues/1'; },
      notify: async () => undefined,
      learningsContext: () => 'L75: ...',
    };
    await runWatchdogOnce({ ...dependencies, now: () => NOW });
    expect(getIncidents()).toEqual([]);        // first sighting: pending only
    await runWatchdogOnce({ ...dependencies, now: () => NOW + 9 * 60_000 });
    const incidents = getIncidents();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      code: 'OVERSELL_EXPOSURE',
      diagnosisState: 'done',
      diagnosis: 'WHAT HAPPENED: test',
      githubIssueUrl: 'https://github.com/x/y/issues/1',
    });
    expect(diagnosed).toHaveLength(1);
    expect(issues).toHaveLength(1);
  });

  it('sends a publish block to the fix agent without emailing the operator', async () => {
    const stateFile = tempStateFile();
    const issues: Incident[] = [];
    let notified = 0;
    await runWatchdogOnce({
      stateFile,
      now: () => NOW,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [] }),
      getLedgerSignals: () => ({ oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] }),
      getPublishStatus: () => ({ state: 'finished', stopReason: null, items: [
        { sku: 'X-1', title: 'X', status: 'failed', reason: 'Preflight refused X-1: CREATE_IDENTITY_MISMATCH' },
      ] }),
      diagnose: async () => 'WHAT HAPPENED: identity drift',
      openIssue: async (incident: Incident) => { issues.push(incident); return 'https://github.com/x/y/issues/2'; },
      notify: async () => { notified += 1; },
      learningsContext: () => '',
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'PUBLISH_ITEM_BLOCKED', severity: 'warning' });
    expect(notified).toBe(0);
  });

  it('shows a verified no-photos skip to the operator but never sends it to the fix agent (incident #194)', async () => {
    const stateFile = tempStateFile();
    let diagnosed = 0;
    const issues: Incident[] = [];
    await runWatchdogOnce({
      stateFile,
      now: () => NOW,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [] }),
      getLedgerSignals: () => ({ oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] }),
      getPublishStatus: () => ({ state: 'finished', stopReason: null, items: [
        { sku: 'SEL100400GM-U665', title: 'X', status: 'skipped', reason: OPERATOR_DATA_SKIP_REASONS[0] },
      ] }),
      diagnose: async () => { diagnosed += 1; return 'WHAT HAPPENED: no photos'; },
      openIssue: async (incident: Incident) => { issues.push(incident); return 'https://github.com/x/y/issues/3'; },
      notify: async () => undefined,
      learningsContext: () => '',
    });
    expect(getIncidents()).toEqual([expect.objectContaining({
      code: 'PUBLISH_ITEM_BLOCKED', sku: 'SEL100400GM-U665', operatorOnly: true, diagnosisState: 'none',
    })]);
    expect(getIncidents()[0]!.detail).toContain('only you can change');
    expect(diagnosed).toBe(0);
    expect(issues).toHaveLength(0);
  });

  it('files a recurring publish block once, not once per Publish All run (#236/#239/#241)', async () => {
    const stateFile = tempStateFile();
    const filed: Array<{ title: string; body: string; html_url: string }> = [];
    let diagnosed = 0;
    let runState: 'finished' | 'running' = 'finished';
    const reason = 'The SKU contains characters eBay refuses — rename it in Shopify (no slashes or spaces).';
    const dependencies = {
      stateFile,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [] }),
      getLedgerSignals: () => ({ oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] }),
      getPublishStatus: () => (runState === 'running'
        ? { state: 'running' as const, stopReason: null, items: [] }
        : { state: 'finished' as const, stopReason: null, items: [{ sku: 'ILCE6400/B-U641', title: 'X', status: 'skipped' as const, reason }] }),
      diagnose: async () => { diagnosed += 1; return 'WHAT HAPPENED: slash SKU'; },
      findOpenIssue: async (incident: Incident) => matchOpenIncidentIssue(incident, filed),
      openIssue: async (incident: Incident) => {
        const html_url = `https://github.com/x/y/issues/${236 + filed.length}`;
        filed.push({ title: `[incident] ${incident.title}`, body: `...\n${incidentIssueMarker(incident)}`, html_url });
        return html_url;
      },
      notify: async () => undefined,
      learningsContext: () => '',
    };
    await runWatchdogOnce({ ...dependencies, now: () => NOW });
    runState = 'running';                       // the next run drops the block from state
    await runWatchdogOnce({ ...dependencies, now: () => NOW + 5 * 60_000 });
    expect(getIncidents()).toEqual([]);
    runState = 'finished';                      // ...and the same block comes back
    await runWatchdogOnce({ ...dependencies, now: () => NOW + 10 * 60_000 });
    expect(filed).toHaveLength(1);
    expect(diagnosed).toBe(1);
    expect(getIncidents()[0]).toMatchObject({
      code: 'PUBLISH_ITEM_BLOCKED', diagnosisState: 'done', githubIssueUrl: 'https://github.com/x/y/issues/236',
    });
  });

  it('matches an open incident issue by marker or legacy exact title, never a PR or another incident', () => {
    const incident = { id: 'PUBLISH_ITEM_BLOCKED:The SKU <sku>', title: 'Publish All could not publish A/B: x' };
    expect(matchOpenIncidentIssue(incident, [
      { title: 'other', body: `b\n${incidentIssueMarker(incident)}`, html_url: 'u1' },
    ])).toBe('u1');
    expect(matchOpenIncidentIssue(incident, [
      { title: '[incident] Publish All could not publish A/B: x ', body: null, html_url: 'u2' },
    ])).toBe('u2');
    expect(matchOpenIncidentIssue(incident, [
      { title: '[incident] Publish All could not publish A/B: x', body: '', html_url: 'u3', pull_request: {} },
      { title: '[incident] Publish All could not publish C/D: x', body: incidentIssueMarker({ id: 'OTHER' }), html_url: 'u4' },
    ])).toBeNull();
    expect(incidentIssueMarker({ id: 'a --> b' })).not.toContain('a -->');
  });

  it('matches a publish block to an unmarked legacy issue for another SKU with the same cause (#243 vs #241)', () => {
    const reason = 'The SKU contains characters eBay refuses — rename it in Shopify (no slashes or spaces).';
    const [incident] = publishBlockCandidates([{ sku: 'ILCE-7CR/S-U046', status: 'skipped', reason }]);
    const legacy = {
      title: '[incident] Publish All could not publish ILCE6400/B-U641: The SKU contains characters eBay refuses — rename it in Shopify .',
      body: '**Code:** PUBLISH_ITEM_BLOCKED\n...\nOpened automatically by the incident watchdog (L76).',
      html_url: 'https://github.com/x/y/issues/241',
    };
    expect(matchOpenIncidentIssue(incident!, [legacy])).toBe(legacy.html_url);
    // A different cause, a marked issue for another id, or a non-publish
    // incident whose title happens to share the tail never match.
    const [other] = publishBlockCandidates([{ sku: 'ILCE-7CR/S-U046', status: 'skipped', reason: 'No photos in Shopify' }]);
    expect(matchOpenIncidentIssue(other!, [legacy])).toBeNull();
    expect(matchOpenIncidentIssue(incident!, [
      { ...legacy, body: `b\n${incidentIssueMarker({ id: 'PUBLISH_ITEM_BLOCKED:something else' })}` },
    ])).toBeNull();
    expect(matchOpenIncidentIssue(
      { id: 'SOLD_ITEM_BUYABLE:X', title: 'SOLD ITEM STILL BUYABLE ON EBAY: X' },
      [{ ...legacy, title: '[incident] Publish All could not publish A: SOLD ITEM STILL BUYABLE ON EBAY: X' }],
    )).toBeNull();
  });

  it('clears incidents when the condition resolves and stays quiet unarmed', async () => {
    const stateFile = tempStateFile();
    let rows = [row('LEICA-1', 0, '147000000001')];
    const dependencies = {
      stateFile,
      getSnapshot: async () => ({ observedAtUtc: FRESH, rows }),
      getLedgerSignals: () => ({ oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] }),
      diagnose: async () => { throw new Error('unarmed'); },
      openIssue: async () => null,
      notify: async () => undefined,
      learningsContext: () => '',
    };
    await runWatchdogOnce({ ...dependencies, now: () => NOW });
    await runWatchdogOnce({ ...dependencies, now: () => NOW + 9 * 60_000 });
    expect(getIncidents()).toHaveLength(1);
    expect(getIncidents()[0]!.diagnosisState).toBe('none'); // unarmed, not failed
    rows = [row('LEICA-1', 0, null)];                        // listing ended
    await runWatchdogOnce({ ...dependencies, now: () => NOW + 20 * 60_000 });
    expect(getIncidents()).toEqual([]);
  });
});

describe('ORDER_PIPELINE_BLOCKED (L77)', () => {
  it('flags an unresolved order observation older than 30 minutes as critical', () => {
    const candidates = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [] },
      signals: {
        oldestUnresolvedOrder: {
          orderId: '21-15190-74821',
          observedAtUtc: new Date(NOW - 40 * 3_600_000).toISOString(),
        },
        unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [],
      },
      nowMs: NOW,
    });
    expect(candidates).toEqual([expect.objectContaining({
      code: 'ORDER_PIPELINE_BLOCKED', severity: 'critical',
    })]);
    expect(candidates[0]!.title).toContain('21-15190-74821');
  });
  it('stays quiet inside the 30-minute import window', () => {
    expect(evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [] },
      signals: {
        oldestUnresolvedOrder: {
          orderId: '21-15190-74821',
          observedAtUtc: new Date(NOW - 5 * 60_000).toISOString(),
        },
        unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [],
      },
      nowMs: NOW,
    })).toEqual([]);
  });
});

describe('order import rate-limit reporting', () => {
  const fifth = NOW - 40 * 60_000;
  const order = {
    orderId: '19-12345-98765', observedAtUtc: new Date(NOW - 35 * 60_000).toISOString(),
    sourceCreatedMs: NOW - 8 * 3_600_000, fifthLatestIntentMs: fifth,
  };
  function evaluate(code: string, lastSeenMs: number, fifthLatestIntentMs: number | null = fifth) {
    return evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [] },
      signals: { oldestUnresolvedOrder: { ...order, fifthLatestIntentMs },
        unresolvedCreates: [], unresolvedFulfillments: [], repeatedEndFailures: [], repeatedPriceFailures: [] },
      nowMs: NOW,
      getOrderFailure: () => ({ code, atUtc: new Date(lastSeenMs).toISOString() }),
    })[0];
  }
  it('reports a verified active hourly limit as a queued order', () => {
    expect(evaluate('MIGRATION_STORE_ORDER_RATE_LIMITED', NOW - 60_000))
      .toMatchObject({ code: 'ORDER_IMPORT_RATE_WAIT', severity: 'warning' });
  });
  it('keeps the critical alarm for missing capacity evidence, a different failure or stopped polling', () => {
    for (const incident of [
      evaluate('MIGRATION_STORE_ORDER_RATE_LIMITED', NOW - 60_000, null),
      evaluate('MIGRATION_STORE_ORDER_RATE_LIMITED', NOW - 12 * 60_000),
      evaluate('MIGRATION_STORE_ORDER_RATE_LIMITED', NOW - 8 * 60_000, NOW - 67 * 60_000),
      evaluate('SHOPIFY_READ_FAILED', NOW - 60_000),
    ]) expect(incident).toMatchObject({ code: 'ORDER_PIPELINE_BLOCKED', severity: 'critical' });
  });
});

describe('PRICE_SYNC_REJECTED (L87)', () => {
  it('pages critical when eBay rejects price updates for a live listing', () => {
    const candidates = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LENS-5', 2, '147520586676')] },
      signals: {
        oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [],
        repeatedEndFailures: [],
        repeatedPriceFailures: [{ sku: 'LENS-5', count: 11, lastAtUtc: FRESH }],
      },
      nowMs: NOW,
    });
    const incident = candidates.find((candidate) => candidate.code === 'PRICE_SYNC_REJECTED');
    expect(incident).toMatchObject({ severity: 'critical' });
    expect(incident!.detail).toContain('old price');
  });
  it('downgrades to warning once the listing is no longer live', () => {
    const candidates = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LENS-5', 2, null)] },
      signals: {
        oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [],
        repeatedEndFailures: [],
        repeatedPriceFailures: [{ sku: 'LENS-5', count: 4, lastAtUtc: FRESH }],
      },
      nowMs: NOW,
    });
    expect(candidates.find((candidate) => candidate.code === 'PRICE_SYNC_REJECTED'))
      .toMatchObject({ severity: 'warning' });
  });
  it('quotes THIS listing\'s latest non-empty price rejection, never a blank (#209)', () => {
    const providerRejections = [
      { call: 'ReviseInventoryStatus', listingId: '147521467887', reason: '[21919188] Older reason.', atUtc: FRESH },
      { call: 'ReviseInventoryStatus', listingId: '147521467887', reason: '', atUtc: FRESH },
      { call: 'ReviseInventoryStatus', listingId: '147000000001', reason: 'Another listing.', atUtc: FRESH },
      { call: 'EndFixedPriceItem', listingId: '147521467887', reason: 'An end, not a price.', atUtc: FRESH },
    ];
    const evaluate = (rejections: unknown) => evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LENS-9', 1, '147521467887')] },
      signals: {
        oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [],
        repeatedEndFailures: [],
        repeatedPriceFailures: [{ sku: 'listing 147521467887', count: 3, lastAtUtc: FRESH }],
      },
      nowMs: NOW,
      providerRejections: rejections,
    }).find((candidate) => candidate.code === 'PRICE_SYNC_REJECTED')!;
    expect(evaluate(providerRejections).detail)
      .toContain("eBay's own reason for the most recent rejection: [21919188] Older reason.");
    const blank = evaluate([{ call: 'ReviseInventoryStatus', reason: '', atUtc: FRESH }]).detail;
    expect(blank).not.toMatch(/rejection: $/u);
    expect(blank).toContain('EBAY_TRADING_REJECTED lines naming item=147521467887');
  });

  const SALE_REASON = '[21919248] The price for this item cannot be updated since it is a part of a sale.: '
    + 'The price for this item cannot be updated since it is a part of a sale. If you wish to update the '
    + 'price of this item, please remove it from sale, or use a sale setting that will always allow price updates.';
  const saleSignals = {
    oldestUnresolvedOrder: null, unresolvedCreates: [], unresolvedFulfillments: [],
    repeatedEndFailures: [],
    repeatedPriceFailures: [{ sku: 'listing 147487396129', count: 3, lastAtUtc: FRESH }],
  };
  const saleRejections = [
    { call: 'ReviseInventoryStatus', listingId: '147487396129', reason: SALE_REASON, atUtc: FRESH },
  ];

  it('names a price-locking markdown sale as an operator-only listing setting (#221)', () => {
    const incident = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LENS-7', 1, '147487396129')] },
      signals: saleSignals,
      nowMs: NOW,
      providerRejections: saleRejections,
    }).find((candidate) => candidate.code === 'PRICE_SYNC_REJECTED')!;
    expect(incident).toMatchObject({ severity: 'critical', operatorOnly: true });
    expect(incident.detail).toContain('markdown sale');
    expect(incident.detail).toContain('Marketing > Promotions');
    expect(incident.detail).not.toContain('Set the price manually on eBay');
    expect(incident.detail).toContain('[21919248]');
    // Any other refusal stays a pipeline incident for the fix agent.
    const other = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LENS-7', 1, '147487396129')] },
      signals: saleSignals,
      nowMs: NOW,
      providerRejections: [{ ...saleRejections[0], reason: '[23004] Best Offer auto accept.' }],
    }).find((candidate) => candidate.code === 'PRICE_SYNC_REJECTED')!;
    expect(other.operatorOnly).toBeUndefined();
  });

  it('classifies the same sale lock from the Best Offer price-write path', () => {
    const incident = evaluateIncidentCandidates({
      snapshot: { observedAtUtc: FRESH, rows: [row('LENS-7', 1, '147487396129')] },
      signals: saleSignals,
      nowMs: NOW,
      providerRejections: [{
        call: 'ReviseFixedPriceItem', listingId: '147487396129', reason: SALE_REASON, atUtc: FRESH,
      }],
    }).find((candidate) => candidate.code === 'PRICE_SYNC_REJECTED')!;
    expect(incident).toMatchObject({ severity: 'critical', operatorOnly: true });
    expect(incident.detail).toContain('Marketing > Promotions');
    expect(incident.detail).toContain('[21919248]');
    expect(incident.detail).not.toContain('The price for this item cannot be updated');
  });

  it('alerts the operator about a markdown-sale lock but never sends it to the fix agent (#221)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'incident-watchdog-'));
    try {
      let diagnosed = 0;
      let notified = 0;
      const issues: Incident[] = [];
      await runWatchdogOnce({
        stateFile: path.join(root, 'incidents.json'),
        now: () => NOW,
        getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [row('LENS-7', 1, '147487396129')] }),
        getLedgerSignals: () => saleSignals,
        getProviderRejections: () => saleRejections,
        diagnose: async () => { diagnosed += 1; return 'WHAT HAPPENED: sale'; },
        openIssue: async (incident: Incident) => { issues.push(incident); return 'https://github.com/x/y/issues/4'; },
        notify: async () => { notified += 1; },
        learningsContext: () => '',
      });
      expect(getIncidents()).toEqual([expect.objectContaining({
        code: 'PRICE_SYNC_REJECTED', operatorOnly: true, diagnosisState: 'none',
      })]);
      expect(diagnosed).toBe(0);
      expect(issues).toHaveLength(0);
      expect(notified).toBe(1); // the live listing's price is wrong: the operator still hears once
      // The sale lock is lifted but eBay now refuses for a code-fixable
      // reason: the persisted operator-only flag must not keep it from the
      // fix agent.
      await runWatchdogOnce({
        stateFile: path.join(root, 'incidents.json'),
        now: () => NOW + 5 * 60_000,
        getSnapshot: async () => ({ observedAtUtc: FRESH, rows: [row('LENS-7', 1, '147487396129')] }),
        getLedgerSignals: () => saleSignals,
        getProviderRejections: () => [{ ...saleRejections[0], reason: '[23004] Best Offer auto accept.' }],
        diagnose: async () => { diagnosed += 1; return 'WHAT HAPPENED: best offer'; },
        openIssue: async (incident: Incident) => { issues.push(incident); return 'https://github.com/x/y/issues/5'; },
        notify: async () => { notified += 1; },
        learningsContext: () => '',
      });
      expect(getIncidents()[0]!.operatorOnly).toBeUndefined();
      expect(diagnosed).toBe(1);
      expect(issues).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('PUBLISH_ITEM_BLOCKED (self-healing publish path)', () => {
  it('names the differing fixed-label specifics per SKU without changing the incident id (#326)', () => {
    const mismatch = (differences: unknown[]) => publishVerificationNote({
      listingId: '123456789012', unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', specificsStatus: 'mismatch',
      specificsDifferences: differences,
    })!;
    const items = [
      { sku: 'SEL85F18-U969', status: 'failed', reason: mismatch([{ field: 'Focal Length', source: 'listing', reason: 'catalog' }]) },
      { sku: 'A031E-U765', status: 'failed', reason: mismatch([
        { field: 'Model', source: 'listing', reason: 'different' },
        { field: 'PRIVATE_KEY', source: 'inventory', reason: 'missing' }]) },
      // Hand-built text outside the exact grammar is never echoed.
      { sku: 'X-1', status: 'failed', reason: 'Live on eBay. Check item specifics (SECRET 99 differs on listing) in Seller Hub. Do not publish again or clear the offer.' },
      ...Array.from({ length: 7 }, (_, index) => ({ sku: 'N-' + index, status: 'failed', reason: mismatch([]) })),
    ];
    const [block] = publishBlockCandidates(items);
    expect(block!.id).toBe('PUBLISH_ITEM_BLOCKED:Live on eBay. Check item specifics');
    expect(block!.title).toBe('10 items — Live on eBay. Check item specifics in Seller Hub. Do not publish again.');
    expect(block!.detail).toContain('- SEL85F18-U969: Live on eBay. Check item specifics (Focal Length catalog differs on listing)');
    expect(block!.detail).toContain('- A031E-U765: Live on eBay. Check item specifics (Model differs on listing, Other field missing on inventory)');
    expect(block!.detail).toContain('- X-1: Live on eBay. Check item specifics\n');
    expect(block!.detail).toContain('- and 2 more');
    expect(block!.detail).not.toMatch(/PRIVATE_KEY|SECRET|123456789012/);
  });

  it('accepts only the exact note grammar', () => {
    const tail = ' in Seller Hub. Do not publish again or clear the offer.';
    expect(safeSpecificsNote('Live on eBay. Check item specifics (Brand missing on inventory)' + tail)).toBe('Brand missing on inventory');
    expect(safeSpecificsNote('Live on eBay. Check item specifics (Brand missing on ebay)' + tail)).toBeNull();
    expect(safeSpecificsNote('Live on eBay. Check item specifics (Brand missing on listing), x' + tail)).toBeNull();
    expect(safeSpecificsNote('Live on eBay. Check item specifics (A missing on listing, B missing on listing, C missing on listing, D missing on listing)' + tail)).toBeNull();
    expect(safeSpecificsNote('Live on eBay. Check item specifics' + tail)).toBeNull();
  });

  it('asks for verification without suggesting another publish for possible or confirmed listings', () => {
    const blocks = publishBlockCandidates([
      { sku: 'A', status: 'failed', reason: 'Live on eBay. Check the description in Seller Hub.' },
      { sku: 'B', status: 'failed', reason: 'eBay may have published this item. Check Seller Hub.' },
    ]);
    expect(blocks[0]!.title).toContain('Live on eBay. Check the description');
    expect(blocks[1]!.title).toContain('Verify the listing');
    expect(JSON.stringify(blocks)).not.toMatch(/could not publish|next run publishes/);
  });
  it('groups items by root cause and ignores published ones', () => {
    const candidates = publishBlockCandidates([
      { sku: 'A-1', status: 'published' },
      { sku: '82-25-VND-ED2-U001', status: 'failed', reason: 'Preflight refused 82-25-VND-ED2-U001: CREATE_IDENTITY_MISMATCH' },
      { sku: 'B-2', status: 'failed', reason: 'Preflight refused B-2: CREATE_IDENTITY_MISMATCH' },
      { sku: 'C-3', status: 'skipped', reason: 'eBay requires Mount for this category (Item specifics written by the agent: Type = Zoom; the rest were not certain) — open the item.' },
      { sku: 'D-4', status: 'skipped', reason: 'eBay requires Focal Length, Type for this category — open the item.' },
    ]);
    expect(candidates.map((candidate) => candidate.id)).toEqual([
      'PUBLISH_ITEM_BLOCKED:CREATE_IDENTITY_MISMATCH',
      'PUBLISH_ITEM_BLOCKED:eBay requires <aspects> for this category — open the item.',
    ]);
    expect(candidates[0]).toMatchObject({ severity: 'warning', sku: '82-25-VND-ED2-U001' });
    expect(candidates[0]!.title).toContain('2 items');
    expect(candidates[0]!.detail).toContain('B-2: Preflight refused B-2: CREATE_IDENTITY_MISMATCH');
  });

  it('marks a group operator-only only when every item is verified store data', () => {
    const [photos] = OPERATOR_DATA_SKIP_REASONS;
    expect(publishBlockCandidates([{ sku: 'A-1', status: 'skipped', reason: photos }])[0])
      .toMatchObject({ operatorOnly: true });
    expect(publishBlockCandidates([
      { sku: 'A-1', status: 'failed', reason: 'Preflight refused A-1: CREATE_IDENTITY_MISMATCH' },
    ])[0]).toMatchObject({ operatorOnly: false });
  });

  it('is silent when every item published', () => {
    expect(publishBlockCandidates([{ sku: 'A-1', status: 'published' }])).toEqual([]);
  });
});
