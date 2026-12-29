/**
 * Bounded eBay Inventory-API alignment adapter for the isolated
 * price/inventory operator CLI. Each alignment uses one POST to
 * `/sell/inventory/v1/bulk_update_price_quantity`, carrying exactly ONE
 * request entry for exactly one SKU and one offer. A price dispatch and a
 * quantity dispatch are structurally cross-contamination-proof: before the
 * request leaves this module the serialized body is re-parsed and every key
 * is asserted — a price body can never contain a quantity/availability key
 * and a quantity body can never contain a price key. Errors are redacted to
 * fixed codes; no token, URL, payload, or provider body is ever thrown or
 * logged.
 *
 * Sell-out and restock also support exact offer withdrawal, publication
 * and fresh GETs of the SKU's offers and inventory item. An unpublished
 * offer requires a separate SKU update and single-field changes via full
 * offer replacement. A price change requires the approved original price
 * and verified stock, preserving all other editable terms. This module is
 * intentionally not imported by the server, webhooks, schedulers, or any
 * legacy sync path. Provider writes are reachable only
 * from the dispatch ceremony in `program.ts`, which requires a reserved
 * migration-store job under a live one-action approval before calling it.
 */
import { createProductionDispatchTokenProvider } from '../listing-revise-admin/dispatch-adapter.js';
import { isExactEmptyOffersResponse } from '../shared/ebay-empty-offers.js';

export { createProductionDispatchTokenProvider };

const EBAY_BULK_UPDATE_URL = 'https://api.ebay.com/sell/inventory/v1/bulk_update_price_quantity';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const SAFE_SKU = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EXACT_OFFER_ID = /^[0-9]{1,19}$/;
const PRICE_AMOUNT = /^[0-9]{1,10}(\.[0-9]{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;

export class AlignDispatchError extends Error {
  constructor(readonly code:
    | 'ALIGN_DISPATCH_AUTHORITY_UNAVAILABLE'
    | 'ALIGN_DISPATCH_TARGET_INVALID'
    | 'ALIGN_DISPATCH_PAYLOAD_INVALID'
    | 'ALIGN_DISPATCH_PAYLOAD_TOO_LARGE'
    | 'ALIGN_DISPATCH_WRITE_FAILED'
    | 'ALIGN_DISPATCH_READ_FAILED'
    | 'ALIGN_DISPATCH_REJECTED') {
    super('Price/inventory alignment dispatch adapter failed');
    this.name = 'AlignDispatchError';
  }
}

const deny = (code: ConstructorParameters<typeof AlignDispatchError>[0]): never => {
  throw new AlignDispatchError(code);
};

type FetchLike = typeof fetch;

export type AlignPriceInput = Readonly<{
  sku: string;
  offerId: string;
  price: Readonly<{ value: string; currency: string }>;
}>;

export type AlignQuantityInput = Readonly<{
  sku: string;
  offerId: string;
  quantity: number;
}>;

type RestockTarget = AlignPriceInput & Readonly<{ listingId: string }>;
export type RestockOfferInput = RestockTarget & Readonly<{
  status: 'PUBLISHED' | 'UNPUBLISHED';
  listingStatus: 'ENDED' | 'OUT_OF_STOCK';
  /** CLI-only evidence from exactRestockRow's fresh two-store capture. */
  catalogHistoryVerified?: true;
  /** Only for an explicitly approved transition from this price to input.price. */
  approvedEbayPriceCents?: number;
  /** Supply only after the quantity update to verify it before publishing. */
  quantity?: number;
}>;
export type ActiveRestockInput = RestockTarget & Readonly<{ quantity: number }>;
type RestockVerification = Readonly<{
  verifyRestockOffer: (input: RestockOfferInput) => Promise<void>;
  restoreUnpublishedStock: (
    input: RestockOfferInput & { quantity: number }, onBeforeWrite?: () => void,
  ) => Promise<void>;
  updateUnpublishedPrice: (
    input: RestockOfferInput & { approvedEbayPriceCents: number; quantity: number }, onBeforeWrite: () => void,
  ) => Promise<void>;
  verifyActiveRestock: (input: ActiveRestockInput) => Promise<void>;
}>;

// Older alignment-only adapters cannot authorize a retained-offer restock.
export type PriceInventoryDispatchAdapter = Readonly<{
  updateOfferPrice: (input: AlignPriceInput) => Promise<void>;
  updateOfferQuantity: (input: AlignQuantityInput) => Promise<void>;
  /**
   * The Inventory-model END: withdraw the published offer, which ends the
   * live listing. Added 2026-09-14 after the L64 oversell — end-at-zero
   * routed inventory-model listings into a quantity-0 update this account
   * cannot honor (out-of-stock option off), so a sold-out item stayed
   * buyable on eBay and oversold.
   */
  withdrawOffer: (input: Readonly<{ sku: string; offerId: string }>) => Promise<void>;
  /** GET the one offer bound to a SKU; null when none exists. */
  getOfferBySku: (sku: string) => Promise<{ offerId: string; status: string } | null>;
  /**
   * Publish an UNPUBLISHED offer — the Inventory API's relist (L83: the
   * restock half of the L64 sell-out guard). Returns the new listing id.
   */
  publishOffer: (offerId: string) => Promise<string>;
}> & Partial<RestockVerification>;

// Only these bounded reasons cross the CLI boundary. Provider responses may
// contain seller data and must never reach the UI, logs or attempt journal.
type RestockRefusal =
  | 'RESTOCK_READ_FAILED' | 'RESTOCK_EBAY_AUTH' | 'RESTOCK_EBAY_BUSY' | 'RESTOCK_EBAY_WARNING'
  | 'RESTOCK_OFFER_COUNT' | 'RESTOCK_OFFER_IDENTITY' | 'RESTOCK_OFFER_HISTORY'
  | 'RESTOCK_OFFER_STATUS' | 'RESTOCK_OFFER_FORMAT' | 'RESTOCK_OFFER_HOLD' | 'RESTOCK_OFFER_TERMS'
  | 'RESTOCK_PRICE_APPROVAL_CHANGED' | 'RESTOCK_PRICE_TERMS'
  | 'RESTOCK_PRICE_MISSING' | 'RESTOCK_PRICE_CHANGED' | 'RESTOCK_OFFER_STOCK';

export class RestockReadError extends AlignDispatchError {
  constructor(readonly reason: RestockRefusal, readonly ebayPriceCents?: number) {
    super('ALIGN_DISPATCH_READ_FAILED');
  }
}

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return deny('ALIGN_DISPATCH_READ_FAILED');
  }
  return value as Record<string, unknown>;
}

