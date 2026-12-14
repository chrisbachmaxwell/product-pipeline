/**
 * Pure alignment-manifest derivation for the isolated price/inventory
 * operator CLI. No store, network, credential, or provider access happens
 * here.
 *
 * An alignment manifest names exactly one field (`price` or `quantity`) on
 * exactly one eBay listing target and carries the deterministic
 * before-value (the current eBay observed state) and after-value (the
 * Shopify source state). The manifest derives deterministically from one
 * fresh workspace basis, so `plan` and `dispatch` computing different
 * digests proves the drift moved and fails the ceremony closed.
 *
 * Slice boundary: exact-target, one field, one action at a time. Continuous
 * or automatic price/inventory sync is a separate future slice with its own
 * gates. See docs/PRICE_INVENTORY_DISPATCH.md.
 */
import {
  sha256Digest,
  type Digest,
  type ListingIdentity,
} from '../listing-control-store/index.js';
import { LISTING_DRAFT_SCOPE } from '../listing-control-config.js';
import type { ListingDraftBasis } from '../server/listing-draft-service.js';

export class AlignmentManifestError extends Error {
  constructor(readonly code:
    | 'PLAN_FIELD_INVALID'
    | 'PLAN_TARGET_NOT_MANAGED'
    | 'PLAN_SOURCE_VALUE_INVALID'
    | 'PLAN_NO_DRIFT') {
    super('Alignment manifest derivation failed');
    this.name = 'AlignmentManifestError';
  }
}

const deny = (code: ConstructorParameters<typeof AlignmentManifestError>[0]): never => {
  throw new AlignmentManifestError(code);
};

export const ALIGNMENT_FIELDS = Object.freeze(['price', 'quantity'] as const);
export type AlignmentField = (typeof ALIGNMENT_FIELDS)[number];

