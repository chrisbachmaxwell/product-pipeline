/**
 * Event-driven inventory alignment: a verified Shopify inventory webhook
 * triggers an operator-configured alignment command.
 *
 * WHY THIS EXISTS. Marketplace Connect's inventory sync was switched off when
 * `inventory` ownership moved to product_pipeline. Without a replacement, an
 * item selling in-store never decrements eBay and a one-of-one listing
 * oversells. Polling for that is expensive — a full sweep is ~117 eBay reads —
 * so the change signal has to come from Shopify instead.
 *
 * WHAT THIS DOES NOT DO. The server never writes to a provider, and it holds
 * no knowledge of the migration store, the scope key, or the alignment flags:
 * a boundary test asserts nothing in `src/server` references the migration
 * store, and that guard is correct. The whole command lives in
 * INVENTORY_SWEEP_ARGV, supplied by the operator. This module only decides
 * WHEN to run it and guarantees it never runs concurrently with itself.
 *
 * That is a deliberate reading of the writer quarantine: the server may
 * trigger a write, never perform one, and never describe one.
 *
 * OFF BY DEFAULT. Nothing dispatches on deploy. With INVENTORY_SWEEP_ARGV
 * unset the trigger is inert, so shipping this changes no behavior until an
 * operator opts in. The ownership kill switch still applies underneath:
 * recording `inventory` back to `paused` makes every spawned run deny before
 * it touches anything.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { info, warn } from '../utils/logger.js';
import type { PriceResyncReport } from '../shared/price-resync.js';
import { createPriceResync, isArmedPriceSweep, priceReport } from './price-resync.js';

/**
 * Where the last full-sweep completion is recorded. On the volume so it
 * survives restarts and redeploys — an in-memory timer would be reset by every
 * deploy, letting a busy day postpone the backstop indefinitely. Operator
 * supplied, so this module holds no knowledge of the data layout.
 */
function statePathFromEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[name];
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

