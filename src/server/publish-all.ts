/**
 * Publish-everything-ready runner — the in-app version of the operator's
 * proven box script (scripts/publish-ready.mjs, Brain L63/L69/L71).
 *
 * ZERO provider writes happen in this process: every eBay write goes through
 * the standalone listing-lifecycle-admin ceremonies (preflight-create →
 * dispatch-create → reconcile / recover chain), spawned from the SAME
 * operator-armed PUBLISH_*_ARGV templates the one-item publish route uses.
 * The G18 batch-approval precedent applies exactly as it does to the
 * inventory align-sweep: the operator's single action (the Publish-All
 * click, or arming the schedule interval) approves the bounded batch, and
 * every item still runs the full per-target ceremony with its idempotent
 * intent, single-use approval, and post-dispatch reconciliation.
 *
 * Behavior mirrors the script, learned failure by failure:
 * - one item at a time, 40s between preflight and dispatch, 60s between
 *   items (each ceremony captures the whole store — Shopify's rate budget
 *   is a first-class parameter, L63)
 * - missing drafts get a pure-inherit save (auto-defaults fill everything
 *   derivable, including title-marker conditions, L69)
 * - CREATE_BASE_STALE auto-rebases the draft and retries (L69)
 * - a dispatch refused for a reason a fresh preflight can
 *   clear is re-checked and re-dispatched once (L97)
 * - an eBay server error (5xx) gets one more attempt from a refreshed
 *   draft once its leftovers are cleared, and a draft an earlier closed
 *   attempt used is refreshed instead of skipped (L105)
 * - known-benign blockers (missing condition, eBay-illegal SKU, missing
 *   required field, already-listed) are per-item skips with reasons the
 *   UI shows; unknown failure shapes STOP the run loudly (L65)
 * - a failed dispatch runs the residue-recovery chain so nothing wedges
 * - runs are bounded (MAX_ITEMS) and single-flight, sharing the same lock
 *   as the one-item publish route
 */
import { needsSpecificsCheck, publishVerificationNote, SPECIFICS_UNCONFIRMED } from './publish-specifics.js';
import type { LiveListingCatalogRow } from './live-listing-catalog.js';
import type { AspectFillRequest, AspectFillResult } from './aspect-filler.js';
import { openListingControlStoreReadOnly } from '../listing-control-store/index.js';
import { canCreateListingSku } from '../shared/listing-create-sku.js';
import { info, warn } from '../utils/logger.js';
import { LISTING_DRAFT_SCOPE } from './listing-draft-service.js';
import {
  findUnresolvedListingCreateFromArgv,
  findUnresolvedListingCreateRecoveryFromArgv,
  readIncidentLedgerSignalsFromArgv,
} from './migration-state-reader.js';
import {
  createObservationTemplate, matchesCreateCheck, observationWindowPassed, priorApproval, priorCreateBlocker,
  type PriorApproval, UNRESOLVED_CREATE_STUCK_MS,
} from './publish-replay.js';
import { createProcessStepRunner, substituteArgv, type StepRunner } from './order-import-trigger.js';

const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
export const MAX_ITEMS = 30;
const MAX_MAINTENANCE_CHECKS = 10;
/** Pause before the forced catalog re-read after a catalog-side draft refusal. */
const CATALOG_REREAD_PAUSE_MS = 30_000;
/**
 * dispatch-create refusals a fresh preflight can clear: a transient capture
 * failure, or the item/draft moving between preflight and dispatch. The
 * generic code can also follow a provider write; the open-create ledger
 * check at the retry site excludes that case.
 */
const DISPATCH_RECHECK_CODES: ReadonlySet<string> = new Set([
  'LISTING_LIFECYCLE_DENIED',
  'CREATE_BASE_STALE',
  'CREATE_IDENTITY_MISMATCH',
  'CREATE_DRAFT_REVISION_MISMATCH',
  'CREATE_MANIFEST_DIGEST_MISMATCH',
  'CREATE_DRAFT_STORE_UNAVAILABLE',
  'no code',
]);

/** eBay's generic server-side failure ("A system error has occurred"). */
const EBAY_SYSTEM_ERROR_IDS: ReadonlySet<number> = new Set([25001]);

/**
 * Incident #254: eBay refused a PUBLISH with 25002 "Seller Inventory Service
 * can not publish the data. Availability not found." The create ceremony
 * PUTs the inventory item (with its ship-to quantity), POSTs the offer and
 * publishes it back to back, so the publish can run before eBay's inventory
 * service has propagated the item's availability. The quantity is
 * guaranteed (manifest gate: integer >= 1) and the same payload shape
 * publishes every other item, so this is eBay-side read lag, not a payload
 * refusal: the item's leftovers are cleared and it gets the same one paused
 * retry as a server error.
 */
const AVAILABILITY_LAG = /\bAvailability not found\b/iu;

/**
 * Read a failed dispatch-create summary (incident #212). `transient` is an
 * eBay server error (HTTP 5xx, or eBay's system-error id), or eBay's
 * publish-time availability lag (incident #254): eBay's own trouble, not a
 * refusal of the payload, so one more attempt may succeed. `availabilityLag`
 * names the second case. `detail` names the stage, HTTP status and eBay
 * error ids (digits only, never provider text) for the log and the item
 * reason.
 */
export function providerFailure(json: Record<string, unknown>): {
  transient: boolean; availabilityLag: boolean; detail: string;
} {
  const stage = typeof json.dispatchFailureStage === 'string' ? json.dispatchFailureStage : 'unknown stage';
  const httpStatus = typeof json.dispatchFailureHttpStatusCode === 'number'
    ? json.dispatchFailureHttpStatusCode : null;
  const errorIds = Array.isArray(json.dispatchFailureEbayErrorIds)
    ? json.dispatchFailureEbayErrorIds.filter((id): id is number => Number.isSafeInteger(id))
    : [];
  const messages = Array.isArray(json.dispatchFailureEbayErrorMessages)
    ? json.dispatchFailureEbayErrorMessages.filter((message): message is string => typeof message === 'string')
    : [];
  const availabilityLag = json.dispatchFailureStage === 'publish_offer'
    && messages.some((message) => AVAILABILITY_LAG.test(message));
  const transient = json.dispatchFailureHttpStatusFamily === 'http_5xx'
    || (httpStatus !== null && httpStatus >= 500 && httpStatus <= 599)
    || errorIds.some((id) => EBAY_SYSTEM_ERROR_IDS.has(id))
    || availabilityLag;
  const detail = [
    stage,
    httpStatus === null ? null : `HTTP ${httpStatus}`,
    errorIds.length === 0 ? null : `eBay error ${errorIds.join(', ')}`,
  ].filter((part) => part !== null).join(', ');
  return { transient, availabilityLag, detail };
}

const REFUSED_ASPECT = /\bitem specific (.{1,65}?) is missing\b/giu;

/**
 * Incident #235: eBay refused a create with "The item specific Type is
 * missing" although the required-aspect gate had passed. The gate trusts the
 * Taxonomy API's `aspectRequired` flag, and that flag is not the whole of
 * what eBay enforces at publish (or the taxonomy read was unavailable and the
 * advisory gate stood aside). The refusal itself names the aspect, so it is
 * the authority: returns each aspect eBay said is missing, deduped.
 */
export function refusedMissingAspects(json: Record<string, unknown>): string[] {
  const messages = Array.isArray(json.dispatchFailureEbayErrorMessages)
    ? json.dispatchFailureEbayErrorMessages.filter((message): message is string => typeof message === 'string')
    : [];
  const names: string[] = [];
  for (const message of messages) {
    for (const match of message.matchAll(REFUSED_ASPECT)) {
      const name = match[1]!.trim();
      if (name.length > 0 && !names.some((seen) => seen.toLowerCase() === name.toLowerCase())) {
        names.push(name);
      }
    }
  }
  return names;
}

/** One publish at a time process-wide — shared with the one-item route. */
let publishLockHeld = false;
// Only a startup read may hand its still-held lock directly to one operator.
// A single listing, another batch or a scheduled job never queues a write.
type StartupCheck = { handoff?: () => void };
let startupCheck: StartupCheck | null = null;
export function tryAcquirePublishLock(): boolean {
  if (publishLockHeld) return false;
  publishLockHeld = true;
  return true;
}
export function releasePublishLock(): void { publishLockHeld = false; }

export type PublishAllItem = Readonly<{
  sku: string;
  title: string;
  status: 'published' | 'skipped' | 'failed';
  listingId?: string;
  reason?: string;
}>;

export type PublishAllStatus = Readonly<{
  state: 'idle' | 'running' | 'finished' | 'stopped';
  startedAtUtc: string | null;
  finishedAtUtc: string | null;
  startedBy: string | null;
  totalReady: number;
  currentSku: string | null;
  maintenanceSku: string | null;
  /** Plain-language description of what the run is doing right now. */
  currentStep: string | null;
  /** When currentStep began, so the UI can show how long it has taken. */
  stepStartedAtUtc: string | null;
  items: readonly PublishAllItem[];
  stopRequested: boolean;
  stopReason: string | null;
}>;

type MutableStatus = {
  state: PublishAllStatus['state'];
  startedAtUtc: string | null;
  finishedAtUtc: string | null;
  startedBy: string | null;
  totalReady: number;
  currentSku: string | null;
  maintenanceSku: string | null;
  currentStep: string | null;
  stepStartedAtUtc: string | null;
  items: PublishAllItem[];
  stopRequested: boolean;
  stopReason: string | null;
};

const status: MutableStatus = {
  state: 'idle', startedAtUtc: null, finishedAtUtc: null, startedBy: null,
  totalReady: 0, currentSku: null, maintenanceSku: null, currentStep: null, stepStartedAtUtc: null,
  items: [], stopRequested: false, stopReason: null,
};

export function getPublishAllStatus(): PublishAllStatus {
  return Object.freeze({ ...status, items: [...status.items] });
}

// A stale tab cannot cancel a newer run. Wake a rate-limit pause, but
// never kill a ceremony in flight or abandon its receipt verification.
let wakePause: (() => void) | null = null;
export function requestPublishAllStop(startedAtUtc: string): boolean {
  if (status.state !== 'running' || !startedAtUtc || status.startedAtUtc !== startedAtUtc) return false;
  status.stopRequested = true;
  wakePause?.();
  return true;
}

function parseArgvEnv(name: string): readonly string[] | null {
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 64
      || !parsed.every((entry) => typeof entry === 'string' && entry.length <= 512)) {
      return null;
    }
    return Object.freeze(parsed as string[]);
  } catch {
    return null;
  }
}