/** Positive decimal money amount with at most two fraction digits. */
const PRICE_AMOUNT = /^[0-9]{1,10}(\.[0-9]{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const QUANTITY = /^(0|[1-9][0-9]{0,8})$/;

export type ParsedAlignmentPrice = Readonly<{ value: string; currency: string }>;

/**
 * The Shopify source price is the canonical JSON `{amount, currency}` string
 * produced by the draft basis. Anything else — extra keys, a non-positive or
 * malformed amount, a non-ISO currency — fails closed.
 */
export function parseAlignmentPrice(serialized: string): ParsedAlignmentPrice {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  const record = parsed as Record<string, unknown>;
  if (JSON.stringify(Object.keys(record).sort()) !== '["amount","currency"]') {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  const amount = record.amount;
  const currency = record.currency;
  if (typeof amount !== 'string' || !PRICE_AMOUNT.test(amount) || Number(amount) <= 0
    || typeof currency !== 'string' || !CURRENCY.test(currency)) {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  return Object.freeze({ value: amount, currency });
}

/** The Shopify source quantity is a stringified non-negative safe integer. */
export function parseAlignmentQuantity(serialized: string): number {
  if (!QUANTITY.test(serialized)) return deny('PLAN_SOURCE_VALUE_INVALID');
  const quantity = Number(serialized);
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  return quantity;
}

/**
 * Best Offer floors a Trading price alignment must lower in the SAME revise
 * (L105). eBay refuses a Buy It Now price at or below the listing's
 * auto-accept or auto-decline (minimum) offer price with error 23004, and
 * `ReviseInventoryStatus` cannot touch either, so without this every Shopify
 * price drop to or below a floor is rejected forever. A null member means the
 * listing has no such floor and none is written.
 */
export type BestOfferFloors = Readonly<{
  autoAccept: ParsedAlignmentPrice | null;
  minimum: ParsedAlignmentPrice | null;
}>;

export type AlignmentManifest = Readonly<{
  schemaVersion: 1;
  scope: typeof LISTING_DRAFT_SCOPE;
  identity: ListingIdentity;
  field: AlignmentField;
  before: string | null;
  after: string;
  /** Present only when the new price collides with a Best Offer floor. */
  bestOfferFloors?: BestOfferFloors;
}>;

export type DerivedAlignmentManifest = Readonly<{
  manifest: AlignmentManifest;
  manifestDigest: Digest;
}>;

function assertManagedIdentity(identity: ListingIdentity): void {
  const inventoryManaged = identity.managementModel === 'inventory_api'
    && identity.ebayInventorySku !== null
    && identity.ebayOfferId !== null
    && identity.ebayListingId !== null;
  const tradingManaged = identity.managementModel === 'trading_api'
    && identity.ebayInventorySku === null
    && identity.ebayOfferId === null
    && identity.ebayListingId !== null;
  if (!inventoryManaged && !tradingManaged) deny('PLAN_TARGET_NOT_MANAGED');
}

function assertValidAfterValue(field: AlignmentField, after: string): void {
  if (field === 'price') parseAlignmentPrice(after);
  else parseAlignmentQuantity(after);
}

function buildManifest(input: {
  identity: ListingIdentity;
  field: AlignmentField;
  before: string | null;
  after: string;
  bestOfferFloors?: BestOfferFloors | null;
}): DerivedAlignmentManifest {
  // The floors key is added only when present, so every manifest without a
  // Best Offer collision keeps its exact pre-L105 digest.
  const manifest: AlignmentManifest = Object.freeze({
    schemaVersion: 1 as const,
    scope: LISTING_DRAFT_SCOPE,
    identity: input.identity,
    field: input.field,
    before: input.before,
    after: input.after,
    ...(input.bestOfferFloors ? { bestOfferFloors: input.bestOfferFloors } : {}),
  });
  return Object.freeze({ manifest, manifestDigest: sha256Digest(manifest) });
}

type MoneyLike = Readonly<{ value: string; currency: string }> | null | undefined;

/** Exact integer cents of a plain decimal amount; null for anything else. */
function toCents(amount: string): number | null {
  const match = /^([0-9]{1,10})(?:\.([0-9]{1,2}))?$/u.exec(amount);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

function fromCents(cents: number, currency: string): ParsedAlignmentPrice {
  return Object.freeze({
    value: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`,
    currency,
  });
}

/**
 * Lower one Best Offer floor that would collide with the new price, keeping
 * the seller's own ratio to the old price (e.g. auto-accept at 89% of BIN
 * stays at 89% of the new BIN), and always strictly below `limitCents`.
 */
function lowerFloor(floorCents: number, oldCents: number | null, newCents: number,
  limitCents: number): number {
  const scaled = oldCents !== null && oldCents > floorCents
    ? Math.floor((newCents * floorCents) / oldCents)
    : limitCents - 1;
  return Math.min(scaled, limitCents - 1);
}

/**
 * Derive the Best Offer floors a Trading price alignment must write with the
 * new price, or null when the new price leaves both floors strictly below it
 * (the ordinary case: nothing extra is written). Pure and deterministic from
 * the one workspace read, so plan and dispatch agree byte-for-byte.
 *
 * Fails closed to null (no adjustment, eBay keeps refusing loudly) on any
 * value it cannot reason about exactly: a currency mismatch or a malformed
 * amount. A floor that would have to drop to zero or below is refused the
 * same way rather than written.
 */
export function deriveBestOfferFloors(input: {
  oldPrice: MoneyLike;
  newPrice: ParsedAlignmentPrice;
  autoAccept: MoneyLike;
  minimum: MoneyLike;
}): BestOfferFloors | null {
  const { newPrice } = input;
  const newCents = toCents(newPrice.value);
  if (newCents === null) return null;
  const centsOf = (money: MoneyLike): number | null | 'invalid' => {
    if (money === null || money === undefined) return null;
    if (money.currency !== newPrice.currency) return 'invalid';
    return toCents(money.value) ?? 'invalid';
  };
  const autoAccept = centsOf(input.autoAccept);
  const minimum = centsOf(input.minimum);
  if (autoAccept === 'invalid' || minimum === 'invalid') return null;
  const oldParsed = centsOf(input.oldPrice);
  const oldCents = oldParsed === 'invalid' ? null : oldParsed;

  let nextAutoAccept = autoAccept;
  if (autoAccept !== null && autoAccept >= newCents) {
    nextAutoAccept = lowerFloor(autoAccept, oldCents, newCents, newCents);
  }
  let nextMinimum = minimum;
  const minimumLimit = nextAutoAccept ?? newCents;
  if (minimum !== null && minimum >= minimumLimit) {
    nextMinimum = lowerFloor(minimum, oldCents, newCents, minimumLimit);
  }
  if (nextAutoAccept === autoAccept && nextMinimum === minimum) return null;
  if ((nextAutoAccept !== null && nextAutoAccept <= 0)
    || (nextMinimum !== null && nextMinimum <= 0)) {
    return null;
  }
  return Object.freeze({
    autoAccept: nextAutoAccept === null ? null : fromCents(nextAutoAccept, newPrice.currency),
    minimum: nextMinimum === null ? null : fromCents(nextMinimum, newPrice.currency),
  });
}

function parseOptionalMoneyJson(serialized: string | null): MoneyLike {
  if (serialized === null) return null;
  try {
    const parsed = JSON.parse(serialized) as { amount?: unknown; currency?: unknown };
    return typeof parsed.amount === 'string' && typeof parsed.currency === 'string'
      ? { value: parsed.amount, currency: parsed.currency }
      : null;
  } catch {
    return null;
  }
}

/**
 * Parse an operator-supplied `--best-offer-floors` value for `reconcile`
 * (the exact JSON `plan` printed under `manifest.bestOfferFloors`). Strict:
 * exactly the two keys, each null or a valid price.
 */
export function parseBestOfferFloors(serialized: string): BestOfferFloors {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || JSON.stringify(Object.keys(parsed).sort()) !== '["autoAccept","minimum"]') {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  const member = (value: unknown): ParsedAlignmentPrice | null => {
    if (value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)
      || JSON.stringify(Object.keys(value).sort()) !== '["currency","value"]') {
      return deny('PLAN_SOURCE_VALUE_INVALID');
    }
    const { value: amount, currency } = value as Record<string, unknown>;
    if (typeof amount !== 'string' || !PRICE_AMOUNT.test(amount) || Number(amount) <= 0
      || typeof currency !== 'string' || !CURRENCY.test(currency)) {
      return deny('PLAN_SOURCE_VALUE_INVALID');
    }
    return Object.freeze({ value: amount, currency });
  };
  const record = parsed as Record<string, unknown>;
  const floors = { autoAccept: member(record.autoAccept), minimum: member(record.minimum) };
  if (floors.autoAccept === null && floors.minimum === null) {
    return deny('PLAN_SOURCE_VALUE_INVALID');
  }
  return Object.freeze(floors);
}

/**
 * Canonical decimal form of a money amount, for comparison only.
 *
 * Trailing fractional zeros are removed exactly — no float parsing, so no
 * rounding is introduced: "1899.0" and "1899.00" both fold to "1899", and
 * "164.950" folds to "164.95". Anything that is not a plain decimal is
 * returned unchanged so it can never compare equal to something it is not.
 */
function canonicalAmount(amount: string): string {
  if (!/^-?\d+(\.\d+)?$/u.test(amount)) return amount;
  if (!amount.includes('.')) return amount;
  const trimmed = amount.replace(/0+$/u, '').replace(/\.$/u, '');
  return trimmed === '' || trimmed === '-' ? amount : trimmed;
}

/**
 * True when the eBay observed value and the Shopify source value are the same
 * aligned value, ignoring representation.
 *
 * Plain string equality reported false drift on live data: eBay returns
 * `{"amount":"1899.0"}` where Shopify holds `{"amount":"1899.00"}` for a
 * listing whose price is identical. Planning that as drift would dispatch a
 * real provider write that changes nothing — wasted eBay calls, noise in the
 * audit chain, and an avoidable chance of a failed write on a listing that
 * needed no work at all.
 *
 * Only the numeric amount is normalized. Currency must still match exactly,
 * malformed values never fold together, and the manifest is still built from
 * the ORIGINAL strings so the value dispatched to eBay is Shopify's own, not
 * a rewritten one.
 */
function isSameAlignedValue(
  field: AlignmentField,
  before: string | null,
  after: string,
): boolean {
  if (before === after) return true;
  if (field !== 'price' || before === null) return false;
  let left: unknown;
  let right: unknown;
  try {
    left = JSON.parse(before);
    right = JSON.parse(after);
  } catch {
    return false;
  }
  const asMoney = (value: unknown): { amount: string; currency: string } | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      && typeof (value as Record<string, unknown>).amount === 'string'
      && typeof (value as Record<string, unknown>).currency === 'string'
      ? value as { amount: string; currency: string }
      : null;
  const leftMoney = asMoney(left);
  const rightMoney = asMoney(right);
  if (leftMoney === null || rightMoney === null) return false;
  return leftMoney.currency === rightMoney.currency
    && canonicalAmount(leftMoney.amount) === canonicalAmount(rightMoney.amount);
}

/**
 * Incident #282: eBay's "0 available" is not "ended". A listing can stay
 * live at 0 (the out-of-stock option keeps it in the active list -- L141
 * saw OUT_OF_STOCK listings in production), and L64 proved a reported 0 on
 * the Inventory model can leave the listing buyable. Treating Shopify 0 ==
 * eBay 0 as "no drift" skipped the listing silently (skippedNoDrift, no
 * skip code), recorded a 0 belief that kept it out of every suspected-only
 * sweep, and left it live while the watchdog paged OVERSELL_EXPOSURE.
 *
 * True only for a quantity target whose Shopify source is exactly 0 and
 * whose fresh eBay detail read proves the listing is still ACTIVE. Anything
 * else (ended, unread, a positive quantity) keeps the no-drift skip.
 */
function isLiveListingAtZero(
  basis: ListingDraftBasis,
  field: AlignmentField,
  after: string,
): boolean {
  return field === 'quantity'
    && after === '0'
    && basis.workspace?.ebayDetail?.actual.lifecycle.active === true;
}

/**
 * Derive the deterministic alignment manifest from one fresh workspace
 * basis: before = current eBay observed value, after = Shopify source value.
 * Fails closed on an unmanaged or partially-bound target, a missing or
 * invalid source value, or the absence of drift (`before === after` means
 * there is nothing to align and no write may be planned).
 */
export function deriveAlignmentManifest(input: {
  basis: ListingDraftBasis;
  field: AlignmentField;
  /**
   * Sell-out policy (`--end-at-zero`): a listing that is still LIVE while
   * Shopify is at 0 must be ended even when eBay already reports 0
   * available. See {@link isLiveListingAtZero}.
   */
  endLiveAtZero?: boolean;
}): DerivedAlignmentManifest {
  const { basis, field } = input;
  if (!ALIGNMENT_FIELDS.includes(field)) deny('PLAN_FIELD_INVALID');
  assertManagedIdentity(basis.identity);
  const after = basis.source[field];
  if (after === null) return deny('PLAN_SOURCE_VALUE_INVALID');
  assertValidAfterValue(field, after);
  const before = basis.observed[field];
  if (isSameAlignedValue(field, before, after)) {
    if (input.endLiveAtZero === true && isLiveListingAtZero(basis, field, after)) {
      return buildManifest({ identity: basis.identity, field, before, after });
    }
    deny('PLAN_NO_DRIFT');
  }
  // L105: a Trading price drop to or below a Best Offer floor must lower that
  // floor in the same revise, or eBay refuses it (23004) on every sweep. The
  // Inventory-model bulk price call cannot carry offer terms, so that model
  // is unchanged (and still surfaces eBay's refusal).
  const commerce = basis.workspace?.ebayDetail?.actual.commerce;
  const bestOfferFloors = field === 'price' && basis.identity.managementModel === 'trading_api'
    ? deriveBestOfferFloors({
      oldPrice: parseOptionalMoneyJson(before),
      newPrice: parseAlignmentPrice(after),
      autoAccept: commerce?.bestOfferAutoAcceptPrice,
      minimum: commerce?.bestOfferMinimumPrice,
    })
    : null;
  return buildManifest({ identity: basis.identity, field, before, after, bestOfferFloors });
}

/**
 * Rebuild the exact manifest from operator-supplied before/after values and
 * the live identity, for `reconcile`: the recomputed digest must match the
 * digest printed by `plan`, which binds the supplied values to the dispatched
 * manifest byte-for-byte. Drift is deliberately not required here — after a
 * successful alignment the observed value equals `after`.
 */
export function reconstructAlignmentManifest(input: {
  identity: ListingIdentity;
  field: AlignmentField;
  before: string | null;
  after: string;
  bestOfferFloors?: BestOfferFloors | null;
}): DerivedAlignmentManifest {
  if (!ALIGNMENT_FIELDS.includes(input.field)) deny('PLAN_FIELD_INVALID');
  assertManagedIdentity(input.identity);
  assertValidAfterValue(input.field, input.after);
  return buildManifest(input);
}

export type AlignmentComparison = Readonly<{
  effect: 'effect_observed' | 'effect_absent';
  observedValue: string | null;
}>;

/**
 * Post-dispatch comparison: a single-field alignment either landed exactly
 * (`effect_observed`) or it did not (`effect_absent`); there is no partial
 * state for one field.
 */
export function compareAlignedState(input: {
  manifest: AlignmentManifest;
  freshBasis: ListingDraftBasis;
}): AlignmentComparison {
  const observedValue = input.freshBasis.observed[input.manifest.field] ?? null;
  return Object.freeze({
    effect: observedValue === input.manifest.after
      ? 'effect_observed' as const
      : 'effect_absent' as const,
    observedValue,
  });
}