function readStateMs(envName: string): number | null {
  const statePath = statePathFromEnv(envName);
  if (statePath === null) return null;
  try {
    const parsed = Number(fs.readFileSync(statePath, 'utf8').trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeStateMs(envName: string, completedAtMs: number): void {
  const statePath = statePathFromEnv(envName);
  if (statePath === null) return;
  fs.writeFileSync(statePath, String(completedAtMs), 'utf8');
}

export function readLastFullSweepMs(): number | null {
  return readStateMs('INVENTORY_FULL_SWEEP_STATE_PATH');
}

export function writeLastFullSweepMs(completedAtMs: number): void {
  writeStateMs('INVENTORY_FULL_SWEEP_STATE_PATH', completedAtMs);
}

/** Coalesce a burst of webhooks (a multi-line order moves several items). */
const DEBOUNCE_MS = 5_000;

/**
 * One confirmation sweep after each webhook-triggered run.
 *
 * The sweep process captures Shopify itself, seconds after the webhook -- and
 * Shopify's variant reads are eventually consistent, so that capture can still
 * carry the PRE-change quantity. Then the very change that queued the sweep is
 * invisible to it: observed in production 2026-09-08, a 3 -> 0 sell-out whose
 * sweep reported the item skippedNoDrift while eBay kept selling it. Earlier
 * tests masked this because capture-failure retries happened to delay the
 * sweep past the consistency window; making the path faster surfaced it.
 *
 * So every webhook-triggered sweep is followed by exactly one more, this much
 * later. If the first capture was already fresh the follow-up is nearly free:
 * belief-gated selection reads eBay only for listings that still disagree.
 * The budget is reset by webhooks and only ever spent by completed runs, so
 * follow-ups can never chain into a loop.
 */
const FOLLOW_UP_MS = 45_000;
/**
 * Retries for a run that never produced a summary.
 *
 * The catalog capture fails transiently in production — LISTING_CATALOG_
 * SHOPIFY_CAPTURE_FAILED and LISTING_CATALOG_INVENTORY_CAPTURE_FAILED are both
 * observed — and a sweep that dies that way emits nothing. Without a retry a
 * single blip silently drops the inventory change until the next full sweep,
 * which is exactly the oversell gap this whole path exists to close.
 *
 * Only whole-process failures retry. A run that produced a summary already
 * did its work and is never repeated, so retries can never multiply provider
 * writes.
 */
/**
 * Failing listings named in a single summary line. A sweep is capped at 50
 * actions, so this bounds the log line without hiding a systemic failure:
 * the counters still report the true total.
 */
const MAX_LOGGED_FAILURES = 8;

const RUN_MAX_ATTEMPTS = 4;
/**
 * Linear backoff step between attempts: 5s, 10s, 15s.
 *
 * The target is the incumbent's behaviour -- an inventory change reaching eBay
 * in about 30 seconds -- and a retry schedule is part of that budget, not
 * separate from it. An earlier 20s step meant two transient capture failures
 * pushed a real change past two minutes, which reads to a seller as simply
 * broken. Four attempts inside ~30s of waiting beats three spread over a
 * minute: the failures being absorbed are brief Shopify read blips, so trying
 * sooner is both faster and likelier to land.
 */
const RUN_RETRY_BASE_MS = 5_000;
/** A run that has not finished in this long is treated as stuck. */
const RUN_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ARGV_ENTRIES = 40;

/** Topics that can change sellable stock. Anything else is ignored. */
const INVENTORY_TOPICS = Object.freeze([
  'inventory_levels/update',
  'inventory_levels/connect',
  'inventory_levels/disconnect',
  'inventory_items/update',
]);

export function isInventoryTopic(rawTopic: string | undefined): boolean {
  if (typeof rawTopic !== 'string') return false;
  // Accept both the header form (inventory_levels/update) and the path form
  // this router receives (inventory_levels-update).
  const normalized = rawTopic.trim().toLocaleLowerCase('en-US').replace(/-/gu, '/');
  return INVENTORY_TOPICS.includes(normalized);
}

/**
 * The operator-supplied argv, as a JSON array of strings passed to `node`.
 * Absent, malformed, empty, or implausibly long means the trigger stays off —
 * it never falls back to a built-in command, because a default would be this
 * module deciding what to dispatch.
 */
function parseArgv(raw: string | undefined): readonly string[] | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_ARGV_ENTRIES) {
    return null;
  }
  if (!parsed.every((entry) => typeof entry === 'string' && entry.length > 0)) return null;
  return Object.freeze([...parsed] as string[]);
}

export function configuredSweepArgv(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  return parseArgv(env.INVENTORY_SWEEP_ARGV);
}

/**
 * The periodic FULL sweep, which the webhook path cannot replace.
 *
 * A webhook only fires when Shopify changes. Three things it will never tell
 * us: a delivery Shopify dropped, eBay ending or relisting a listing on its
 * own, and a manual quantity edit in Seller Hub. The full sweep re-reads every
 * active listing and re-grounds every remembered eBay quantity.
 *
 * It lives here rather than in an external scheduler because the alternatives
 * do not hold: a sibling Railway cron service cannot mount the /data volume
 * (a volume attaches to exactly ONE service), and a laptop cron only runs when
 * that laptop is awake — neither is a backstop you can rely on.
 *
 * The due time is persisted on the volume, so it survives restarts and
 * redeploys: a deploy cannot indefinitely postpone the sweep by resetting an
 * in-memory timer, and an overdue sweep runs on the next tick.
 */
const FULL_SWEEP_TICK_MS = 15 * 60_000;
const DEFAULT_FULL_SWEEP_INTERVAL_HOURS = 12;
const MAX_FULL_SWEEP_INTERVAL_HOURS = 24 * 7;

export function configuredFullSweepArgv(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  return parseArgv(env.INVENTORY_FULL_SWEEP_ARGV);
}

export function configuredFullSweepIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.INVENTORY_FULL_SWEEP_INTERVAL_HOURS;
  const hours = raw === undefined ? DEFAULT_FULL_SWEEP_INTERVAL_HOURS : Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_FULL_SWEEP_INTERVAL_HOURS) {
    return DEFAULT_FULL_SWEEP_INTERVAL_HOURS * 3_600_000;
  }
  return Math.round(hours * 3_600_000);
}