type SnapshotRow = {
  id: string;
  lifecycleStatus?: string;
  readyToList?: boolean;
  readyToListGaps?: readonly string[];
  shopify: { sku: string; title: string; imageCount?: number; available?: number | null; productStatus?: string } | null;
  ebay?: Partial<Pick<LiveListingCatalogRow['ebay'], 'sku' | 'listingId' | 'offerId' | 'activeMatchCount'
    | 'offerCount' | 'inventoryItemCount' | 'unpublishedArtifactCount'>> & { restockOffer?: unknown };
  audit?: { attentionReasons?: readonly string[]; verified?: boolean };
};

/** An operator override leaf the Publish-All saves must carry, not drop. */
type OverrideLeaf = { draft: string | null } | undefined;

type DraftServiceLike = {
  get: (catalogId: string) => Promise<{
    specificsReview?: import('./photo-specifics-review.js').SpecificsSummary;
    revision: null | { revisionDigest: string };
    base: { sourceDigest: string; ebayDigest: string };
    sections: {
      listing: {
        title: { draft: string | null; shopify?: string | null };
        category: { draft: string | null; shopify: string | null };
        condition?: OverrideLeaf;
        conditionDescription: { draft: string | null; shopify: string | null };
      };
      content: {
        itemSpecifics: { draft: string | null; shopify: string | null };
        description?: { draft: string | null; shopify: string | null };
        images?: { draft: string | null; shopify?: string | null };
      };
      delivery?: {
        fulfillmentPolicyId?: OverrideLeaf;
        paymentPolicyId?: OverrideLeaf;
        returnPolicyId?: OverrideLeaf;
        merchantLocation?: OverrideLeaf;
      };
    };
  }>;
  save: (request: unknown, actor: string) => Promise<{
    revision: { revisionDigest: string };
  }>;
};

type UnresolvedCreateSource = Readonly<{
  jobId: string;
  attemptId: string;
  intentKey: string;
  evidenceDigest: string;
  reservedAtUtc?: string;
  dispatchedAtUtc?: string;
}>;

export type PublishAllDependencies = Readonly<{
  /** Read the newest usable snapshot; production reuses a still-fresh cache entry. */
  getSnapshot?: () => Promise<{ rows: readonly SnapshotRow[] }>;
  /** Force a provider census after a recovery write or a catalog-gated refusal. */
  refreshSnapshot?: () => Promise<{ rows: readonly SnapshotRow[] }>;
  draftService?: DraftServiceLike;
  runStep?: StepRunner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
  maxItems?: number;
  getCategoryAspects?: (categoryId: string) => Promise<{
    available: boolean;
    aspects: ReadonlyArray<{
      name: string;
      required: boolean;
      mode?: 'FREE_TEXT' | 'SELECTION_ONLY';
      values?: readonly string[];
    }>;
  }>;
  /** Test-only hook for the legacy repair path. No model calls from the live publisher. */
  fillAspects?: ((request: AspectFillRequest) => Promise<AspectFillResult>) | null;
  findUnresolvedCreate?: (sku: string) => UnresolvedCreateSource | null;
  findUnresolvedRecovery?: (sku: string) => Readonly<{
    recoveryJobId: string; recoveryAttemptId: string;
  }> | null;
  latestRevisionDigest?: (catalogId: string) => string | null;
  /** SKUs whose create dispatched but never resolved, older than an hour. */
  agingUnresolvedCreateSkus?: () => ReadonlySet<string>;
}>;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, ms); });

/** Operator per-deploy exclusions: never publish these SKUs (comma-separated). */
function excludedSkus(): ReadonlySet<string> {
  return new Set((process.env.PUBLISH_EXCLUDE_SKUS ?? '')
    .split(',').map((sku) => sku.trim()).filter((sku) => sku.length > 0));
}

/** eBay's hard title limit; the create manifest denies anything longer. */
const EBAY_TITLE_MAX = 80;
const NO_SHOPIFY_PHOTOS = 'The item has no photos in Shopify — add at least one there and it will publish next run.';
const NO_SHOPIFY_TITLE = 'The item has no title in Shopify — add one there and it will publish next run.';

/**
 * Skip reasons that are verified store data only the operator can change
 * (incident #194). No code change can publish these items, so the watchdog
 * shows them to the operator but does not send them to the fix agent.
 */
export const OPERATOR_DATA_SKIP_REASONS: readonly string[] = Object.freeze([NO_SHOPIFY_PHOTOS, NO_SHOPIFY_TITLE]);

/**
 * Fit a store title into eBay's 80 characters (incident #180). The create
 * manifest refuses a longer title as `CREATE_REQUIRED_FIELD_MISSING: title`,
 * and the draft inherits the Shopify title verbatim, so every long store
 * title skipped on every run. A title that already fits is returned
 * unchanged. A longer one first loses the store-only markers (`(#123)`
 * inventory suffixes, `*USED*`-style banners; condition is its own eBay
 * field), then is cut at the last whole word. Returns null when there is no
 * usable text at all.
 */