// eBay can return additional fractional zeroes. Never round a genuine
// sub-cent value, parse exponent notation or change the approved payload.
const PROVIDER_USD = /^[0-9]{1,10}(?:\.[0-9]{1,2}0{0,6})?$/u;

function usdCents(value: unknown, grammar = PRICE_AMOUNT): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const price = value as Record<string, unknown>;
  if (price.currency !== 'USD' || typeof price.value !== 'string' || !grammar.test(price.value)) {
    return null;
  }
  const [dollars, cents = ''] = price.value.split('.');
  const amount = Number(dollars) * 100 + Number(cents.slice(0, 2).padEnd(2, '0'));
  return amount > 0 ? amount : null;
}

// eBay Inventory API, EbayOfferDetailsWithId (updateOffer) is a complete
// replacement. Unknown keys must stop the update rather than silently dropping
// new terms or copying GET-only fields into the PUT.
const editableTerms = new Set([
  'availableQuantity', 'categoryId', 'charity', 'extendedProducerResponsibility',
  'hideBuyerDetails', 'includeCatalogProductDetails', 'listingDescription', 'listingDuration',
  'listingPolicies', 'listingStartDate', 'lotSize', 'merchantLocationKey', 'pricingSummary',
  'quantityLimitPerBuyer', 'regulatory', 'secondaryCategoryId', 'storeCategoryNames', 'tax',
]);
const readOnlyTerms = new Set([
  'sku', 'status', 'format', 'marketplaceId', 'offerId', 'listing', 'errors', 'warnings',
]);

function unpublishedTerms(detail: Record<string, unknown>): Record<string, unknown> {
  const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  if (detail.format !== 'FIXED_PRICE') throw new RestockReadError('RESTOCK_OFFER_FORMAT');
  // Require the price on this exact response. Never patch missing terms
  // with values from Shopify or a different eBay response.
  if (detail.pricingSummary == null || readObject(detail.pricingSummary).price == null) {
    throw new RestockReadError('RESTOCK_PRICE_MISSING');
  }
  const policies = readObject(detail.listingPolicies ?? {});
  if (!nonempty(detail.categoryId) || !nonempty(detail.merchantLocationKey)
    || !nonempty(policies.fulfillmentPolicyId) || !nonempty(policies.paymentPolicyId)
    || !nonempty(policies.returnPolicyId)
    || (detail.listingDuration !== undefined && detail.listingDuration !== 'GTC')) {
    throw new RestockReadError('RESTOCK_OFFER_TERMS');
  }
  const terms: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (readOnlyTerms.has(key)) continue;
    if (!editableTerms.has(key) || value == null) throw new RestockReadError('RESTOCK_OFFER_TERMS');
    terms[key] = value;
  }
  return terms;
}