type SweepResult = { ok: boolean; summary: string; report?: PriceResyncReport };
export type SweepRunner = () => Promise<SweepResult>;

/**
 * Spawns the operator's command. Never imports writer code into this process.
 *
 * A NON-ZERO EXIT IS NOT NECESSARILY A FAILED RUN. `align-sweep` exits 1
 * whenever any single listing failed, even though it swept every other one
 * successfully. Treating that as a failed run was actively harmful: the
 * periodic backstop only records its completion on success, so one
 * permanently-stuck listing meant completion was never recorded, the sweep
 * was always "overdue", and a full 124-read sweep ran every 15 minutes
 * instead of every 12 hours — roughly 11,900 eBay reads a day, straight
 * through the rate limit.
 *
 * The run is therefore judged by whether it produced its summary, not by the
 * exit code. A parseable summary means the sweep ran to completion and its
 * per-listing outcomes are already reported in the counters. Only a genuine
 * process failure — crash, timeout, no output — counts as failed.
 */
/**
 * Reduce a sweep's stdout to one bounded log line, or null when the process
 * produced no parseable summary at all (crash, timeout, no output) -- which is
 * the sole condition that marks a run failed and eligible for retry.
 *
 * Reports bounded counters and failure codes only, never provider payloads.
 * Exported for testing: this used to be inline in the spawn callback, where it
 * could not be exercised without launching a real sweep.
 */
export function summarizeSweepStdout(stdout: string): string | null {
  try {
    const line = stdout.split('\n').find((entry) => entry.startsWith('{'));
    if (!line) return null;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    let summary = `status=${parsed.status} candidates=${parsed.candidates} `
      + `aligned=${parsed.aligned} skippedNoDrift=${parsed.skippedNoDrift} `
      + `failed=${parsed.failed}`;
    // Name the listings that did not align. Counters alone proved insufficient
    // in production: a sweep reporting failed=1 gave no way to tell WHICH
    // listing was left unsynced, and an unsynced listing is the exact oversell
    // risk this path exists to close. Only entries carrying a code are
    // failures, and every code comes from safeErrorCode -- a fixed code set
    // that never carries an error message or a provider payload. Capped so a
    // wholly failing sweep cannot flood the log.
    const failures = (Array.isArray(parsed.results) ? parsed.results : [])
      .filter((entry) => typeof (entry as { code?: unknown })?.code === 'string')
      .slice(0, MAX_LOGGED_FAILURES)
      .map((entry) => {
        const { sku, code } = entry as { sku?: unknown; code: string };
        return `${typeof sku === 'string' ? sku : 'unknown'}:${code}`;
      });
    if (failures.length > 0) summary += ` failures=${failures.join(',')}`;
    return summary;
  } catch {
    return null;
  }
}

/**
 * The refusal code a sweep printed on stderr, or a fixed label when it printed
 * nothing recognisable. Never surfaces free-form error text: only the CLI's
 * own code field, which is drawn from a fixed set.
 */
export function deniedCode(stderr: string): string {
  try {
    const line = stderr.split('\n').reverse().find((entry) => entry.startsWith('{'));
    if (!line) return stderr.trim().length > 0 ? 'no-code' : 'no-output';
    const parsed = JSON.parse(line) as { code?: unknown };
    return typeof parsed.code === 'string' ? parsed.code : 'no-code';
  } catch {
    return 'unparseable';
  }
}