export function fitEbayTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = raw.replace(/\s+/gu, ' ').trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= EBAY_TITLE_MAX) return collapsed;
  const stripped = collapsed
    .replace(/\(#\s*\d{1,12}\s*\)/gu, ' ')
    .replace(/\*[^*\n]{1,40}\*/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const text = stripped.length > 0 ? stripped : collapsed;
  if (text.length <= EBAY_TITLE_MAX) return text;
  const cut = text.slice(0, EBAY_TITLE_MAX + 1);
  const boundary = cut.lastIndexOf(' ');
  const words = boundary >= EBAY_TITLE_MAX / 2 ? cut.slice(0, boundary) : text.slice(0, EBAY_TITLE_MAX);
  const tidy = words.replace(/[\s,;:/&+(\-–—]+$/u, '').trim();
  return tidy.length > 0 ? tidy : text.slice(0, EBAY_TITLE_MAX).trim();
}

/**
 * The shortened title Publish-All must carry in ANY draft save it makes, or
 * null when none is needed (an operator title exists, or the store title
 * already fits). Incident #182: the fit lived only in one dedicated save
 * whose refusal was swallowed, and every other Publish-All save (first
 * draft, stale rebase, aspect agent) wrote the title back to "inherit", so
 * a single refused save left the item skipping on every run.
 */
function fittedTitleOverride(dto: Awaited<ReturnType<DraftServiceLike['get']>>): string | null {
  const title = dto.sections.listing.title;
  if (title.draft !== null) return null;
  const inherited = title.shopify;
  if (typeof inherited !== 'string' || inherited.length <= EBAY_TITLE_MAX) return null;
  return fitEbayTitle(inherited);
}

/**
 * eBay's Inventory API Product.description limit, including markup. The
 * create manifest (L30, `MAX_INVENTORY_PRODUCT_DESCRIPTION_LENGTH`) binds the
 * exact approved draft description to that field and refuses a longer one
 * as `CREATE_INVENTORY_PRODUCT_DESCRIPTION_TOO_LARGE`. Kept local because the
 * server never imports a ceremony package; a test pins the two together.
 */
export const EBAY_INVENTORY_DESCRIPTION_MAX = 4_000;
const DESCRIPTION_BLOCK_TAGS = new Set(['p', 'div', 'ul', 'ol', 'li', 'h2', 'h3']);
const DESCRIPTION_VOID_TAGS = new Set(['br']);
const DESCRIPTION_ELLIPSIS = '…';

/**
 * Fit an allowlisted listing description into eBay's 4,000 characters
 * (incident #248). The draft inherits the Shopify description verbatim and
 * the create manifest refuses a longer one, so every long store description
 * skipped on every run. A description that already fits is returned
 * unchanged. A longer one is first compacted without losing any visible
 * text (attribute-free `<span>` wrappers, `&nbsp;`, whitespace runs, empty
 * elements, long `<br>` runs). If it still does not fit, it is cut at the
 * last whole block (paragraph, list item, heading) that fits, and every
 * element still open is closed so the markup stays balanced; only when no
 * block boundary keeps at least half the limit is it cut at the last whole
 * word with an ellipsis. Never cuts inside a tag or an entity. Returns null
 * when there is no usable text at all.
 */
export function fitEbayDescription(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const max = EBAY_INVENTORY_DESCRIPTION_MAX;
  if (raw.trim().length === 0) return null;
  if (raw.length <= max && raw.trim() === raw) return raw;
  let html = raw
    .replace(/<\/?span>/gu, '')
    .replace(/<br ?\/?>/gu, '<br>')
    .replace(/&nbsp;|&#160;| /gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/\s*(<\/?(?:p|div|ul|ol|li|h2|h3)>|<br>)\s*/gu, '$1')
    .replace(/(?:<br>){3,}/gu, '<br><br>');
  for (let previous = ''; previous !== html;) {
    previous = html;
    html = html.replace(/<(p|div|b|strong|i|em|u|ul|ol|li|h2|h3)>\s*<\/\1>/gu, '')
      .replace(/(?:<br>)+(<\/(?:p|div|li|h2|h3)>|$)/gu, '$1')
      .replace(/^(?:<br>)+/u, '')
      .trim();
  }
  html = html.trim();
  if (html.length === 0) return null;
  if (html.length <= max) return html;

  // Walk the markup once, remembering every safe cut point together with the
  // closing tags it would need.
  const stack: string[] = [];
  const closers = (): string => stack.slice().reverse().map((name) => `</${name}>`).join('');
  const best: { block: string | null; word: string | null } = { block: null, word: null };
  const consider = (cutAt: number, word: boolean): void => {
    const head = html.slice(0, cutAt).replace(/\s+$/u, '');
    const candidate = `${head}${word ? DESCRIPTION_ELLIPSIS : ''}${closers()}`;
    if (candidate.length > max || head.length === 0) return;
    if (word) best.word = candidate; else best.block = candidate;
  };
  const tagPattern = /<(\/?)([a-z0-9]+)[^>]*>/giu;
  let cursor = 0;
  for (let match = tagPattern.exec(html); match !== null; match = tagPattern.exec(html)) {
    // Word boundaries in the text before this tag.
    const text = html.slice(cursor, match.index);
    for (let space = text.indexOf(' '); space !== -1; space = text.indexOf(' ', space + 1)) {
      if (cursor + space > max) break;
      consider(cursor + space, true);
    }
    if (match.index > max) break;
    const name = match[2]!.toLowerCase();
    const end = match.index + match[0].length;
    if (match[1] === '/') {
      const open = stack.lastIndexOf(name);
      if (open !== -1) stack.length = open;
      if (DESCRIPTION_BLOCK_TAGS.has(name)) consider(end, false);
    } else if (DESCRIPTION_VOID_TAGS.has(name)) {
      consider(end, false);
    } else {
      stack.push(name);
    }
    cursor = end;
  }
  if (cursor <= max) {
    const tail = html.slice(cursor);
    for (let space = tail.indexOf(' '); space !== -1 && cursor + space <= max; space = tail.indexOf(' ', space + 1)) {
      consider(cursor + space, true);
    }
  }
  const chosen = best.block !== null && best.block.length >= max / 2
    ? best.block
    : best.word ?? best.block;
  if (chosen === null) return null;
  let fitted = chosen.trim();
  for (let previous = ''; previous !== fitted;) {
    previous = fitted;
    fitted = fitted.replace(/<(p|div|b|strong|i|em|u|ul|ol|li|h2|h3|a)(?: [^>]*)?>\s*<\/\1>/gu, '')
      .replace(/(?:<br>)+(<\/(?:p|div|li|h2|h3)>|$)/gu, '$1').trim();
  }
  return fitted.length > 0 && fitted.length <= max ? fitted : null;
}

/**
 * The shortened description Publish-All must carry in ANY draft save it
 * makes when the item inherits an over-long store description, or null when
 * none is needed (an operator description exists, or the store one fits).
 * Same lesson as the title (incident #182): a fit that only one save
 * carries is undone by the next save that writes "inherit".
 */
function fittedDescriptionOverride(dto: Awaited<ReturnType<DraftServiceLike['get']>>): string | null {
  const description = dto.sections.content.description;
  if (!description || description.draft !== null) return null;
  const inherited = description.shopify;
  if (typeof inherited !== 'string' || inherited.length <= EBAY_INVENTORY_DESCRIPTION_MAX) return null;
  return fitEbayDescription(inherited);
}

function draftPayload(dto: Awaited<ReturnType<DraftServiceLike['get']>>, overrides: {
  conditionDescription?: string | null;
  description?: string;
  itemSpecifics?: string;
  title?: string;
}): Record<string, unknown> {
  let specifics: string | null = null;
  const raw = overrides.itemSpecifics ?? dto.sections.content.itemSpecifics.draft;
  if (raw) {
    // The create manifest demands alphabetically sorted specifics keys.
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(parsed).sort()) sorted[key] = parsed[key];
    specifics = JSON.stringify(sorted);
  }
  // Incident #186 (L102): these used to be written as `null` (inherit), so
  // every Publish-All save (first draft, rebase, title fit, aspect agent,
  // refresh) silently dropped an operator's photo, description, category,
  // condition or policy override — an image override added to fix "eBay
  // requires images" was undone by the next run's save.
  const { listing, content, delivery } = dto.sections;
  return {
    schemaVersion: 1,
    action: 'save_local_draft',
    catalogId: undefined as unknown, // filled by caller
    expectedRevisionDigest: dto.revision?.revisionDigest ?? null,
    base: { sourceDigest: dto.base.sourceDigest, ebayDigest: dto.base.ebayDigest },
    draft: {
      title: overrides.title ?? dto.sections.listing.title.draft ?? fittedTitleOverride(dto),
      category: listing.category.draft ?? null,
      condition: listing.condition?.draft ?? null,
      conditionDescription: overrides.conditionDescription !== undefined
        ? overrides.conditionDescription
        : dto.sections.listing.conditionDescription.draft,
      description: overrides.description ?? content.description?.draft ?? fittedDescriptionOverride(dto),
      images: content.images?.draft ?? null,
      itemSpecifics: specifics,
      fulfillmentPolicyId: delivery?.fulfillmentPolicyId?.draft ?? null,
      paymentPolicyId: delivery?.paymentPolicyId?.draft ?? null,
      returnPolicyId: delivery?.returnPolicyId?.draft ?? null,
      merchantLocation: delivery?.merchantLocation?.draft ?? null,
    },
  };
}

type DraftFailure = { code: string; detail: string | null };

function draftFailure(error: unknown): DraftFailure {
  const fields = error instanceof Error ? error as { code?: unknown; detail?: unknown } : {};
  return {
    code: typeof fields.code === 'string' ? fields.code : 'unavailable',
    detail: typeof fields.detail === 'string' ? fields.detail : null,
  };
}

/**
 * A draft refusal caused by the shared catalog read (fail-closed after a
 * failed refresh, a stale or unreadable snapshot), not by this item: a
 * fresh refresh can clear it (incident #213).
 */
function catalogMayRecover(failure: DraftFailure): boolean {
  return failure.code === 'LISTING_DRAFT_UNAVAILABLE'
    && failure.detail !== null && failure.detail.startsWith('workspace_');
}

/**
 * The skip reason for a draft that could not be prepared. Saving the item
 * by hand goes through the same gates, so "open the item and save it once"
 * is advice only for a stale or refused save, never for an unavailable one.
 */
function draftSkipReason(failure: DraftFailure | null, catalogDown: boolean): string {
  const code = failure?.code ?? 'unavailable';
  const detail = failure?.detail ? `: ${failure.detail}` : '';
  if (code === 'LISTING_DRAFT_STALE') {
    // Incident #261: a save by hand would race the same moving facts; the
    // next run prepares the draft from a fresh read on its own.
    return `The item's details changed while its draft was being prepared, even after a fresh read (${code}${detail}) — the next run retries it.`;
  }
  if (code !== 'LISTING_DRAFT_UNAVAILABLE') {
    return `The draft could not be prepared (${code}${detail}) — open the item and save it once.`;
  }
  if (failure !== null && catalogMayRecover(failure)) {
    return `The store and eBay catalog could not be read (${code}${detail})`
      + (catalogDown ? ' and a fresh read failed too' : ' even after a fresh read')
      + ' — the next run retries it.';
  }
  return `The draft could not be prepared (${code}${detail}) — the item is not eligible for a local draft.`;
}

async function currentSnapshot(): Promise<{ rows: readonly SnapshotRow[] }> {
  return (await import('./live-listing-catalog-source.js')).getLiveListingCatalogSnapshot();
}

function readLatestRevision(catalogId: string): string | null {
  const databasePath = process.env.LISTING_CONTROL_DATABASE_PATH;
  if (typeof databasePath !== 'string' || databasePath.length === 0) return null;
  try {
    const store = openListingControlStoreReadOnly({ databasePath, expectedScope: LISTING_DRAFT_SCOPE });
    try {
      return store.getLatestRevision(catalogId.replace(/^shopify-variant:/, ''))?.revisionDigest ?? null;
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

function hasLiveListing(row: SnapshotRow): boolean {
  return row.lifecycleStatus === 'active' || !!row.ebay?.listingId || (row.ebay?.activeMatchCount ?? 0) > 0;
}

function readyRows(rows: readonly SnapshotRow[], limit: number) {
  const excluded = excludedSkus();
  return rows.filter((row): row is SnapshotRow & { shopify: { sku: string; title: string } } =>
    row.readyToList === true && row.shopify !== null && !hasLiveListing(row)
    && !row.shopify.sku.startsWith('PIPELINE-TEST') && !excluded.has(row.shopify.sku)).slice(0, limit);
}

function agingCreateJobs(argv: readonly string[] | null, dependencies: PublishAllDependencies) {
  const jobs = new Map<string, string | null>();
  if (dependencies.agingUnresolvedCreateSkus) {
    for (const sku of dependencies.agingUnresolvedCreateSkus()) jobs.set(sku, null);
    return jobs;
  }
  const signals = readIncidentLedgerSignalsFromArgv(argv, new Date(Date.now() - 24 * 60 * 60_000).toISOString());
  const cutoff = Date.now() - UNRESOLVED_CREATE_STUCK_MS;
  for (const create of signals?.unresolvedCreates ?? []) {
    if (!jobs.has(create.sku) && Date.parse(create.reservedAtUtc) < cutoff) jobs.set(create.sku, create.jobId);
  }
  return jobs;
}

/** Only the existing reconcile CLI can close the original attempt. It checks
 * the saved approval, publish receipt and fresh provider evidence. An absent
 * listing, an artifact, or a failed read here never grants recovery authority. */
async function recheckActiveCreates(
  dependencies: PublishAllDependencies,
  probe: readonly string[],
  jobs: ReadonlyMap<string, string | null>,
  rows: readonly SnapshotRow[],
  scheduledStep?: (sku: string) => void,
): Promise<number> {
  const lookup = dependencies.findUnresolvedCreate ?? ((sku) => findUnresolvedListingCreateFromArgv(probe, sku, true));
  const revision = dependencies.latestRevisionDigest ?? readLatestRevision;
  const runStep = dependencies.runStep ?? createProcessStepRunner();
  let checks = 0;
  for (const [sku, jobId] of jobs) {
    if (checks >= MAX_MAINTENANCE_CHECKS || (scheduledStep && status.stopRequested)) break;
    if (!canCreateListingSku(sku)) continue;
    const matches = rows.filter((row) => row.shopify?.sku === sku);
    const row = matches[0];
    const ebay = row?.ebay;
    if (matches.length !== 1 || row.lifecycleStatus !== 'active' || row.audit?.verified !== true
      || row.shopify?.productStatus !== 'ACTIVE' || (row.shopify.available ?? 0) <= 0
      || row.readyToList || ebay?.sku !== sku || ebay.restockOffer || ebay.activeMatchCount !== 1
      || ebay.inventoryItemCount !== 1 || ebay.offerCount !== 1 || ebay.unpublishedArtifactCount !== 0
      || !/^[0-9]{1,19}$/.test(ebay.listingId ?? '') || !/^[0-9]{1,19}$/.test(ebay.offerId ?? '')) continue;
    // The periodic run owns the lock. Startup yields to an operator after
    // each probe and abandons the pass if another publish has begun.
    const check: StartupCheck = {};
    if (!scheduledStep) {
      if (checks > 0) await (dependencies.sleep ?? defaultSleep)(45_000);
      if (!tryAcquirePublishLock()) break;
      startupCheck = check;
    }
    try {
      const open = lookup(sku);
      if (!open || (jobId && jobId !== open.jobId) || !observationWindowPassed(open)) continue;
      const revisionDigest = revision(row.id);
      if (!revisionDigest || !DIGEST.test(revisionDigest)) continue;
      scheduledStep?.(sku);
      checks += 1;
      const { json } = await runStep(substituteArgv(probe, {
        sku, catalogId: row.id, revisionDigest, jobId: open.jobId, attemptId: open.attemptId,
      }));
      const bound = matchesCreateCheck(json, open.jobId, open.attemptId)
        && (json.listingId == null || json.listingId === ebay.listingId)
        && (json.offerId == null || json.offerId === ebay.offerId);
      if (bound && json.status === 'reconciled' && json.resolution === 'resolved_existing'
        && json.specificsStatus === 'verified' && json.listingId === ebay.listingId && json.offerId === ebay.offerId) {
        info(`[Publish All] verified existing eBay listing for ${sku}`);
      } else {
        const note = bound ? publishVerificationNote(json) : null;
        warn(`[Publish All] ${sku} verification pending. ${note ?? SPECIFICS_UNCONFIRMED}`);
      }
    } catch {
      warn(`[Publish All] unable to verify existing eBay listing for ${sku}`);
    } finally {
      if (!scheduledStep) {
        startupCheck = null;
        if (check.handoff) check.handoff();
        else releasePublishLock();
      }
    }
    if (check.handoff) break;
  }
  return checks;
}

async function recheckAfterStartup(dependencies: PublishAllDependencies) {
  const probe = createObservationTemplate(parseArgvEnv('PUBLISH_RECONCILE_ARGV'));
  if (!probe || publishLockHeld) return;
  const jobs = agingCreateJobs(probe, dependencies);
  if (!jobs.size) return;
  const snapshot = await (dependencies.getSnapshot ?? currentSnapshot)();
  await recheckActiveCreates(dependencies, probe, jobs, snapshot.rows);
}

/** Operator preview only. Never spawn a command, save a draft or expose ledger identifiers. */
export async function reviewPriorAttempts(actor: string, dependencies: PublishAllDependencies): Promise<PriorApproval[]> {
  const dispatch = parseArgvEnv('PUBLISH_DISPATCH_ARGV');
  const lookup = dependencies.findUnresolvedCreate
    ?? ((sku: string) => findUnresolvedListingCreateFromArgv(dispatch, sku, true));
  const revision = dependencies.latestRevisionDigest ?? readLatestRevision;
  const snapshot = await (dependencies.getSnapshot ?? currentSnapshot)();
  const prior: PriorApproval[] = [];
  for (const row of readyRows(snapshot.rows, dependencies.maxItems ?? MAX_ITEMS)) {
    const sku = row.shopify.sku;
    if (!canCreateListingSku(sku)) continue;
    const open = lookup(sku);
    if (!open || !observationWindowPassed(open)) continue;
    const revisionDigest = revision(row.id);
    if (!revisionDigest || !DIGEST.test(revisionDigest)) throw new Error('PRIOR_REVISION_UNAVAILABLE');
    prior.push({ sku, approval: priorApproval(actor, { catalogId: row.id, sku, revisionDigest }, open) });
  }
  return prior;
}

/**
 * Start a publish-all run in the background. Returns false when another
 * publish (single or batch) is already holding the lock. One manual run
 * can wait for the startup check to finish under the same lock. The returned
 * promise settles when the run ends but callers normally fire-and-forget.
 */
export function startPublishAllRun(
  startedBy: string,
  dependencies: PublishAllDependencies = {},
  verifyPrevious: readonly PriorApproval[] = [],
): { started: boolean; run?: Promise<void>; unarmed?: boolean } {
  const preflightArgv = parseArgvEnv('PUBLISH_PREFLIGHT_ARGV');
  const dispatchArgv = parseArgvEnv('PUBLISH_DISPATCH_ARGV');
  const reconcileArgv = parseArgvEnv('PUBLISH_RECONCILE_ARGV');
  const recoverArgv = parseArgvEnv('PUBLISH_RECOVER_ARGV');
  const recoverReconcileArgv = parseArgvEnv('PUBLISH_RECOVER_RECONCILE_ARGV');
  if (!preflightArgv || !dispatchArgv) return { started: false, unarmed: true };
  let handoff: Promise<void> | undefined;
  if (!tryAcquirePublishLock()) {
    const check = startupCheck;
    if (!check || check.handoff || status.state === 'running' || !startedBy.startsWith('shopify-user:')) {
      return { started: false };
    }
    handoff = new Promise<void>(resolve => { check.handoff = resolve; });
  }

  const runStep = dependencies.runStep ?? createProcessStepRunner();
  const wait = dependencies.sleep ?? defaultSleep;
  const stopped = new Error('Stopped by the operator.');
  const checkStop = () => { if (status.stopRequested) throw stopped; };
  const sleep = async (ms: number) => {
    checkStop();
    try {
      const wake = new Promise<void>(resolve => { wakePause = resolve; });
      await Promise.race([wait(ms), wake]);
    } finally {
      wakePause = null;
    }
    checkStop();
  };
  const now = dependencies.now ?? (() => new Date().toISOString());
  const maxItems = dependencies.maxItems ?? MAX_ITEMS;
  const getSnapshot = dependencies.getSnapshot ?? currentSnapshot;
  // Tests and other explicit callers historically supplied one reader for
  // both paths, so retain that contract unless they opt into the split.
  const refreshSnapshot = dependencies.refreshSnapshot ?? dependencies.getSnapshot
    ?? (async () => (await import('./live-listing-catalog-source.js'))
      .getLiveListingCatalogSnapshot.refresh() as Promise<{ rows: readonly SnapshotRow[] }>);
  const loadDraftService = (): Promise<DraftServiceLike> => dependencies.draftService
    ? Promise.resolve(dependencies.draftService)
    : import('./listing-draft-service.js')
      .then((module) => module.createListingDraftService() as unknown as DraftServiceLike);
  const getCategoryAspects = dependencies.getCategoryAspects
    ?? (async (categoryId: string) => (await import('./ebay-category-aspects.js'))
      .getEbayCategoryAspects(categoryId));
  const fillAspects = dependencies.fillAspects ?? null;
  const findUnresolvedCreate = dependencies.findUnresolvedCreate
    ?? ((sku: string) => findUnresolvedListingCreateFromArgv(reconcileArgv, sku));
  const findUnresolvedRecovery = dependencies.findUnresolvedRecovery
    ?? ((sku: string) => findUnresolvedListingCreateRecoveryFromArgv(reconcileArgv, sku));
  const latestRevisionDigest = dependencies.latestRevisionDigest ?? readLatestRevision;
  const confirmations = new Map(verifyPrevious.map(({ sku, approval }) => [sku, approval]));

  status.state = 'running';
  status.startedAtUtc = now();
  status.finishedAtUtc = null;
  status.startedBy = startedBy;
  status.totalReady = 0;
  status.maintenanceSku = null;
  status.currentSku = null;
  status.currentStep = handoff ? 'Waiting for an existing eBay listing check to finish' : 'Loading your store';
  status.stepStartedAtUtc = now();
  status.items = [];
  status.stopReason = null;
  status.stopRequested = false;

  const step = (label: string | null): void => {
    status.currentStep = label;
    status.stepStartedAtUtc = label === null ? null : now();
  };
  // Recording an item ends it: the banner must not keep showing a finished
  // SKU as "current" during the pause before the next one.
  const record = (item: PublishAllItem): void => {
    status.items.push(item);
    status.currentSku = null;
    step('Pausing before the next item (Shopify rate limit)');
  };

  const cleanupFailedCreate = async (input: {
    catalogId: string; sku: string; revisionDigest: string;
    dispatchJson: Record<string, unknown>;
  }): Promise<void> => {
    if (status.stopRequested || !reconcileArgv || !recoverArgv || !recoverReconcileArgv) return;
    const { jobId, attemptId, intentKey, offerId } = input.dispatchJson;
    const manifestDigest = input.dispatchJson.manifestDigest;
    const offerMissing = offerId === null && input.dispatchJson.status === 'dispatched-unresolved';
    if (typeof jobId !== 'string' || !SAFE_ID.test(jobId)
      || typeof attemptId !== 'string' || !SAFE_ID.test(attemptId)
      || typeof intentKey !== 'string' || !DIGEST.test(intentKey)
      || typeof manifestDigest !== 'string' || !DIGEST.test(manifestDigest)
      || (!offerMissing && (typeof offerId !== 'string' || !/^[0-9]{1,19}$/.test(offerId)))) return;
    const values: Record<string, string> = {
      catalogId: input.catalogId, sku: input.sku,
      revisionDigest: input.revisionDigest, manifestDigest,
      jobId, attemptId, intentKey, evidenceDigest: manifestDigest,
    };
    try {
      const reconciled = await runStep(substituteArgv(reconcileArgv, {
        ...values, offerId: typeof offerId === 'string' ? offerId : 'none',
      }));
      if (reconciled.json?.unresolvedCode !== 'CREATE_OFFER_UNPUBLISHED') return;
      const observedOfferId = offerId ?? reconciled.json.offerId;
      if (observedOfferId !== null
        && (typeof observedOfferId !== 'string' || !/^[0-9]{1,19}$/.test(observedOfferId))) return;
      const recoveryValues = { ...values, offerId: observedOfferId ?? 'none' };
      checkStop();
      const recovered = await runStep(substituteArgv(recoverArgv, recoveryValues));
      if (recovered.json?.status === 'recovered-and-reconciled') return;
      const recoveryJobId = recovered.json?.recoveryJobId;
      const recoveryAttemptId = recovered.json?.recoveryAttemptId;
      if (typeof recoveryJobId !== 'string' || !SAFE_ID.test(recoveryJobId)
        || typeof recoveryAttemptId !== 'string' || !SAFE_ID.test(recoveryAttemptId)) return;
      await runStep(substituteArgv(recoverReconcileArgv, {
        ...recoveryValues, recoveryJobId, recoveryAttemptId,
      }));
    } catch {
      // Best-effort: the item shows Fix needed and the UI recovery button
      // (or the next run) can retry.
    }
  };

  /**
   * Startup residue sweep (L73): an unresolved create whose cleanup failed
   * leaves an artifact that blocks the draft service and hides the row from
   * every later run — the starvation that stalled the queue for five days.
   * Reconcile re-verifies live state; only the recorded unpublished-offer
   * shape proceeds to removal ('none' = item-only residue).
   */
  const sweepResidue = async (input: Readonly<{
    row: SnapshotRow & { shopify: { sku: string } };
    source: UnresolvedCreateSource;
    revisionDigest: string;
  }>): Promise<void> => {
    if (status.stopRequested || !reconcileArgv || !recoverArgv || !recoverReconcileArgv) return;
    const { row, source, revisionDigest } = input;
    const sku = row.shopify.sku;
    const values: Record<string, string> = {
      catalogId: row.id, sku, revisionDigest,
      jobId: source.jobId, attemptId: source.attemptId,
      intentKey: source.intentKey, evidenceDigest: source.evidenceDigest,
    };
    try {
      const reconciled = await runStep(substituteArgv(reconcileArgv, values));
      const observed = reconciled.json?.offerId;
      const offerId = typeof observed === 'string' && /^[0-9]{1,19}$/.test(observed)
        ? observed : 'none';
      const priorRecovery = findUnresolvedRecovery(sku);
      if (priorRecovery !== null) {
        const closed = await runStep(substituteArgv(recoverReconcileArgv, {
          ...values,
          offerId,
          recoveryJobId: priorRecovery.recoveryJobId,
          recoveryAttemptId: priorRecovery.recoveryAttemptId,
        }));
        if (closed.json?.status === 'recovered-and-reconciled') {
          info(`[Publish All] reconciled prior eBay cleanup for ${sku}`);
        }
        return;
      }
      if (reconciled.json?.unresolvedCode !== 'CREATE_OFFER_UNPUBLISHED') return;
      await sleep(10_000);
      const recovered = await runStep(substituteArgv(recoverArgv, { ...values, offerId }));
      if (recovered.json?.status === 'recovered-and-reconciled') {
        info(`[Publish All] recovered leftover eBay data for ${sku}`);
        return;
      }
      const recoveryJobId = recovered.json?.recoveryJobId;
      const recoveryAttemptId = recovered.json?.recoveryAttemptId;
      if (typeof recoveryJobId !== 'string' || !SAFE_ID.test(recoveryJobId)
        || typeof recoveryAttemptId !== 'string' || !SAFE_ID.test(recoveryAttemptId)) return;
      // The provider DELETE can be visible to the exact adapter before the
      // catalog capture converges. Wait before the zero-write closeout; the
      // previous ordering logged success first and then left both jobs open.
      await wait(30_000);
      const closed = await runStep(substituteArgv(recoverReconcileArgv, {
        ...values, offerId, recoveryJobId, recoveryAttemptId,
      }));
      if (closed.json?.status === 'recovered-and-reconciled') {
        info(`[Publish All] recovered leftover eBay data for ${sku}`);
      }
    } catch {
      // Best-effort; the item stays visible as blocked in the UI.
    }
  };

  const run = (async (): Promise<void> => {
    try {
      if (handoff) {
        await handoff;
        checkStop();
        step('Loading your store');
      }
      const draftService = await loadDraftService();
      const snapshot = await getSnapshot();
      checkStop();
      // Manual Publish all ready only acts on ready rows. Catalog-wide
      // maintenance can encounter archived and sold-out items, and belongs
      // to the scheduled run. Per-item verification below stays in both.
      const scheduled = startedBy === 'schedule';
      let stuckJobs = new Map<string, string | null>();
      let activeChecks = 0;
      if (scheduled) {
        try {
          stuckJobs = agingCreateJobs(reconcileArgv, dependencies);
          for (const sku of confirmations.keys()) stuckJobs.delete(sku);
          const probe = createObservationTemplate(reconcileArgv);
          if (probe && stuckJobs.size) {
            activeChecks = await recheckActiveCreates(dependencies, probe, stuckJobs, snapshot.rows, (sku) => {
              status.maintenanceSku = sku;
              step('Checking the existing eBay listing against the approved draft');
            });
          }
        } catch {
          // Best-effort. The watchdog keeps showing the warning.
        }
      }
      const possibleWedged = scheduled ? snapshot.rows.filter(
        (row): row is SnapshotRow & { shopify: { sku: string; title: string } } =>
          row.shopify !== null
          && !hasLiveListing(row) && !row.ebay?.restockOffer
          && (row.audit?.attentionReasons?.includes('ebay_unpublished_artifact') === true
            || stuckJobs.has(row.shopify.sku))) : [];
      // The catalog's artifact reason is intentionally broad. Only a row with
      // an exact unresolved ProductPipeline create and a bound draft revision
      // can enter the existing recovery ceremony. Select those executable
      // rows before applying the ten-item cap; otherwise ten unrelated legacy
      // artifacts can consume every slot forever and force a useless census.
      const recoveryCandidates: Array<Readonly<{
        row: SnapshotRow & { shopify: { sku: string; title: string } };
        source: UnresolvedCreateSource;
        revisionDigest: string;
      }>> = [];
      const seenRecoverySkus = new Set<string>();
      if (reconcileArgv && recoverArgv && recoverReconcileArgv && activeChecks < MAX_MAINTENANCE_CHECKS) {
        for (const row of possibleWedged) {
          const sku = row.shopify.sku;
          // A confirmation permits only the two reads below, never residue cleanup.
          if (confirmations.has(sku) || seenRecoverySkus.has(sku)) continue;
          seenRecoverySkus.add(sku);
          try {
            const source = findUnresolvedCreate(sku);
            if (source === null) continue;
            const revisionDigest = latestRevisionDigest(row.id);
            if (revisionDigest === null) continue;
            recoveryCandidates.push({ row, source, revisionDigest });
            if (recoveryCandidates.length + activeChecks >= MAX_MAINTENANCE_CHECKS) break;
          } catch {
            // Read-only selection is best-effort. A row without verified
            // ledger evidence must never consume or receive recovery authority.
          }
        }
      }
      for (const candidate of recoveryCandidates) {
        checkStop();
        status.maintenanceSku = candidate.row.shopify.sku;
        step('Checking for leftover eBay data before selecting items to publish');
        await sweepResidue(candidate);
      }
      status.maintenanceSku = null;
      if (recoveryCandidates.length > 0) step('Reloading your store');
      const freshSnapshot = recoveryCandidates.length > 0 ? await refreshSnapshot() : snapshot;
      const ready = readyRows(freshSnapshot.rows, maxItems);
      status.totalReady = ready.length;
      info(`[Publish All] ${startedBy}: ${ready.length} ready`
        + (recoveryCandidates.length > 0
          ? ` (${recoveryCandidates.length} residue sweeps of ${possibleWedged.length} flagged rows)`
          : ''));

      let consecutiveUnknown = 0;
      let catalogDown = false;
      // Aspects eBay's own refusal named as missing for a category (incident
      // #235), so the gate fills them for later items in that category
      // before a ceremony instead of burning one intent per item.
      const learnedRequired = new Map<string, string[]>();
      for (const [index, row] of ready.entries()) {
        checkStop();
        const sku = row.shopify.sku;
        const title = row.shopify.title;
        const isLast = index === ready.length - 1;
        status.currentSku = sku;
        step('Preparing the draft');
        if (!canCreateListingSku(sku)) {
          record({ sku, title, status: 'skipped', reason: 'Unsupported SKU. Check for an existing eBay custom label before changing any SKU.' });
          continue;
        }
        if (row.readyToListGaps?.includes('condition')) {
          record({ sku, title, status: 'skipped', reason: 'No condition could be determined — add a condition- tag in Shopify or a *USED* / *NEW OLD STOCK* title marker.' });
          continue;
        }

        // Resolve the original attempt before any edit can change its manifest.
        const approval = confirmations.get(sku);
        let verifiedRevision: string | null = null;
        if (approval) {
          const original = latestRevisionDigest(row.id);
          if (!original || !DIGEST.test(original)) {
            record({ sku, title, status: 'skipped', reason: 'Could not read the original draft. No publish was attempted.' });
            continue;
          }
          step('Verifying the earlier attempt with eBay');
          info(`[Publish All] ${startedBy} requested verification of the previous attempt for ${sku}`);
          const blocker = await priorCreateBlocker({
            catalogId: row.id, sku, revisionDigest: original, dispatchArgv, reconcileArgv,
            runStep, lookup: dependencies.findUnresolvedCreate,
            confirmation: { actor: startedBy, approval, pause: async () => {
              step('Waiting 30 seconds before checking eBay a second time');
              await sleep(30_000);
              step('Checking for any listing, offer or inventory on eBay again');
            } },
          });
          if (blocker !== null) {
            record({ sku, title, status: 'skipped', reason: blocker });
            continue;
          }
          verifiedRevision = original;
          step('Previous attempt confirmed missing. Refreshing the draft');
        }

        // Ensure a draft revision exists (pure-inherit save when missing).
        // Incident #213: the draft workspace fails closed while the catalog
        // cache holds an unresolved refresh failure, and the cache does not
        // retry while its snapshot is younger than its TTL. One failed
        // background or webhook refresh therefore skipped every item of the
        // run for up to five minutes. A catalog-side refusal now forces one
        // refresh (a success clears the failure) and prepares the draft again.
        let prepared: string | null = null;
        let prepareFailure: DraftFailure | null = null;
        let reviewReason: string | null = null;
        let specificsNotes: string[] = [];
        for (let attempt = 0; attempt < 2 && prepared === null; attempt += 1) {
          try {
            const dto = await draftService.get(row.id);
            if (status.stopRequested) break;
            specificsNotes = dto.specificsReview?.notes ?? [];
            if (dto.specificsReview?.review.length) {
              reviewReason = dto.specificsReview.review.join(' ');
              break;
            }
            if (verifiedRevision !== null) {
              if (dto.revision?.revisionDigest !== verifiedRevision) {
                prepareFailure = { code: 'LISTING_DRAFT_STALE', detail: null };
                break;
              }
              const payload = { ...draftPayload(dto, {}), catalogId: row.id };
              const saved = await draftService.save(payload, 'publish-all-intent-refresh');
              if (!DIGEST.test(saved.revision.revisionDigest) || saved.revision.revisionDigest === verifiedRevision) {
                prepareFailure = { code: 'DRAFT_REVISION_NOT_REFRESHED', detail: null };
                break;
              }
              prepared = saved.revision.revisionDigest;
            } else if (dto.revision && dto.specificsReview?.changed) {
              const saved = await draftService.save({ ...draftPayload(dto, {}), catalogId: row.id }, 'publish-all-specifics');
              prepared = saved.revision.revisionDigest;
            } else if (dto.revision) {
              prepared = dto.revision.revisionDigest;
            } else {
              const chart = dto.sections.listing.conditionDescription.shopify;
              const note = ((chart ? `${chart} ` : '')
                + 'The photographs show the exact item for sale.').slice(0, 1000);
              const payload = draftPayload(dto, { conditionDescription: note });
              (payload as { catalogId: unknown }).catalogId = row.id;
              const saved = await draftService.save(payload, 'publish-all');
              prepared = saved.revision.revisionDigest;
            }
          } catch (error) {
            prepareFailure = draftFailure(error);
            warn(`[Publish All] draft for ${sku} was refused (${prepareFailure.code}`
              + `${prepareFailure.detail ? `: ${prepareFailure.detail}` : ''})`);
            if (attempt > 0 || catalogDown) break;
            // Incident #261: LISTING_DRAFT_STALE here means the item's facts
            // (store or eBay observation) or its latest revision moved between
            // the read and the first-draft save — e.g. a webhook refresh or a
            // concurrent save landed in between. The save compares content
            // digests, so a fresh read rebases it; prepare once more at once
            // instead of dead-ending in "open the item and save it once".
            if (prepareFailure.code === 'LISTING_DRAFT_STALE') {
              step('Re-reading the item after its details changed');
              continue;
            }
            if (!catalogMayRecover(prepareFailure)) break;
            // Incident #228: the refusal usually follows a census that just
            // failed (throttled or overloaded provider). Re-reading at once
            // hits the same drained rate-limit bucket, so let it refill first.
            step('Waiting for the store to accept reads again');
            await sleep(CATALOG_REREAD_PAUSE_MS);
            step('Re-reading your store before retrying the draft');
            try {
              await refreshSnapshot();
            } catch {
              // The catalog itself cannot be read: stop spending census
              // reads on every remaining item this run.
              catalogDown = true;
              break;
            }
          }
        }
        checkStop();
        if (prepared === null) {
          record({ sku, title, status: 'skipped', reason: reviewReason ?? draftSkipReason(prepareFailure, catalogDown) });
          if (!isLast) await sleep(45_000);
          continue;
        }
        let revisionDigest: string = prepared;

        // TITLE FIT (incident #180): the draft inherits the Shopify title,
        // and the create manifest refuses one over 80 characters. A long
        // store title is shortened into a local draft override (the
        // operator's own override, if any, always fits and is kept). A
        // title-less item skips with a reason that names the real fix.
        // Incident #182: one refused save (e.g. LISTING_DRAFT_STALE when the
        // store basis moved between read and save) used to be swallowed, so
        // the fit never landed. The save is tried twice from a fresh read,
        // and every later Publish-All save carries the fit as well.
        let titleless = false;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const dto = await draftService.get(row.id);
            if (dto.sections.listing.title.draft !== null) break;
            const inherited = dto.sections.listing.title.shopify ?? title;
            const fitted = fitEbayTitle(inherited);
            if (fitted === null) { titleless = true; break; }
            if (inherited.length <= EBAY_TITLE_MAX) break;
            const payload = draftPayload(dto, { title: fitted });
            (payload as { catalogId: unknown }).catalogId = row.id;
            const saved = await draftService.save(payload, 'publish-all-title-fit');
            revisionDigest = saved.revision.revisionDigest;
            info(`[Publish All] shortened the ${inherited.length}-character title for ${sku} to fit eBay`);
            break;
          } catch (error) {
            const code = error instanceof Error && 'code' in error
              ? String((error as { code: unknown }).code) : 'unavailable';
            warn(`[Publish All] title fit for ${sku} was refused (${code})${attempt === 0 ? '; retrying' : ''}`);
          }
        }
        if (titleless) {
          record({ sku, title, status: 'skipped', reason: NO_SHOPIFY_TITLE });
          if (!isLast) await sleep(15_000);
          continue;
        }
        // DESCRIPTION FIT (incident #248): the create manifest binds the
        // approved description to eBay's 4,000-character Inventory
        // Product.description (L30) and preflight refused a longer one as
        // CREATE_INVENTORY_PRODUCT_DESCRIPTION_TOO_LARGE on every run — no
        // repair existed, unlike the title. A long description (inherited or
        // an override) is fitted into a NEW local draft revision before any
        // ceremony, tried twice from a fresh read, so the manifest binds the
        // fitted text and nothing over-long is ever sent.
        let descriptionNote: string | null = null;
        const fitDescription = async (): Promise<boolean> => {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const dto = await draftService.get(row.id);
              const leaf = dto.sections.content.description;
              const current = leaf?.draft ?? leaf?.shopify ?? null;
              if (current === null || current.length <= EBAY_INVENTORY_DESCRIPTION_MAX) return false;
              const fitted = fitEbayDescription(current);
              if (fitted === null || fitted === current) return false;
              step('Shortening the description to fit eBay');
              const payload = draftPayload(dto, { description: fitted });
              (payload as { catalogId: unknown }).catalogId = row.id;
              const saved = await draftService.save(payload, 'publish-all-description-fit');
              revisionDigest = saved.revision.revisionDigest;
              descriptionNote = `Description shortened from ${current.length} to ${fitted.length} characters to fit eBay's ${EBAY_INVENTORY_DESCRIPTION_MAX.toLocaleString('en-US')}-character limit.`;
              info(`[Publish All] shortened the ${current.length}-character description for ${sku} to fit eBay`);
              return true;
            } catch (error) {
              const code = error instanceof Error && 'code' in error
                ? String((error as { code: unknown }).code) : 'unavailable';
              warn(`[Publish All] description fit for ${sku} was refused (${code})${attempt === 0 ? '; retrying' : ''}`);
            }
          }
          return false;
        };
        await fitDescription();
        // eBay requires at least one photo. The store sweep counts each
        // product's media, so a product with none skips here, before any
        // ceremony, with the one fix that works (an operator photo override
        // in the draft still publishes). That count is captured once when
        // the run starts, and a long run takes up to an hour, so photos
        // added since then are missed (incident #194). The draft read is
        // fresh for each item, so its store photos win over the count.
        let photosKnownMissing = false;
        if (row.shopify.imageCount === 0) {
          const dto = await draftService.get(row.id).catch(() => null);
          const images = dto?.sections.content.images;
          photosKnownMissing = !images?.draft && !images?.shopify;
          if (photosKnownMissing) {
            record({ sku, title, status: 'skipped', reason: NO_SHOPIFY_PHOTOS });
            if (!isLast) await sleep(15_000);
            continue;
          }
        }

        // Keep the additional learned-required check, including fields
        // omitted from eBay's schema. Only the shared draft review can
        // supply facts in production. No guessed fallback on a refusal.
        let agentNote: string | null = null;
        try {
          const dto = await draftService.get(row.id);
          const categoryId = dto.sections.listing.category.draft
            ?? dto.sections.listing.category.shopify;
          const specificsRaw = dto.sections.content.itemSpecifics.draft
            ?? dto.sections.content.itemSpecifics.shopify;
          if (categoryId !== null) {
            const taxonomy = await getCategoryAspects(categoryId);
            const learned = learnedRequired.get(categoryId) ?? [];
            if (taxonomy.available || learned.length > 0) {
              const existing = specificsRaw
                ? JSON.parse(specificsRaw) as Record<string, string[]> : {};
              const present = new Set(Object.keys(existing).map((name) => name.toLowerCase()));
              const known = taxonomy.available ? taxonomy.aspects : [];
              const learnedKeys = new Set(learned.map((name) => name.toLowerCase()));
              const missingAspects = [
                ...known.filter((aspect) => (aspect.required || learnedKeys.has(aspect.name.toLowerCase()))
                  && !present.has(aspect.name.toLowerCase())),
                ...learned
                  .filter((name) => !present.has(name.toLowerCase())
                    && !known.some((aspect) => aspect.name.toLowerCase() === name.toLowerCase()))
                  .map((name) => ({ name, required: true, mode: undefined, values: undefined })),
              ];
              let missing = missingAspects.map((aspect) => aspect.name);
              if (missing.length > 0 && fillAspects !== null) {
                const description = dto.sections.content.description;
                step(`Agent is writing missing item specifics (${missing.join(', ')})`);
                const result = await fillAspects({
                  title: dto.sections.listing.title.draft ?? title,
                  description: description?.draft ?? description?.shopify ?? null,
                  categoryId,
                  existing,
                  missing: missingAspects.map((aspect) => ({
                    name: aspect.name,
                    mode: aspect.mode ?? 'FREE_TEXT',
                    values: aspect.values ?? [],
                  })),
                });
                const written = Object.entries(result.filled);
                if (written.length > 0) {
                  try {
                    const payload = draftPayload(dto, {
                      itemSpecifics: JSON.stringify({ ...existing, ...result.filled }),
                    });
                    (payload as { catalogId: unknown }).catalogId = row.id;
                    const saved = await draftService.save(payload, 'publish-all-aspect-agent');
                    revisionDigest = saved.revision.revisionDigest;
                    missing = result.unresolved;
                    agentNote = `Item specifics written by the agent: ${written
                      .map(([name, values]) => `${name} = ${values.join(', ')}`).join('; ')}.`;
                    info(`[Publish All] aspect agent filled ${written.length} for ${sku}`);
                  } catch {
                    // Save refused: fall through and skip with the full list.
                  }
                }
              }
              if (missing.length > 0) {
                record({ sku, title, status: 'skipped',
                  reason: `eBay requires ${missing.join(', ')} for this category${agentNote ? ` (${agentNote.replace(/\.$/, '')}; the rest were not certain)` : ''} — open the item, use the one-click Add buttons in Item specifics, and it will publish next run.` });
                if (!isLast) await sleep(15_000);
                continue;
              }
            }
          }
        } catch {
          // The gate is advisory; preflight remains the authority.
        }

        // Preflight with auto-rebase + transient retry (3 attempts).
        const runPreflight = async (): Promise<{
          manifestDigest: string | null; skipReason: string | null; stop: string | null;
        }> => {
          let manifestDigest: string | null = null;
          let skipReason: string | null = null;
          let stop: string | null = null;
          let refreshed = false;
          let descriptionRepaired = false;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (attempt > 0) {
              step('eBay check hit a temporary error — retrying in 90s');
              await sleep(90_000);
            }
            checkStop();
            step('Checking the listing with eBay (preflight)');
            const values = { catalogId: row.id, sku, revisionDigest };
            const preflight = await runStep(substituteArgv(preflightArgv, values));
            checkStop();
            const code = typeof preflight.json?.code === 'string' ? preflight.json.code : null;
            const digest = preflight.json?.manifestDigest;
            if (typeof digest === 'string' && DIGEST.test(digest)) {
              manifestDigest = digest;
              break;
            }
            // Both codes mean the stored draft predates the item's current
            // state. CREATE_IDENTITY_MISMATCH is the identity half (incident
            // #169): a draft saved before the Shopify SKU was renamed keeps
            // the old SKU forever, and the ceremony checks identity before
            // values, so without this rebase the item could never publish.
            // The rebase keeps the operator's overrides and re-binds them to
            // the item's current identity; preflight then re-checks everything.
            if ((code === 'CREATE_BASE_STALE' || code === 'CREATE_IDENTITY_MISMATCH') && attempt === 0) {
              try {
                const dto = await draftService.get(row.id);
                const payload = draftPayload(dto, {});
                (payload as { catalogId: unknown }).catalogId = row.id;
                const saved = await draftService.save(payload, 'publish-all-rebase');
                revisionDigest = saved.revision.revisionDigest;
                continue;
              } catch {
                skipReason = code === 'CREATE_IDENTITY_MISMATCH'
                  ? 'The saved draft belongs to an older SKU for this item and could not be refreshed — check the SKU is not used by another product, then open the item and save it once.'
                  : 'Shopify changed under the draft and it could not be refreshed — open the item and use “Update draft & publish again”.';
                break;
              }
            }
            // A title refusal means the STORED revision's title is not one
            // eBay accepts (incident #182: the fit had not landed). Incident
            // #184: the manifest checks the title BEFORE base freshness, so
            // a revision that inherited a long store title which has since
            // been shortened in Shopify reports `title`, never
            // CREATE_BASE_STALE. The fresh read then shows a title that
            // fits, so a fit-only repair saved nothing and the item skipped
            // forever. The repair is therefore a refresh save: from a fresh
            // read it re-inherits the current store title (or carries the
            // fit), tried twice, and preflight checks again.
            // Incident #186: the same ordering hides staleness behind EVERY
            // required field, not only the title. A draft saved while the
            // store's photos could not be read (the per-product content read
            // is best-effort) or before the photos were uploaded holds no
            // images forever and reports `images`, never CREATE_BASE_STALE.
            // So any missing-field refusal gets this one refresh; a true
            // no-op refresh is refused by the draft service's duplicate guard.
            const missingField = typeof preflight.json?.field === 'string' ? preflight.json.field : 'field';
            if (code === 'CREATE_REQUIRED_FIELD_MISSING' && !refreshed) {
              refreshed = true;
              let repaired = false;
              for (let repair = 0; repair < 2 && !repaired; repair += 1) {
                try {
                  const dto = await draftService.get(row.id);
                  const payload = draftPayload(dto, {});
                  (payload as { catalogId: unknown }).catalogId = row.id;
                  const saved = await draftService.save(payload,
                    missingField === 'title' ? 'publish-all-title-fit' : 'publish-all-refresh');
                  revisionDigest = saved.revision.revisionDigest;
                  repaired = true;
                } catch (error) {
                  const refused = error instanceof Error && 'code' in error
                    ? String((error as { code: unknown }).code) : 'unavailable';
                  warn(`[Publish All] ${missingField} repair for ${sku} was refused (${refused})${repair === 0 ? '; retrying' : ''}`);
                }
              }
              if (repaired) continue;
            }
            if (code === 'CREATE_REQUIRED_FIELD_MISSING') {
              const field = typeof preflight.json?.field === 'string' ? preflight.json.field : 'a field';
              skipReason = field === 'title'
                ? 'eBay needs a title of 1–80 characters and the draft title could not be shortened automatically — open the item and edit the eBay title.'
                : field === 'images'
                  ? photosKnownMissing
                    ? NO_SHOPIFY_PHOTOS
                    : 'eBay needs 1–24 photos and the store\'s photos could not be read into the draft (only https://cdn.shopify.com images are used) — it retries next run; if this repeats, open the item and check Photos.'
                  : `eBay requires ${field} and the item does not have it yet — open the item to fill it.`;
              break;
            }
            if (code === 'CREATE_TARGET_ALREADY_LISTED') {
              skipReason = 'Already listed on eBay.';
              break;
            }
            // Incident #248: the stored revision's description is over
            // eBay's Inventory limit (the pre-ceremony fit was refused, or
            // the revision changed since). Fit it once into a new revision.
            if (code === 'CREATE_INVENTORY_PRODUCT_DESCRIPTION_TOO_LARGE') {
              if (!descriptionRepaired) {
                descriptionRepaired = true;
                if (await fitDescription()) continue;
              }
              skipReason = `The description is longer than eBay's ${EBAY_INVENTORY_DESCRIPTION_MAX.toLocaleString('en-US')}-character limit and could not be shortened automatically — it retries next run; if this repeats, open the item and shorten the description.`;
              break;
            }
            if ((preflight.json === null || code === 'LISTING_LIFECYCLE_DENIED') && attempt < 2) {
              continue;
            }
            stop = `Preflight refused ${sku}: ${code ?? 'no summary'}`;
            break;
          }
          return { manifestDigest, skipReason, stop };
        };
        let { manifestDigest, skipReason, stop } = await runPreflight();
        if (skipReason !== null) {
          record({ sku, title, status: 'skipped', reason: skipReason });
          if (!isLast) await sleep(20_000);
          continue;
        }
        if (stop !== null || manifestDigest === null) {
          // One unknown refusal must not starve the queue behind it
          // (2026-09-23: five days of runs stalled on repeat halts). The
          // item records failed and the run continues; three consecutive
          // unknowns signal something systemic and stop the run.
          consecutiveUnknown += 1;
          record({ sku, title, status: 'failed',
            reason: stop ?? `Preflight for ${sku} never produced a manifest` });
          if (consecutiveUnknown >= 3) {
            status.stopReason = `Three consecutive preflight failures (last: ${stop ?? sku})`;
            status.state = 'stopped';
            warn(`[Publish All] stopped: ${status.stopReason}`);
            return;
          }
          if (!isLast) await sleep(45_000);
          continue;
        }
        consecutiveUnknown = 0;

        // Dispatch re-derives the whole target from a FRESH store capture, so
        // it can refuse what preflight accepted 40s earlier: a throttled or
        // failed capture (LISTING_LIFECYCLE_DENIED) or Shopify changing in
        // the gap (CREATE_BASE_STALE …). Incident #172: two items failed as
        // "denied" with no retry and no code. A refusal from this set is
        // re-checked once from preflight (which rebases a stale draft) and
        // dispatched again. That is safe: one manifest is one intent forever,
        // so an unchanged draft can only replay-deny, and a create that left
        // a job open on the ledger is never retried here.
        // A refresh save binds the item to a NEW revision, and so to a new
        // manifest and a new intent (one manifest digest is one intent
        // forever). It keeps every override (draftPayload carries them).
        // Incident #278: a refused refresh save dead-ended the item in "A
        // previous attempt already used this draft — open the item and
        // publish from there". Like the prepare step (L134, L106), a stale
        // refusal re-reads at once and a catalog-side refusal re-reads after
        // the census pause; the last refusal code is kept for the reason.
        let refreshRefusal: string | null = null;
        const refreshRevision = async (actor: string): Promise<boolean> => {
          refreshRefusal = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const dto = await draftService.get(row.id);
              const payload = draftPayload(dto, {});
              (payload as { catalogId: unknown }).catalogId = row.id;
              const saved = await draftService.save(payload, actor);
              if (!DIGEST.test(saved.revision.revisionDigest) || saved.revision.revisionDigest === revisionDigest) {
                refreshRefusal = 'DRAFT_REVISION_NOT_REFRESHED';
                return false;
              }
              revisionDigest = saved.revision.revisionDigest;
              refreshRefusal = null;
              return true;
            } catch (error) {
              const failure = draftFailure(error);
              refreshRefusal = failure.code;
              warn(`[Publish All] draft refresh for ${sku} was refused (${failure.code}`
                + `${failure.detail ? `: ${failure.detail}` : ''})`);
              if (attempt > 0) return false;
              if (failure.code === 'LISTING_DRAFT_STALE') {
                step('Re-reading the item after its details changed');
                continue;
              }
              if (!catalogMayRecover(failure) || catalogDown) return false;
              step('Waiting for the store to accept reads again');
              await sleep(CATALOG_REREAD_PAUSE_MS);
              try {
                await refreshSnapshot();
              } catch {
                catalogDown = true;
                return false;
              }
            }
          }
          return false;
        };
        // Incident #235: eBay refused the create because it names an item
        // specific missing that the gate did not ask for. The agent writes
        // exactly those aspects (a true value, or "Does not apply" per L93)
        // into a NEW draft revision, so the retry is a new manifest and a
        // new intent. A value eBay already refused is never re-sent.
        const repairRefusedAspects = async (names: readonly string[]): Promise<boolean> => {
          if (fillAspects === null) return false;
          try {
            const dto = await draftService.get(row.id);
            const categoryId = dto.sections.listing.category.draft
              ?? dto.sections.listing.category.shopify;
            if (categoryId === null) return false;
            const learned = learnedRequired.get(categoryId) ?? [];
            for (const name of names) {
              if (!learned.some((seen) => seen.toLowerCase() === name.toLowerCase())) learned.push(name);
            }
            learnedRequired.set(categoryId, learned);
            const specificsRaw = dto.sections.content.itemSpecifics.draft
              ?? dto.sections.content.itemSpecifics.shopify;
            const existing = specificsRaw
              ? JSON.parse(specificsRaw) as Record<string, string[]> : {};
            const taxonomy = await getCategoryAspects(categoryId).catch(() => null);
            const description = dto.sections.content.description;
            const result = await fillAspects({
              title: dto.sections.listing.title.draft ?? title,
              description: description?.draft ?? description?.shopify ?? null,
              categoryId,
              existing,
              missing: names.map((name) => {
                const known = taxonomy?.available
                  ? taxonomy.aspects.find((aspect) => aspect.name.toLowerCase() === name.toLowerCase())
                  : undefined;
                return { name: known?.name ?? name, mode: known?.mode ?? 'FREE_TEXT', values: known?.values ?? [] };
              }),
            });
            const next: Record<string, string[]> = { ...existing };
            const written: Array<[string, string[]]> = [];
            for (const [name, values] of Object.entries(result.filled)) {
              const prior = Object.keys(next).find((key) => key.toLowerCase() === name.toLowerCase());
              if (prior !== undefined && JSON.stringify(next[prior]) === JSON.stringify(values)) continue;
              if (prior !== undefined) delete next[prior];
              next[name] = values;
              written.push([name, values]);
            }
            if (written.length === 0) return false;
            const payload = draftPayload(dto, { itemSpecifics: JSON.stringify(next) });
            (payload as { catalogId: unknown }).catalogId = row.id;
            const saved = await draftService.save(payload, 'publish-all-aspect-agent');
            revisionDigest = saved.revision.revisionDigest;
            const note = written.map(([name, values]) => `${name} = ${values.join(', ')}`).join('; ');
            agentNote = agentNote
              ? `${agentNote.replace(/\.$/, '')}; ${note}.`
              : `Item specifics written by the agent: ${note}.`;
            info(`[Publish All] aspect agent filled ${written.length} eBay named for ${sku}`);
            return true;
          } catch {
            return false;
          }
        };
        let dispatched: Awaited<ReturnType<StepRunner>> = { json: null };
        let deniedCode: string | null = null;
        let dispatchStatus = 'no-summary';
        let listingId: string | null = null;
        let published = false;
        let verificationNote: string | null = null;
        let providerFailureNote: string | null = null;
        let cleanedDispatch: Record<string, unknown> | null = null;
        // Incident #212: eBay answered a create with a 5xx ("A system error
        // has occurred"). That is eBay's own trouble, not a refusal of the
        // payload, but the item failed for the run, and its draft's intent
        // was spent: every later run was replay-denied
        // (CREATE_INTENT_ALREADY_RECORDED) and skipped until the operator
        // saved the draft by hand. A transient provider failure whose
        // leftovers are cleared gets ONE more attempt after a pause, from a
        // refreshed revision; a replay denial with nothing open on the
        // ledger is refreshed the same way (below).
        let transientRetried = false;
        let aspectRepairTried = false;
        // Why a replay-denied item could not be refreshed (incident #278).
        let replayBlocker: string | null = null;
        for (let providerTry = 0; providerTry < 3; providerTry += 1) {
          for (let pass = 0; pass < 2; pass += 1) {
            step('Pausing 40s before publishing (Shopify rate limit)');
            await sleep(40_000);
            checkStop();
            step('Publishing to eBay');
            dispatched = await runStep(substituteArgv(dispatchArgv, {
              catalogId: row.id, sku, revisionDigest, manifestDigest,
            }));
            deniedCode = dispatched.json?.status === 'denied'
              ? (typeof dispatched.json.code === 'string' ? dispatched.json.code : 'no code')
              : null;
            if (pass > 0 || deniedCode === null) break;
            if (deniedCode === 'CREATE_INTENT_ALREADY_RECORDED') {
              step('Checking the previous publish attempt');
              replayBlocker = await priorCreateBlocker({
                catalogId: row.id, sku, revisionDigest, dispatchArgv, reconcileArgv, runStep,
                lookup: dependencies.findUnresolvedCreate,
              });
              if (replayBlocker !== null) break;
              warn(`[Publish All] ${sku}: an earlier attempt used this draft; refreshing it once`);
              step('An earlier attempt used this draft — refreshing it');
              if (!await refreshRevision('publish-all-intent-refresh')) {
                replayBlocker = 'A previous attempt already used this draft and refreshing it was refused '
                  + `(${refreshRefusal ?? 'unavailable'}) — the next run retries it.`;
                break;
              }
            } else {
              if (!DISPATCH_RECHECK_CODES.has(deniedCode) || findUnresolvedCreate(sku) !== null) break;
              warn(`[Publish All] dispatch refused ${sku}: ${deniedCode}; re-checking once`);
              step(`eBay publish was refused (${deniedCode}) — re-checking in 60s`);
              await sleep(60_000);
            }
            const again = await runPreflight();
            if (again.manifestDigest === null) {
              ({ skipReason, stop } = again);
              break;
            }
            manifestDigest = again.manifestDigest;
          }
          if (deniedCode !== null && (skipReason !== null || stop !== null)) break;
          dispatchStatus = typeof dispatched.json?.status === 'string'
            ? dispatched.json.status : 'no-summary';
          listingId = typeof dispatched.json?.listingId === 'string'
            ? dispatched.json.listingId : null;
          verificationNote = publishVerificationNote(dispatched.json);
          // A listing number alone cannot confirm the saved item specifics.
          published = (dispatchStatus === 'dispatched-and-reconciled'
            || dispatchStatus === 'created-and-reconciled') && listingId !== null
            && /^\d{1,19}$/.test(listingId) && dispatched.json?.specificsStatus === 'verified';
          // eBay read-lag (L63): a create can take 10-60s to appear in a fresh
          // capture. With a listing id in hand, reconcile patiently before
          // declaring failure — the first proving run marked 11 LIVE listings
          // failed for want of this loop (2026-09-23).
          const probe = createObservationTemplate(reconcileArgv);
          if (!published && listingId !== null && probe
            && typeof dispatched.json?.jobId === 'string'
            && typeof dispatched.json?.attemptId === 'string') {
            for (let attempt = 0; attempt < 4 && !published; attempt += 1) {
              step('Confirming the listing is live on eBay');
              await wait(10_000 + attempt * 10_000);
              const reconciled = await runStep(substituteArgv(probe, {
                catalogId: row.id, sku, revisionDigest,
                jobId: dispatched.json.jobId, attemptId: dispatched.json.attemptId,
              }));
              const check = reconciled.json;
              if (!matchesCreateCheck(check, dispatched.json.jobId, dispatched.json.attemptId)
                || (check.listingId != null && check.listingId !== listingId)
                || (check.offerId != null && dispatched.json.offerId != null && check.offerId !== dispatched.json.offerId)) continue;
              published = check.status === 'reconciled' && check.resolution === 'resolved_existing'
                && check.specificsStatus === 'verified' && check.listingId === listingId;
              if (!published) verificationNote = publishVerificationNote(check) ?? verificationNote;
            }
          }
          if (published || listingId !== null || needsSpecificsCheck(dispatched.json)
            || deniedCode !== null || dispatched.json === null) break;
          const failure = providerFailure(dispatched.json);
          warn(`[Publish All] create for ${sku} failed at ${failure.detail}`);
          const refusedAspects = failure.transient || aspectRepairTried
            ? [] : refusedMissingAspects(dispatched.json);
          if (failure.transient) {
            providerFailureNote = failure.detail;
            if (transientRetried) break;
            transientRetried = true;
          } else if (refusedAspects.length > 0) {
            aspectRepairTried = true;
          } else {
            break;
          }
          // Clear what the failed attempt left on eBay first. A retry needs
          // proof the attempt is closed: the ceremony confirmed nothing was
          // created, or the reconcile chain is armed and the ledger holds no
          // open create for the SKU. The fresh preflight then re-proves the
          // item is not on eBay before anything is sent again.
          await cleanupFailedCreate({
            catalogId: row.id, sku, revisionDigest,
            dispatchJson: { ...dispatched.json, manifestDigest },
          });
          cleanedDispatch = dispatched.json;
          const unresolvedAfterCleanup = findUnresolvedCreate(sku);
          if (unresolvedAfterCleanup !== null) {
            await sweepResidue({ row, source: unresolvedAfterCleanup, revisionDigest });
          }
          if ((dispatchStatus !== 'dispatch-failed-confirmed-missing' && !reconcileArgv)
            || findUnresolvedCreate(sku) !== null) {
            break;
          }
          if (failure.transient) {
            step(failure.availabilityLag
              ? 'eBay had not caught up with the item\'s stock yet — retrying in 2 minutes'
              : 'eBay had a temporary server error — retrying in 2 minutes');
            await sleep(120_000);
            if (!await refreshRevision('publish-all-provider-retry')) break;
          } else {
            step(`eBay asked for ${refusedAspects.join(', ')} — the agent is writing it, then retrying`);
            if (!await repairRefusedAspects(refusedAspects)) break;
            await sleep(60_000);
          }
          const again = await runPreflight();
          if (again.manifestDigest === null) {
            ({ skipReason, stop } = again);
            break;
          }
          manifestDigest = again.manifestDigest;
          dispatched = { json: null };
        }
        if (dispatched.json === null && (skipReason !== null || stop !== null)) {
          // The provider retry's preflight refused; the failed attempt was
          // already cleaned up.
          record({ sku, title, status: skipReason !== null ? 'skipped' : 'failed',
            reason: skipReason ?? `${stop} (after eBay's server error: ${providerFailureNote})` });
          if (!isLast) await sleep(20_000);
          continue;
        }
        if (deniedCode !== null && (skipReason !== null || stop !== null)) {
          record({ sku, title, status: skipReason !== null ? 'skipped' : 'failed',
            reason: skipReason ?? `${stop} (after dispatch refused: ${deniedCode})` });
          if (!isLast) await sleep(20_000);
          continue;
        }
        if (published && listingId !== null) {
          const notes = [agentNote, descriptionNote, ...specificsNotes].filter((note): note is string => note !== null);
          record({ sku, title, status: 'published', listingId, ...(notes.length > 0 ? { reason: notes.join(' ') } : {}) });
          info(`[Publish All] ${sku} live as ${listingId}`);
        } else if (listingId !== null || needsSpecificsCheck(dispatched.json)) {
          const reason = verificationNote ?? SPECIFICS_UNCONFIRMED;
          warn(`[Publish All] ${sku} verification pending. ${reason}`);
          record({ sku, title, status: 'failed', reason, ...(listingId ? { listingId } : {}) });
        } else if (dispatched.json?.code === 'CREATE_INTENT_ALREADY_RECORDED') {
          record({ sku, title, status: 'skipped', reason: replayBlocker
            ?? 'The refreshed draft was also refused as already used — the next run retries it.' });
        } else if (deniedCode === 'CREATE_TARGET_ALREADY_LISTED') {
          record({ sku, title, status: 'skipped', reason: 'Already listed on eBay.' });
        } else {
          const rawMessages = dispatched.json?.dispatchFailureEbayErrorMessages;
          const providerMessage = Array.isArray(rawMessages) && typeof rawMessages[0] === 'string'
            ? rawMessages[0] : null;
          if (dispatched.json !== null && dispatched.json !== cleanedDispatch) {
            await cleanupFailedCreate({
              catalogId: row.id, sku, revisionDigest,
              dispatchJson: { ...dispatched.json, manifestDigest },
            });
          }
          record({
            sku, title, status: 'failed',
            reason: providerMessage
              ? `eBay refused the listing: ${providerMessage}${providerFailureNote
                ? ` (${providerFailureNote}; it retries next run)` : ''}`
              : deniedCode !== null
                // Carry the ceremony's code: it names the gate that refused
                // and is what the watchdog groups incidents by.
                ? `The publish did not complete (denied: ${deniedCode}).`
                : `The publish did not complete (${dispatchStatus}).`,
          });
        }
        if (!isLast) await sleep(60_000);
      }
      checkStop();
      status.state = 'finished';
      const published = status.items.filter((item) => item.status === 'published').length;
      info(`[Publish All] finished: ${published} published, `
        + `${status.items.length - published} skipped/failed of ${status.totalReady}`);
    } catch (error) {
      status.stopReason = error instanceof Error ? error.message : 'unexpected failure';
      status.state = 'stopped';
      if (error === stopped) info('[Publish All] stopped by operator');
      else warn(`[Publish All] crashed: ${status.stopReason}`);
    } finally {
      status.currentSku = null;
      status.maintenanceSku = null;
      step(null);
      status.stopRequested = false;
      status.finishedAtUtc = now();
      releasePublishLock();
    }
  })();

  return { started: true, run };
}

/**
 * Operator-armed schedule: PUBLISH_ALL_INTERVAL_MINUTES (min 60). Arming the
 * variable is the operator's standing batch approval, exactly like the
 * armed inventory sweep. Off by default; absent or invalid = no schedule.
 */
export function initPublishAllSchedule(
  dependencies: PublishAllDependencies = {},
): NodeJS.Timeout | null {
  const raw = process.env.PUBLISH_ALL_INTERVAL_MINUTES;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes) || minutes < 60 || minutes > 10_080) {
    warn('[Publish All] PUBLISH_ALL_INTERVAL_MINUTES invalid; schedule not armed');
    return null;
  }
  info(`[Publish All] scheduled every ${minutes} minutes`);
  // Check aged live creates once, without starting a batch or waiting a
  // full schedule interval after a deployment. Never publish on startup.
  const initial = setTimeout(() => {
    recheckAfterStartup(dependencies).catch(() => warn('[Publish All] startup verification unavailable'));
  }, 30_000);
  initial.unref?.();
  const timer = setInterval(() => {
    const result = startPublishAllRun('schedule', dependencies);
    if (!result.started) info('[Publish All] scheduled run skipped (busy or unarmed)');
  }, minutes * 60_000);
  timer.unref?.();
  return timer;
}
