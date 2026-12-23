import type { PriceResyncReport, PriceResyncStatus } from '../shared/price-resync.js';
import type { SweepRunner } from './inventory-sweep-trigger.js';
import { info, warn } from '../utils/logger.js';

// Only the operator's existing price command is eligible. No arguments
// come from the browser. The CLI enforces the pinned scope and owner.
export function isArmedPriceSweep(argv: readonly string[] | null): boolean {
  if (!argv || argv[0]?.startsWith('-') || !/(?:^|\/)dist\/price-inventory-admin\/index\.js$/u.test(argv[0])
    || argv[1] !== 'align-sweep' || !argv.includes('--confirm-sweep')
    || !argv.some(arg => /^--confirm-scope(?:=|$)/u.test(arg))) return false;
  const fields = argv.filter(arg => arg === '--field' || arg.startsWith('--field='));
  return fields.length === 1
    && (fields[0] === '--field=price' || (fields[0] === '--field' && argv[argv.indexOf('--field') + 1] === 'price'))
    && !argv.some(arg => arg === '--' || /^--(?:end-at-zero|relist-on-restock|restock-target|suspected-only)(?:=|$)/u.test(arg));
}

const MAX_EXAMPLES = 10;

// The CLI counts a provider acceptance as aligned. The operator should
// see "updated" only for a price actually observed on the exact target.
export function priceReport(stdout: string): PriceResyncReport | undefined {
  const line = stdout.split('\n').find(entry => entry.startsWith('{'));
  if (!line) return;
  try {
    const result = JSON.parse(line);
    const { command, status, field, mode, candidates, scanned, skippedNoDrift, aligned, failed, results } = result;
    if (command !== 'align-sweep' || field !== 'price' || mode !== 'full'
      || status !== (failed === 0 ? 'swept' : 'swept-with-failures')
      || ![candidates, scanned, skippedNoDrift, aligned, failed].every(n => Number.isSafeInteger(n) && n >= 0)
      || candidates < scanned || scanned !== skippedNoDrift + aligned + failed
      || !Array.isArray(results) || results.length !== aligned + failed) return;

    const updated: string[] = [];
    const unconfirmed: string[] = [];
    const issues: string[] = [];
    for (const item of results) {
      const sku = item?.sku;
      if (typeof sku !== 'string' || !/^[^\u0000-\u001f\u007f]{1,128}$/u.test(sku)) return;
      if (item.providerDispatchReported === true && item.field === 'price') {
        if (item.status === 'dispatched-and-reconciled' && item.resolution === 'resolved_existing'
          && item.effect === 'effect_observed') updated.push(sku);
        else unconfirmed.push(sku);
      } else if (['skipped', 'denied', 'provider-rejected'].includes(item.status)) {
        issues.push(sku);
      } else return;
    }
    if (issues.length !== failed) return;
    return {
      checked: scanned, unchanged: skippedNoDrift, updated: updated.length,
      unconfirmed: unconfirmed.length, failed, remaining: candidates - scanned,
      updatedSkus: updated.slice(0, MAX_EXAMPLES), unconfirmedSkus: unconfirmed.slice(0, MAX_EXAMPLES),
      failedSkus: issues.slice(0, MAX_EXAMPLES),
    };
  } catch {
    return;
  }
}

// Single replica, shared by Home, Listings and every signed-in operator.
// Remember only this process's last manual run, never raw CLI results.
export function createPriceResync(run: SweepRunner | null, now: () => number = Date.now) {
  let status: PriceResyncStatus = { state: run ? 'idle' : 'disabled' };
  let lastRequest = Number.NEGATIVE_INFINITY;

  async function execute(sweep: SweepRunner, startedAtUtc: string, refresh: () => Promise<unknown>) {
    const result = await sweep().catch(() => null);
    const completedAtUtc = new Date(now()).toISOString();
    if (result?.ok && result.report) {
      status = { state: 'finished', startedAtUtc, completedAtUtc, report: result.report };
    } else {
      status = { state: 'unconfirmed', startedAtUtc, completedAtUtc };
      warn('MANUAL_PRICE_SWEEP_UNCONFIRMED');
    }
    // Refresh the UI separately. A missed display refresh must never replay a write.
    void refresh().catch(() => warn('MANUAL_PRICE_CATALOG_REFRESH_FAILED'));
  }

  return {
    status: (): PriceResyncStatus => status,
    start(actorDigest: string, refresh: () => Promise<unknown>): PriceResyncStatus | 'rate-limited' {
      if (!run || status.state === 'running') return status;
      const requested = now();
      if (requested - lastRequest < 60_000) return 'rate-limited';
      lastRequest = requested;
      status = { state: 'running', startedAtUtc: new Date(requested).toISOString() };
      info(`[Price Alignment] manual request actor=${actorDigest}`);
      void execute(run, status.startedAtUtc, refresh);
      return status;
    },
  };
}
