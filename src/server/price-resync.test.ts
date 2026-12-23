import { describe, expect, it, vi } from 'vitest';
import { createInventorySweepTrigger, type SweepRunner } from './inventory-sweep-trigger.js';
import { isArmedPriceSweep, priceReport } from './price-resync.js';

const priceCommand = [
  'dist/price-inventory-admin/index.js', 'align-sweep', '--migration-store', '/data/test.sqlite',
  '--confirm-scope', 'sha256:' + 'a'.repeat(64), '--confirm-sweep', '--field', 'price',
];
const verified = {
  sku: 'CAM-1', status: 'dispatched-and-reconciled', field: 'price', providerDispatchReported: true,
  resolution: 'resolved_existing', effect: 'effect_observed', jobId: 'private-job', intentKey: 'private-intent',
};
const sweep = {
  command: 'align-sweep', status: 'swept', field: 'price', mode: 'full',
  candidates: 3, scanned: 3, aligned: 1, skippedNoDrift: 2, failed: 0, results: [verified],
};
const completed = { ok: true, summary: 'swept', report: priceReport(JSON.stringify(sweep))! };
const tick = () => new Promise(resolve => setImmediate(resolve));
const refresh = async () => undefined;

describe('manual price sync boundary', () => {
  it('accepts only the configured, confirmed price sweep', () => {
    expect(isArmedPriceSweep(priceCommand)).toBe(true);
    expect(isArmedPriceSweep(['/app/' + priceCommand[0], ...priceCommand.slice(1), '--max-actions', '10'])).toBe(true);
    expect(isArmedPriceSweep([...priceCommand.slice(0, -2), '--field=price'])).toBe(true);
    for (const argv of [null, [], priceCommand.slice(0, -1), ['-e', ...priceCommand.slice(1)],
      ['dist/cli.js', ...priceCommand.slice(1)], priceCommand.filter(x => x !== '--confirm-sweep'),
      [...priceCommand.slice(0, -1), 'quantity'], [...priceCommand, '--field', 'quantity'],
      ...['--field=quantity', '--suspected-only', '--relist-on-restock', '--end-at-zero', '--restock-target=x', '--']
        .map(flag => [...priceCommand, flag])]) {
      expect(isArmedPriceSweep(argv)).toBe(false);
    }
  });

  it('shows confirmed, pending, failed and unscanned separately without leaking CLI output', () => {
    const report = priceReport(JSON.stringify({
      ...sweep, status: 'swept-with-failures', candidates: 21, scanned: 7, failed: 3, aligned: 2,
      results: [verified, { ...verified, sku: 'CAM-2', status: 'dispatched-unresolved', resolution: null },
        { sku: 'CAM-3', status: 'denied', code: 'private error' }, { sku: 'CAM-4', status: 'provider-rejected' },
        { sku: 'CAM-5', status: 'skipped' }],
    }));
    expect(report).toEqual({
      checked: 7, unchanged: 2, updated: 1, failed: 3, unconfirmed: 1, remaining: 14,
      updatedSkus: ['CAM-1'], unconfirmedSkus: ['CAM-2'], failedSkus: ['CAM-3', 'CAM-4', 'CAM-5'],
    });
    const many = priceReport(JSON.stringify({
      ...sweep, candidates: 14, scanned: 14, aligned: 12,
      results: Array.from({ length: 12 }, (_, i) => ({ ...verified, sku: 'CAM-' + i })),
    }));
    expect(many?.updated).toBe(12);
    expect(many?.updatedSkus.length).toBe(10);
  });

  it('cannot infer an update from a missing summary or inconsistent counters', () => {
    for (const raw of ['', '{bad', 'null', ...[{ mode: 'partial' }, { field: 'quantity' }, { status: 'denied' },
      { scanned: 4 }, { aligned: -1 }, { results: [] }, { results: [null] },
      { results: [{ ...verified, sku: 'test\nrequest' }] }].map(x => JSON.stringify({ ...sweep, ...x }))]) {
      expect(priceReport(raw)).toBeUndefined();
    }
  });
});

describe('manual price sync scheduling', () => {
  function harness(run: SweepRunner) {
    const timers: Array<() => void> = [];
    let time = 100;
    const trigger = createInventorySweepTrigger({
      runSweep: run, runFullSweep: run, manualPriceSync: true,
      followUpMs: null, debounceMs: 300_000, minFastIntervalMs: 7_200_000,
      now: () => time, setTimer: callback => timers.push(callback), writeDueState: vi.fn(),
    });
    return { ...trigger, fire: () => timers.shift()!(), minute: () => { time += 60_000; } };
  }

  it('runs immediately, coalesces duplicate clicks and supersedes only the old webhook timer', async () => {
    const run = vi.fn<SweepRunner>().mockResolvedValue(completed);
    const h = harness(run);
    h.notifyInventoryChanged();
    const started = h.priceResync.start('operator', refresh);
    expect(started).toMatchObject({ state: 'running' });
    expect(h.priceResync.start('second', refresh)).toEqual(started);
    expect(run).toHaveBeenCalledTimes(1);
    await tick();
    h.notifyInventoryChanged();
    h.fire();
    expect(run).toHaveBeenCalledTimes(1);
    expect(h.priceResync.status()).toMatchObject({ state: 'finished', report: completed.report });
    expect(h.priceResync.start('second', refresh)).toBe('rate-limited');
    h.fire();
    expect(run).toHaveBeenCalledTimes(2);
    await tick();
    h.minute();
    h.priceResync.start('operator', refresh);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('takes a fresh pass after an automatic run and serializes timer and mid-run updates', async () => {
    let release!: () => void;
    const run = vi.fn<SweepRunner>().mockImplementation(() => new Promise(resolve => {
      release = () => resolve(completed);
    }));
    const h = harness(run);
    h.notifyInventoryChanged();
    h.fire();
    h.priceResync.start('operator', refresh);
    h.priceResync.start('operator', refresh);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    expect(h.priceResync.status().state).toBe('running');
    h.notifyInventoryChanged();
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await tick();
    expect(h.priceResync.status().state).toBe('finished');
    expect(run).toHaveBeenCalledTimes(3);
    release();
    await tick();
  });

  it('prevents a queued webhook timer from overlapping a manual pass', async () => {
    const run = vi.fn<SweepRunner>().mockResolvedValue(completed);
    const h = harness(run);
    h.notifyInventoryChanged();
    h.priceResync.start('operator', refresh);
    h.fire();
    expect(run).toHaveBeenCalledTimes(1);
    await tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('preserves a previously scheduled check when the manual run was incomplete', async () => {
    const run = vi.fn<SweepRunner>().mockResolvedValue(completed).mockResolvedValueOnce({
      ...completed, report: { ...completed.report, remaining: 3 },
    });
    const h = harness(run);
    h.notifyInventoryChanged();
    h.priceResync.start('operator', refresh);
    h.fire();
    expect(run).toHaveBeenCalledTimes(1);
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    expect(h.priceResync.status()).toMatchObject({ state: 'finished', report: { remaining: 3 } });
  });

  it('does not replay an uncertain outcome or expose the inventory runner', async () => {
    const run = vi.fn<SweepRunner>().mockResolvedValue({ ok: false, summary: 'timeout' });
    const disabled = createInventorySweepTrigger({ runFullSweep: run });
    expect(disabled.priceResync.start('operator', refresh)).toEqual({ state: 'disabled' });
    const h = harness(run);
    h.priceResync.start('operator', refresh);
    await tick();
    expect(h.priceResync.status().state).toBe('unconfirmed');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