export function createConfiguredRunner(argv: readonly string[]): SweepRunner {
  return () => new Promise((resolve) => {
    execFile(
      process.execPath,
      [...argv],
      { timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        const summary = summarizeSweepStdout(stdout);
        if (summary !== null) {
          resolve({ ok: true, summary, report: priceReport(stdout) });
          return;
        }
        // No summary: the process did not complete a sweep. Say WHY.
        //
        // This callback used to discard stderr entirely, so a sweep that died
        // before emitting anything was undiagnosable from the logs -- three
        // separate production failures were each chased blind because of it.
        // The CLI reports its refusals as {status:'denied', code} on stderr,
        // and every such code comes from safeErrorCode: a fixed code set that
        // never carries a message or a provider payload.
        const reason = error && (error as { killed?: boolean }).killed
          ? 'timed out'
          : `produced no summary (${deniedCode(stderr)})`;
        resolve({ ok: false, summary: `alignment run ${reason}` });
      },
    );
  });
}

/**
 * Debounced single-flight trigger.
 *
 * At most one run happens at a time. Webhooks arriving during a run set a
 * trailing flag so exactly one more follows — a burst can never fan out into
 * concurrent runs competing over the same listings, and a change landing
 * mid-run is never dropped.
 */
export function createInventorySweepTrigger(dependencies: Readonly<{
  runSweep?: SweepRunner | null;
  runFullSweep?: SweepRunner | null;
  /** Enabled only for the validated price command, never for stock. */
  manualPriceSync?: boolean;
  debounceMs?: number;
  /** null disables the confirmation sweep entirely (e.g. the price trigger,
   * whose sweeps read every listing and whose debounce already outwaits the
   * consistency window). */
  followUpMs?: number | null;
  /** Minimum spacing between webhook-triggered runs. A burst of product
   * edits coalesces to one run per interval; the change still lands, at the
   * interval boundary. */
  minFastIntervalMs?: number;
  /** Log prefix, e.g. 'Inventory Alignment' (default) or 'Price Alignment'. */
  logLabel?: string;
  setTimer?: (callback: () => void, ms: number) => unknown;
  setTicker?: (callback: () => void, ms: number) => unknown;
  fullSweepIntervalMs?: number;
  readDueState?: () => number | null;
  writeDueState?: (completedAtMs: number) => void;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}> = {}) {
  const configured = configuredSweepArgv();
  const runSweep = dependencies.runSweep !== undefined
    ? dependencies.runSweep
    : (configured === null ? null : createConfiguredRunner(configured));
  const configuredFull = configuredFullSweepArgv();
  const runFullSweep = dependencies.runFullSweep !== undefined
    ? dependencies.runFullSweep
    : (configuredFull === null ? null : createConfiguredRunner(configuredFull));
  const debounceMs = dependencies.debounceMs ?? DEBOUNCE_MS;
  const followUpMs = dependencies.followUpMs === undefined ? FOLLOW_UP_MS : dependencies.followUpMs;
  const minFastIntervalMs = dependencies.minFastIntervalMs ?? 0;
  const logLabel = dependencies.logLabel ?? 'Inventory Alignment';
  const now = dependencies.now ?? Date.now;
  const fullIntervalMs = dependencies.fullSweepIntervalMs ?? configuredFullSweepIntervalMs();
  const readDueState = dependencies.readDueState ?? readLastFullSweepMs;
  const writeDueState = dependencies.writeDueState ?? writeLastFullSweepMs;
  const setTimer = dependencies.setTimer
    ?? ((callback: () => void, ms: number) => setTimeout(callback, ms).unref?.());
  const setTicker = dependencies.setTicker
    ?? ((callback: () => void, ms: number) => setInterval(callback, ms).unref?.());

  const delay = dependencies.delay
    ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));

  let running = false;
  // Negative infinity, not zero: the first run after startup must never be
  // deferred by the minimum interval, whatever the clock says.
  let lastFastStartedMs = Number.NEGATIVE_INFINITY;
  let pendingFast = false;
  let pendingFull = false;
  let scheduled: { expired: boolean } | null = null;
  let pendingManual: ((result: SweepResult) => void) | null = null;
  let followUpBudget = 0;

  // A click joins the same queue as webhooks and the backstop. If one
  // is already reading, wait for a NEW capture after the operator's click.
  const priceResync = createPriceResync(dependencies.manualPriceSync && runFullSweep
    ? () => new Promise<SweepResult>(resolve => {
      pendingManual = resolve;
      pendingFull = true;
      if (!running) void drain();
    })
    : null, now);

  async function attemptSweep(run: SweepRunner): Promise<SweepResult> {
    try { return await run(); }
    catch { return { ok: false, summary: 'alignment run failed' }; }
  }

  // One lock for both kinds. A full sweep and a webhook sweep must never run
  // at once: they would read the same listings and could both dispatch for the
  // same drift. A queued full sweep wins, since it supersedes a fast one.
  async function drain(): Promise<void> {
    running = true;
    try {
      while (pendingFull || pendingFast) {
        const full = pendingFull;
        const manual = pendingManual;
        pendingManual = null;
        // Hold the older webhook timer while this manual pass is reading.
        // A new edit during this run sets pendingFast independently.
        const priorTimer = manual ? scheduled : null;
        if (manual) scheduled = null;
        pendingFull = false;
        pendingFast = false;
        const run = full ? runFullSweep : runSweep;
        if (run === null) continue;
        if (!full) lastFastStartedMs = now();
        // Retry ONLY a run that produced no summary, i.e. one that never
        // completed a sweep. A completed run is never repeated.
        let result = await attemptSweep(run);
        // Never replay an operator click with an uncertain outcome.
        for (let attempt = 2; !manual && !result.ok && attempt <= RUN_MAX_ATTEMPTS; attempt += 1) {
          // Carry the reason. Logging the retry without it made the sweep's
          // own denial code -- the whole point of capturing stderr --
          // invisible, so a failing run still could not be diagnosed.
          warn(`INVENTORY_ALIGNMENT_RETRY_${attempt}: ${result.summary}`);
          await delay(RUN_RETRY_BASE_MS * (attempt - 1));
          result = await attemptSweep(run);
        }
        if (manual) {
          manual(result);
          const report = result.report;
          if (priorTimer && !pendingFast && (!result.ok || !report || report.remaining || report.failed || report.unconfirmed)) {
            if (priorTimer.expired) pendingFast = true;
            else scheduled = priorTimer;
          }
        }
        if (result.ok) {
          info(`[${logLabel}${full ? ' full' : ''}] ${result.summary}`);
          if (full && !manual) {
            try {
              writeDueState(now());
            } catch {
              warn('INVENTORY_FULL_SWEEP_STATE_WRITE_FAILED');
            }
          }
        } else {
          const code = full ? 'INVENTORY_FULL_SWEEP_FAILED' : 'INVENTORY_WEBHOOK_ALIGNMENT_FAILED';
          warn(`${code}: ${result.summary}`);
        }
        if (!full && followUpMs !== null && followUpBudget > 0) {
          followUpBudget -= 1;
          setTimer(() => {
            pendingFast = true;
            if (!running) void drain();
          }, followUpMs);
        }
      }
    } finally {
      running = false;
    }
  }

  function requestFast(): boolean {
    if (runSweep === null) return false;
    if (running) {
      pendingFast = true;
      return true;
    }
    if (scheduled) return true;
    const ticket = { expired: false };
    scheduled = ticket;
    const sinceLast = now() - lastFastStartedMs;
    const delayMs = Math.max(debounceMs, minFastIntervalMs - sinceLast);
    setTimer(() => {
      ticket.expired = true;
      if (scheduled !== ticket) return;
      scheduled = null;
      pendingFast = true;
      if (!running) void drain();
    }, delayMs);
    return true;
  }

  function fullSweepDue(): boolean {
    if (runFullSweep === null) return false;
    const last = readDueState();
    // No recorded run means overdue: the first tick after enabling grounds it.
    if (last === null) return true;
    return now() - last >= fullIntervalMs;
  }

  function startFullSweepSchedule(): void {
    if (runFullSweep === null) return;
    setTicker(() => {
      if (!fullSweepDue()) return;
      pendingFull = true;
      if (!running) void drain();
    }, FULL_SWEEP_TICK_MS);
  }

  return {
    /** Returns true when the change was accepted for an alignment run. */
    notifyInventoryChanged(): boolean {
      const accepted = requestFast();
      // A real webhook (never a follow-up) grants one confirmation sweep.
      if (accepted) followUpBudget = 1;
      return accepted;
    },
    /**
     * Begins the periodic full sweep. Deliberately NOT run at load: nothing
     * dispatches on deploy. The first tick is a quarter hour out, and only
     * runs then if genuinely overdue by the persisted due time — which is what
     * stops frequent redeploys from postponing it forever.
     */
    startFullSweepSchedule,
    fullSweepDue,
    priceResync,
  };
}