// Relisting authorizes a simple fixed-price change only. Minimum advertised
// price, strikethrough pricing, auctions and Best Offer thresholds that no
// longer fit the new price require a separate seller decision.
function checkPriceTerms(offer: Record<string, unknown>, desiredCents: number): void {
  const reject = (): never => { throw new RestockReadError('RESTOCK_PRICE_TERMS'); };
  const terms = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : reject();
  if (offer.pricingSummary != null) {
    const summary = terms(offer.pricingSummary);
    if (Object.keys(summary).some(key => key !== 'price')
      || (summary.price != null && Object.keys(terms(summary.price))
        .some(key => key !== 'value' && key !== 'currency'))) reject();
  }
  if (offer.listingPolicies === undefined) return;
  const best = terms(offer.listingPolicies).bestOfferTerms;
  if (best === undefined) return;
  const settings = terms(best);
  if (Object.keys(settings).some(key => !['bestOfferEnabled', 'autoAcceptPrice', 'autoDeclinePrice'].includes(key))
    || (settings.bestOfferEnabled !== undefined && typeof settings.bestOfferEnabled !== 'boolean')) reject();
  const threshold = (amount: unknown) => {
    if (amount === undefined) return null;
    const cents = usdCents(amount, PROVIDER_USD);
    if (cents === null || cents >= desiredCents || settings.bestOfferEnabled === false) reject();
    return cents;
  };
  const accept = threshold(settings.autoAcceptPrice);
  const decline = threshold(settings.autoDeclinePrice);
  if (accept !== null && decline !== null && decline >= accept) reject();
}

function checkedWriteResult(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return deny('ALIGN_DISPATCH_REJECTED');
  }
  const result = value as Record<string, unknown>;
  for (const list of [result.errors, result.warnings]) {
    if (list !== undefined && (!Array.isArray(list) || list.length)) deny('ALIGN_DISPATCH_REJECTED');
  }
  return result;
}

function parseWriteResult(text: string): Record<string, unknown> {
  try {
    return checkedWriteResult(JSON.parse(text));
  } catch {
    return deny('ALIGN_DISPATCH_REJECTED');
  }
}

function collectKeys(value: unknown, keys: string[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, keys);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      keys.push(key);
      collectKeys(entry, keys);
    }
  }
}

/**
 * Serialize the one bounded bulk_update_price_quantity body and assert its
 * structure on the serialized form: exactly one request entry, exactly one
 * offer, and zero cross-field contamination between price and quantity.
 */
export function buildBulkUpdateBody(
  field: 'price' | 'quantity',
  input: AlignPriceInput | AlignQuantityInput,
): string {
  if (!SAFE_SKU.test(input.sku) || !EXACT_OFFER_ID.test(input.offerId)) {
    deny('ALIGN_DISPATCH_TARGET_INVALID');
  }
  let request: Record<string, unknown>;
  if (field === 'price') {
    const { price } = input as AlignPriceInput;
    if (!price || typeof price.value !== 'string' || !PRICE_AMOUNT.test(price.value)
      || Number(price.value) <= 0 || typeof price.currency !== 'string'
      || !CURRENCY.test(price.currency)) {
      deny('ALIGN_DISPATCH_PAYLOAD_INVALID');
    }
    request = {
      sku: input.sku,
      offers: [{
        offerId: input.offerId,
        price: { value: price.value, currency: price.currency },
      }],
    };
  } else {
    const { quantity } = input as AlignQuantityInput;
    if (!Number.isSafeInteger(quantity) || quantity < 0) {
      deny('ALIGN_DISPATCH_PAYLOAD_INVALID');
    }
    request = {
      sku: input.sku,
      shipToLocationAvailability: { quantity },
      offers: [{ offerId: input.offerId, availableQuantity: quantity }],
    };
  }
  const body = JSON.stringify({ requests: [request] });
  if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) {
    deny('ALIGN_DISPATCH_PAYLOAD_TOO_LARGE');
  }

  // Structural assertions on the serialized body: re-parse it and inspect
  // every key so a value (e.g. an unusual SKU) can never fool the check.
  const reparsed = JSON.parse(body) as { requests?: unknown };
  if (!Array.isArray(reparsed.requests) || reparsed.requests.length !== 1) {
    deny('ALIGN_DISPATCH_PAYLOAD_INVALID');
  }
  const onlyRequest = (reparsed.requests as unknown[])[0] as Record<string, unknown>;
  if (!Array.isArray(onlyRequest.offers) || onlyRequest.offers.length !== 1) {
    deny('ALIGN_DISPATCH_PAYLOAD_INVALID');
  }
  const keys: string[] = [];
  collectKeys(reparsed, keys);
  if (field === 'price' && keys.some((key) => /quantity|availab/i.test(key))) {
    deny('ALIGN_DISPATCH_PAYLOAD_INVALID');
  }
  if (field === 'quantity' && keys.some((key) => /price/i.test(key))) {
    deny('ALIGN_DISPATCH_PAYLOAD_INVALID');
  }
  return body;
}

export function createPriceInventoryDispatchAdapter(dependencies: Readonly<{
  fetchImpl?: FetchLike;
  getAccessToken: () => Promise<string>;
}>): PriceInventoryDispatchAdapter & RestockVerification {
  const fetchImpl = dependencies.fetchImpl ?? fetch;

  async function authorizedHeaders(): Promise<Record<string, string>> {
    let token = '';
    try {
      token = await dependencies.getAccessToken();
    } catch {
      deny('ALIGN_DISPATCH_AUTHORITY_UNAVAILABLE');
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > 4_096) {
      deny('ALIGN_DISPATCH_AUTHORITY_UNAVAILABLE');
    }
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      // eBay's Inventory API hard-rejects requests without BOTH language
      // headers (error 25709). Its absence here is why every sell-out
      // withdrawOffer was rejected for 38 hours on 11301-U684 (L75) —
      // the same quirk that broke the revise adapter's reads (L-revise)
      // and every header-less diagnostic getOffers.
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'Content-Language': 'en-US',
    };
  }

  async function boundedWriteTo(
    url: string, body: string, method: 'POST' | 'PUT' = 'POST', onBeforeWrite?: () => void,
  ): Promise<{ status: number; text: string }> {
    const headers = await authorizedHeaders();
    onBeforeWrite?.();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: controller.signal,
      });
      const declaredLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        deny('ALIGN_DISPATCH_WRITE_FAILED');
      }
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        deny('ALIGN_DISPATCH_WRITE_FAILED');
      }
      return { status: response.status, text };
    } catch (error) {
      if (error instanceof AlignDispatchError) throw error;
      return deny('ALIGN_DISPATCH_WRITE_FAILED');
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Exactly one bounded POST per dispatch. Accept only HTTP 200 with the
   * single entry's `statusCode` 200; every other shape is the fixed
   * redacted rejection.
   */
  async function dispatch(
    field: 'price' | 'quantity',
    input: AlignPriceInput | AlignQuantityInput,
  ): Promise<void> {
    const body = buildBulkUpdateBody(field, input);
    const response = await boundedWriteTo(EBAY_BULK_UPDATE_URL, body);
    if (response.status !== 200) deny('ALIGN_DISPATCH_REJECTED');
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text) as unknown;
    } catch {
      return deny('ALIGN_DISPATCH_REJECTED');
    }
    const responses = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).responses
      : null;
    if (!Array.isArray(responses) || responses.length !== 1) {
      deny('ALIGN_DISPATCH_REJECTED');
    }
    const only = (responses as unknown[])[0];
    const statusCode = only !== null && typeof only === 'object' && !Array.isArray(only)
      ? (only as Record<string, unknown>).statusCode
      : null;
    if (statusCode !== 200) deny('ALIGN_DISPATCH_REJECTED');
  }

  async function withdrawOffer(input: Readonly<{ sku: string; offerId: string }>): Promise<void> {
    if (!SAFE_SKU.test(input.sku) || !EXACT_OFFER_ID.test(input.offerId)) {
      deny('ALIGN_DISPATCH_TARGET_INVALID');
    }
    const response = await boundedWriteTo(
      'https://api.ebay.com/sell/inventory/v1/offer/'
      + encodeURIComponent(input.offerId) + '/withdraw',
      '{}',
    );
    // Withdraw returns 200 with the ended listingId. A rejection here is
    // the SELL-OUT guard failing — the single most safety-critical write in
    // the system — so the sanitized provider text goes to the operator log
    // instead of vanishing into a bare code (L75: 34 silent rejections).
    if (response.status !== 200) {
      const sanitized = response.text
        .replace(/[A-Za-z0-9+/=_-]{20,}/g, '…')
        .slice(0, 300);
      console.warn(`EBAY_ENDLIST_REJECTED status=${response.status} offer=${input.offerId} ${sanitized}`);
      deny('ALIGN_DISPATCH_REJECTED');
    }
  }

  async function boundedGetFrom(url: string): Promise<{ status: number; text: string }> {
    const headers = await authorizedHeaders();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, {
        method: 'GET', headers, cache: 'no-store', redirect: 'error', signal: controller.signal,
      });
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
        controller.abort();
        deny('ALIGN_DISPATCH_READ_FAILED');
      }
      // Also bound responses with no declared length, including decompressed
      // payloads. Abort as soon as the body exceeds the read budget.
      const reader = response.body?.getReader();
      if (!reader) return { status: response.status, text: '' };
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            controller.abort();
            return deny('ALIGN_DISPATCH_READ_FAILED');
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      return { status: response.status, text: Buffer.concat(chunks, bytes).toString('utf8') };
    } catch (error) {
      if (error instanceof AlignDispatchError) throw error;
      return deny('ALIGN_DISPATCH_READ_FAILED');
    } finally {
      clearTimeout(timeout);
    }
  }

  async function readRestockRecord(path: string): Promise<Record<string, unknown>> {
    const response = await boundedGetFrom('https://api.ebay.com/sell/inventory/v1/' + path);
    if (response.status === 401 || response.status === 403) throw new RestockReadError('RESTOCK_EBAY_AUTH');
    if (response.status === 429 || response.status >= 500) throw new RestockReadError('RESTOCK_EBAY_BUSY');
    if (response.status !== 200) throw new RestockReadError('RESTOCK_READ_FAILED');
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    const record = readObject(parsed);
    if (record.errors !== undefined && (!Array.isArray(record.errors) || record.errors.length)) {
      throw new RestockReadError('RESTOCK_READ_FAILED');
    }
    if (record.warnings !== undefined && (!Array.isArray(record.warnings) || record.warnings.length)) {
      throw new RestockReadError('RESTOCK_EBAY_WARNING');
    }
    return record;
  }

  async function soleOffer(sku: string, usOnly = false): Promise<Record<string, unknown>> {
    const path = 'offer?sku=' + encodeURIComponent(sku)
      + (usOnly ? '&marketplace_id=EBAY_US' : '') + '&limit=25&offset=0';
    const page = await readRestockRecord(path);
    // limit is the page capacity, not the actual number of matches. The
    // total, size, rows and absence of continuation establish uniqueness.
    if (page.total !== 1 || !Array.isArray(page.offers) || page.offers.length !== 1
      || (page.size !== undefined && page.size !== 1)
      || (page.limit !== undefined && (!Number.isSafeInteger(page.limit) || Number(page.limit) < 1))
      || (page.offset !== undefined && page.offset !== 0)
      || page.next != null || page.prev != null || page.previous != null) {
      throw new RestockReadError('RESTOCK_OFFER_COUNT');
    }
    return readObject(page.offers[0]);
  }

  async function verifyRestockState(
    input: RestockOfferInput | ActiveRestockInput,
    status: RestockOfferInput['status'],
    listingStatus: RestockOfferInput['listingStatus'] | 'ACTIVE',
  ) {
    const expectedCents = usdCents(input.price) ?? deny('ALIGN_DISPATCH_TARGET_INVALID');
    const checkQuantity = listingStatus === 'ACTIVE' || Object.hasOwn(input, 'quantity');
    const quantity = input.quantity;
    if (typeof input.sku !== 'string' || !SAFE_SKU.test(input.sku)
      || typeof input.offerId !== 'string' || !EXACT_OFFER_ID.test(input.offerId)
      || typeof input.listingId !== 'string' || !EXACT_OFFER_ID.test(input.listingId)
      || (checkQuantity && (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0))) {
      return deny('ALIGN_DISPATCH_TARGET_INVALID');
    }
    // Some unpublished offers omit listing history in getOffers or lack
    // terms present in getOffer. Supplement only missing fields. Every
    // observation must identify this very same offer and agree with every
    // supplied term. Never use an offer-ID read to bypass a duplicate SKU.
    // eBay documents that getOffer/getOffers omit listing on UNPUBLISHED
    // offers. Only the same exact offer verified by a fresh CLI catalog can
    // supply that history. A listing returned here must still agree.
    const verifiedHistory = status === 'UNPUBLISHED'
      && 'catalogHistoryVerified' in input && input.catalogHistoryVerified === true;
    const priorCents = 'approvedEbayPriceCents' in input ? input.approvedEbayPriceCents : undefined;
    if (priorCents !== undefined) {
      if (!verifiedHistory || (listingStatus !== 'ENDED' && listingStatus !== 'OUT_OF_STOCK')
        || !Number.isSafeInteger(priorCents) || priorCents <= 0 || priorCents >= 1_000_000_000_000) {
        return deny('ALIGN_DISPATCH_TARGET_INVALID');
      }
      if (priorCents === expectedCents) throw new RestockReadError('RESTOCK_PRICE_APPROVAL_CHANGED');
    }
    let historyVerified = verifiedHistory;
    let formatVerified = false;
    let priceVerified = false;
    let quantityVerified = false;
    function observe(offer: Record<string, unknown>): void {
      if (offer.sku !== input.sku || offer.offerId !== input.offerId || offer.marketplaceId !== 'EBAY_US') {
        throw new RestockReadError('RESTOCK_OFFER_IDENTITY');
      }
      if (offer.status !== status) throw new RestockReadError('RESTOCK_OFFER_STATUS');
      if (offer.format !== undefined) {
        if (offer.format !== 'FIXED_PRICE') throw new RestockReadError('RESTOCK_OFFER_FORMAT');
        formatVerified = true;
      }
      if (offer.listing != null) {
        const listing = readObject(offer.listing);
        if (listing.listingId !== input.listingId) throw new RestockReadError('RESTOCK_OFFER_HISTORY');
        if (listing.listingStatus !== listingStatus) throw new RestockReadError('RESTOCK_OFFER_STATUS');
        if (listing.listingOnHold !== undefined && listing.listingOnHold !== false) {
          throw new RestockReadError('RESTOCK_OFFER_HOLD');
        }
        const sold = listing.soldQuantity;
        if (sold !== undefined && !(typeof sold === 'number' && Number.isSafeInteger(sold) && sold >= 0)
          && !(typeof sold === 'string' && /^[0-9]{1,10}$/u.test(sold))) {
          throw new RestockReadError('RESTOCK_OFFER_STOCK');
        }
        historyVerified = true;
      } else if (status !== 'UNPUBLISHED') {
        throw new RestockReadError('RESTOCK_OFFER_HISTORY');
      }
      const price = offer.pricingSummary == null ? null : readObject(offer.pricingSummary).price;
      if (price != null) {
        const cents = usdCents(price, PROVIDER_USD);
        if (cents === null) throw new RestockReadError('RESTOCK_PRICE_MISSING');
        if (priorCents !== undefined) {
          if (cents !== priorCents) throw new RestockReadError('RESTOCK_PRICE_APPROVAL_CHANGED');
        } else if (cents !== expectedCents) {
          throw new RestockReadError('RESTOCK_PRICE_CHANGED', cents);
        }
        priceVerified = true;
      }
      if (priorCents !== undefined) checkPriceTerms(offer, expectedCents);
      // availableQuantity is already net of prior sales in the Inventory API.
      if (offer.availableQuantity !== undefined) {
        if (typeof offer.availableQuantity !== 'number' || !Number.isSafeInteger(offer.availableQuantity)
          || offer.availableQuantity < 0 || (checkQuantity ? offer.availableQuantity !== quantity
            : status === 'PUBLISHED' && offer.availableQuantity !== 0)) {
          throw new RestockReadError('RESTOCK_OFFER_STOCK');
        }
        quantityVerified = true;
      }
    }

    observe(await soleOffer(input.sku));
    if (!historyVerified) {
      // Repeat the US catalog lookup that identified the historical listing.
      observe(await soleOffer(input.sku, true));
    }
    if (verifiedHistory && (!checkQuantity || priorCents !== undefined)) {
      // Validate the exact updateOffer input before reserving a job, then
      // re-read it in the dispatch step. Never build a PUT from a summary.
      const readTerms = async () => {
        const detail = await readRestockRecord('offer/' + encodeURIComponent(input.offerId));
        observe(detail);
        if (checkQuantity && detail.availableQuantity !== quantity) {
          throw new RestockReadError('RESTOCK_OFFER_STOCK');
        }
        return unpublishedTerms(detail);
      };
      const terms = await readTerms();
      const item = await readRestockRecord('inventory_item/' + encodeURIComponent(input.sku));
      const shipTo = readObject(readObject(item.availability).shipToLocationAvailability);
      const stock = shipTo.quantity;
      const locations = shipTo.availabilityDistributions;
      if (item.sku !== input.sku || typeof stock !== 'number' || !Number.isSafeInteger(stock) || stock < 0
        || (checkQuantity && stock !== quantity)
        || (locations !== undefined && (!Array.isArray(locations) || locations.length > 0))) {
        throw new RestockReadError('RESTOCK_OFFER_STOCK');
      }
      return { stock, terms, readTerms };
    }
    if (!historyVerified || !formatVerified || !priceVerified || (checkQuantity && !quantityVerified)) {
      observe(await readRestockRecord('offer/' + encodeURIComponent(input.offerId)));
    }
    if (!historyVerified) throw new RestockReadError('RESTOCK_OFFER_HISTORY');
    if (!formatVerified) throw new RestockReadError('RESTOCK_OFFER_FORMAT');
    if (!priceVerified) throw new RestockReadError('RESTOCK_PRICE_MISSING');
    if (!checkQuantity) return;
    if (!quantityVerified) throw new RestockReadError('RESTOCK_OFFER_STOCK');
    const item = await readRestockRecord('inventory_item/' + encodeURIComponent(input.sku));
    const shipTo = readObject(readObject(item.availability).shipToLocationAvailability);
    if (item.sku !== input.sku || shipTo.quantity !== quantity) {
      throw new RestockReadError('RESTOCK_OFFER_STOCK');
    }
  }

  async function verifyRestockOffer(input: RestockOfferInput): Promise<void> {
    if ((input.status !== 'PUBLISHED' && input.status !== 'UNPUBLISHED')
      || (input.listingStatus !== 'OUT_OF_STOCK'
        && !(input.status === 'UNPUBLISHED' && input.listingStatus === 'ENDED'))) {
      return deny('ALIGN_DISPATCH_TARGET_INVALID');
    }
    await verifyRestockState(input, input.status, input.listingStatus);
  }

  async function restoreUnpublishedStock(
    input: RestockOfferInput & { quantity: number }, onBeforeWrite?: () => void,
  ): Promise<void> {
    const { quantity, ...before } = input;
    if (before.status !== 'UNPUBLISHED' || before.catalogHistoryVerified !== true
      || before.approvedEbayPriceCents !== undefined
      || (before.listingStatus !== 'ENDED' && before.listingStatus !== 'OUT_OF_STOCK')
      || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2_147_483_647) {
      return deny('ALIGN_DISPATCH_TARGET_INVALID');
    }
    const current = await verifyRestockState(before, before.status, before.listingStatus);
    if (!current) return deny('ALIGN_DISPATCH_READ_FAILED');
    let terms = current.terms;
    if (current.stock !== quantity) {
      // Inventory API PriceQuantity.offers only supports published offers.
      // Update just the SKU's total using the separate inventory-item form.
      const request = { sku: before.sku, shipToLocationAvailability: { quantity } };
      const response = await boundedWriteTo(
        EBAY_BULK_UPDATE_URL, JSON.stringify({ requests: [request] }), 'POST', onBeforeWrite,
      );
      if (response.status !== 200) return deny('ALIGN_DISPATCH_REJECTED');
      const { responses } = parseWriteResult(response.text);
      if (!Array.isArray(responses) || responses.length !== 1) return deny('ALIGN_DISPATCH_REJECTED');
      const result = checkedWriteResult(responses[0]);
      if (result.statusCode !== 200 || result.sku !== before.sku || result.offerId !== undefined) {
        return deny('ALIGN_DISPATCH_REJECTED');
      }
      // Changing the SKU total can change availability on its own. Check
      // the offer again before replacing anything, including its price.
      if (terms.availableQuantity !== quantity) terms = await current.readTerms();
    }
    if (terms.availableQuantity === quantity) return;
    await replaceUnpublishedOffer(before.offerId, { ...terms, availableQuantity: quantity }, onBeforeWrite);
  }

  async function updateUnpublishedPrice(
    input: RestockOfferInput & { approvedEbayPriceCents: number; quantity: number }, onBeforeWrite: () => void,
  ): Promise<void> {
    const target = { ...input, price: { ...input.price } };
    if (target.approvedEbayPriceCents === undefined || typeof onBeforeWrite !== 'function'
      || !Object.hasOwn(target, 'quantity') || target.quantity > 2_147_483_647) {
      return deny('ALIGN_DISPATCH_TARGET_INVALID');
    }
    // Read the same unique, still unpublished offer again after stock was
    // restored. The exact detail and the inventory item must both confirm it.
    const current = await verifyRestockState(target, target.status, target.listingStatus);
    if (!current) return deny('ALIGN_DISPATCH_READ_FAILED');
    await replaceUnpublishedOffer(target.offerId, {
      ...current.terms,
      pricingSummary: { price: { value: target.price.value, currency: 'USD' } },
    }, onBeforeWrite);
  }

  async function replaceUnpublishedOffer(
    offerId: string, payload: Record<string, unknown>, onBeforeWrite?: () => void,
  ): Promise<void> {
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) return deny('ALIGN_DISPATCH_PAYLOAD_TOO_LARGE');
    const response = await boundedWriteTo(
      'https://api.ebay.com/sell/inventory/v1/offer/' + encodeURIComponent(offerId), body, 'PUT', onBeforeWrite,
    );
    if (response.status !== 200 && response.status !== 204) return deny('ALIGN_DISPATCH_REJECTED');
    if (response.text) parseWriteResult(response.text);
    // The caller checks both quantities, ownership and the original offer
    // again before attempting publication. No write is ever retried here.
  }

  async function verifyActiveRestock(input: ActiveRestockInput): Promise<void> {
    await verifyRestockState(input, 'PUBLISHED', 'ACTIVE');
  }

  async function getOfferBySku(sku: string): Promise<{ offerId: string; status: string } | null> {
    if (!SAFE_SKU.test(sku)) deny('ALIGN_DISPATCH_TARGET_INVALID');
    const response = await boundedGetFrom(
      'https://api.ebay.com/sell/inventory/v1/offer?sku=' + encodeURIComponent(sku),
    );
    // Only proven absence may let the marker-only Trading path proceed.
    if (isExactEmptyOffersResponse(response)) return null;
    if (response.status !== 200) deny('ALIGN_DISPATCH_READ_FAILED');
    let page: Record<string, unknown>;
    try {
      page = readObject(JSON.parse(response.text));
    } catch {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    const offers = page.offers;
    if (!Array.isArray(offers) || offers.length > 1) return deny('ALIGN_DISPATCH_READ_FAILED');
    if (offers.length === 0) {
      if (page.total !== 0 || (page.size !== undefined && page.size !== 0)
        || (page.offset !== undefined && page.offset !== 0)
        || page.next != null || page.prev != null || page.previous != null
        || [page.warnings, page.errors].some(entries => entries !== undefined
          && (!Array.isArray(entries) || entries.length > 0))) return deny('ALIGN_DISPATCH_READ_FAILED');
      return null;
    }
    const offer = offers[0] as { offerId?: unknown; status?: unknown };
    if (typeof offer.offerId !== 'string' || !EXACT_OFFER_ID.test(offer.offerId)
      || typeof offer.status !== 'string') {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    return { offerId: offer.offerId, status: offer.status };
  }

  async function publishOffer(offerId: string): Promise<string> {
    if (!EXACT_OFFER_ID.test(offerId)) deny('ALIGN_DISPATCH_TARGET_INVALID');
    const response = await boundedWriteTo(
      'https://api.ebay.com/sell/inventory/v1/offer/'
      + encodeURIComponent(offerId) + '/publish',
      '{}',
    );
    if (response.status !== 200) {
      // eBay error text and parameters may contain merchant data.
      let codes: number[] = [];
      try {
        const errors = readObject(JSON.parse(response.text)).errors;
        if (Array.isArray(errors)) {
          codes = errors.map(error => error?.errorId)
            .filter(id => Number.isSafeInteger(id) && id > 0 && id <= 999_999_999).slice(0, 5);
        }
      } catch { /* Retain only the HTTP status for malformed responses. */ }
      console.warn('EBAY_RELIST_PUBLISH_REJECTED status=' + response.status
        + (codes.length ? ' codes=' + codes.join(',') : ''));
      deny('ALIGN_DISPATCH_REJECTED');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text) as unknown;
    } catch {
      return deny('ALIGN_DISPATCH_REJECTED');
    }
    const listingId = parsed !== null && typeof parsed === 'object'
      ? (parsed as { listingId?: unknown }).listingId : null;
    if (typeof listingId !== 'string' || !/^[0-9]{1,19}$/.test(listingId)) {
      return deny('ALIGN_DISPATCH_REJECTED');
    }
    return listingId;
  }

  return Object.freeze({
    updateOfferPrice: (input: AlignPriceInput) => dispatch('price', input),
    updateOfferQuantity: (input: AlignQuantityInput) => dispatch('quantity', input),
    withdrawOffer,
    getOfferBySku,
    verifyRestockOffer,
    restoreUnpublishedStock,
    updateUnpublishedPrice,
    verifyActiveRestock,
    publishOffer,
  });
}