/**
 * The one shared trigger.
 *
 * The webhook route and the periodic schedule MUST use the same instance:
 * each instance owns its own single-flight lock, so two instances would let a
 * full sweep and a webhook sweep run at once over the same listings, each
 * able to dispatch for the same drift.
 */
export const inventorySweepTrigger = createInventorySweepTrigger();

/** Topics that can change a product's price (or content priced into it). */
export function isPriceTopic(rawTopic: string | undefined): boolean {
  if (typeof rawTopic !== 'string') return false;
  const normalized = rawTopic.trim().toLocaleLowerCase('en-US').replace(/-/gu, '/');
  return normalized === 'products/update' || normalized === 'products/create';
}

export function configuredPriceSweepArgv(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  return parseArgv(env.PRICE_SWEEP_ARGV);
}

function configuredPriceBackstopIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PRICE_BACKSTOP_INTERVAL_HOURS;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours >= 1 && hours <= 24 * 7
    ? hours * 3_600_000
    : 24 * 3_600_000;
}

/**
 * The price alignment trigger. Same machinery, different economics: a price
 * sweep has no belief cache, so every run reads every active listing (~117
 * eBay calls). Webhook-driven runs are therefore debounced five minutes
 * (which also outwaits the Shopify read-consistency window that bit the
 * quantity path -- no confirmation sweep needed) and spaced at least two
 * hours apart; a burst of product edits coalesces into one run at the
 * boundary. The 24h backstop catches eBay-side price edits the same way the
 * inventory full sweep catches eBay-side stock changes. Operator clicks
 * share the same lock but can request an earlier full price check.
 *
 * Exists because Marketplace Connect's price sync is now recorded OFF
 * (2026-09-08 correction): from that moment ProductPipeline is the only
 * price writer, and without this trigger there would be NO live price
 * writer at all.
 */
const priceArgv = configuredPriceSweepArgv();
const runPriceSweep = priceArgv === null ? null : createConfiguredRunner(priceArgv);
export const priceSweepTrigger = createInventorySweepTrigger({
  runSweep: runPriceSweep,
  runFullSweep: runPriceSweep,
  manualPriceSync: isArmedPriceSweep(priceArgv),
  // Five minutes, not one: a product edit also fires the INVENTORY burst
  // (webhook sweep + 45s confirmation), and every sweep runs its own full
  // Shopify capture. Concurrent captures are what actually throttle --
  // observed 2026-09-08: the first two live price sweeps each exhausted all
  // four attempts on capture failures while the inventory burst ran. Price
  // is not urgent; it waits out the burst.
  debounceMs: 300_000,
  followUpMs: null,
  minFastIntervalMs: 2 * 3_600_000,
  fullSweepIntervalMs: configuredPriceBackstopIntervalMs(),
  readDueState: () => readStateMs('PRICE_SWEEP_STATE_PATH'),
  writeDueState: (completedAtMs) => { writeStateMs('PRICE_SWEEP_STATE_PATH', completedAtMs); },
  logLabel: 'Price Alignment',
});
