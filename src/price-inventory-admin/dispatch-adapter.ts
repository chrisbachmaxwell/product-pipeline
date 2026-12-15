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
 * and fresh GETs of the SKU's offers and inventory item. This module is
 * intentionally not imported by the server, webhooks, schedulers, or any
 * legacy sync path. Provider writes are reachable only
 * from the dispatch ceremony in `program.ts`, which requires a reserved
 * migration-store job under a live one-action approval before calling it.
 */
import { createProductionDispatchTokenProvider } from '../listing-revise-admin/dispatch-adapter.js';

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
  /** Supply only after the quantity update to verify it before publishing. */
  quantity?: number;
}>;
export type ActiveRestockInput = RestockTarget & Readonly<{ quantity: number }>;
type RestockVerification = Readonly<{
  verifyRestockOffer: (input: RestockOfferInput) => Promise<void>;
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

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return deny('ALIGN_DISPATCH_READ_FAILED');
  }
  return value as Record<string, unknown>;
}

function usdCents(value: unknown): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const price = value as Record<string, unknown>;
  if (price.currency !== 'USD' || typeof price.value !== 'string' || !PRICE_AMOUNT.test(price.value)) {
    return null;
  }
  const [dollars, cents = ''] = price.value.split('.');
  const amount = Number(dollars) * 100 + Number(cents.padEnd(2, '0'));
  return amount > 0 ? amount : null;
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

  async function boundedPostTo(url: string, body: string): Promise<{ status: number; text: string }> {
    const headers = await authorizedHeaders();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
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
    const response = await boundedPostTo(EBAY_BULK_UPDATE_URL, body);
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
    const response = await boundedPostTo(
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
    if (response.status !== 200) return deny('ALIGN_DISPATCH_READ_FAILED');
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    const record = readObject(parsed);
    for (const issues of [record.errors, record.warnings]) {
      if (issues !== undefined && (!Array.isArray(issues) || issues.length > 0)) {
        return deny('ALIGN_DISPATCH_READ_FAILED');
      }
    }
    return record;
  }

  async function verifyRestockState(
    input: RestockOfferInput | ActiveRestockInput,
    status: RestockOfferInput['status'],
    listingStatus: RestockOfferInput['listingStatus'] | 'ACTIVE',
  ): Promise<void> {
    const expectedCents = usdCents(input.price);
    const checkQuantity = listingStatus === 'ACTIVE' || Object.hasOwn(input, 'quantity');
    const quantity = input.quantity;
    if (typeof input.sku !== 'string' || !SAFE_SKU.test(input.sku)
      || typeof input.offerId !== 'string' || !EXACT_OFFER_ID.test(input.offerId)
      || typeof input.listingId !== 'string' || !EXACT_OFFER_ID.test(input.listingId)
      || (checkQuantity && (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0))
      || expectedCents === null) return deny('ALIGN_DISPATCH_TARGET_INVALID');
    // Do not filter by marketplace or format. A second offer on the SKU
    // could share the inventory item that this operation would adjust.
    const page = await readRestockRecord('offer?sku=' + encodeURIComponent(input.sku) + '&limit=25&offset=0');
    if (page.total !== 1 || !Array.isArray(page.offers) || page.offers.length !== 1
      || (page.size !== undefined && page.size !== 1)
      || (page.limit !== undefined && page.limit !== 25)
      || (page.offset !== undefined && page.offset !== 0)
      || page.next != null || page.prev != null || page.previous != null) {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    const offer = readObject(page.offers[0]);
    const listing = readObject(offer.listing);
    if (offer.sku !== input.sku || offer.offerId !== input.offerId
      || offer.marketplaceId !== 'EBAY_US' || offer.format !== 'FIXED_PRICE'
      || offer.status !== status || listing.listingId !== input.listingId
      || listing.listingStatus !== listingStatus
      || (listing.listingOnHold !== undefined && listing.listingOnHold !== false)
      || (listing.soldQuantity !== undefined && (typeof listing.soldQuantity !== 'number'
        || !Number.isSafeInteger(listing.soldQuantity) || listing.soldQuantity < 0))
      || usdCents(readObject(offer.pricingSummary).price) !== expectedCents) {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    if (!checkQuantity) {
      // A published OUT_OF_STOCK offer with available units may already
      // be returning to sale. Never act on that contradictory observation.
      if (status === 'PUBLISHED' && offer.availableQuantity !== undefined && offer.availableQuantity !== 0) {
        return deny('ALIGN_DISPATCH_READ_FAILED');
      }
      return;
    }
    // Inventory reports availableQuantity directly. Only Trading's total
    // Quantity needs units sold subtracted. Verify both levels after the
    // quantity change and again after the listing becomes active.
    if (offer.availableQuantity !== quantity) return deny('ALIGN_DISPATCH_READ_FAILED');
    const item = await readRestockRecord('inventory_item/' + encodeURIComponent(input.sku));
    const shipTo = readObject(readObject(item.availability).shipToLocationAvailability);
    if (item.sku !== input.sku || shipTo.quantity !== quantity) {
      return deny('ALIGN_DISPATCH_READ_FAILED');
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

  async function verifyActiveRestock(input: ActiveRestockInput): Promise<void> {
    await verifyRestockState(input, 'PUBLISHED', 'ACTIVE');
  }

  async function getOfferBySku(sku: string): Promise<{ offerId: string; status: string } | null> {
    if (!SAFE_SKU.test(sku)) deny('ALIGN_DISPATCH_TARGET_INVALID');
    const response = await boundedGetFrom(
      'https://api.ebay.com/sell/inventory/v1/offer?sku=' + encodeURIComponent(sku),
    );
    if (response.status === 404) return null;
    if (response.status !== 200) deny('ALIGN_DISPATCH_READ_FAILED');
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text) as unknown;
    } catch {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    const offers = parsed !== null && typeof parsed === 'object'
      ? (parsed as { offers?: unknown }).offers : null;
    if (offers === undefined || offers === null) return null;
    if (!Array.isArray(offers)) return deny('ALIGN_DISPATCH_READ_FAILED');
    if (offers.length > 1) deny('ALIGN_DISPATCH_READ_FAILED');
    if (offers.length === 0) return null;
    const offer = offers[0] as { offerId?: unknown; status?: unknown };
    if (typeof offer.offerId !== 'string' || !EXACT_OFFER_ID.test(offer.offerId)
      || typeof offer.status !== 'string') {
      return deny('ALIGN_DISPATCH_READ_FAILED');
    }
    return { offerId: offer.offerId, status: offer.status };
  }

  async function publishOffer(offerId: string): Promise<string> {
    if (!EXACT_OFFER_ID.test(offerId)) deny('ALIGN_DISPATCH_TARGET_INVALID');
    const response = await boundedPostTo(
      'https://api.ebay.com/sell/inventory/v1/offer/'
      + encodeURIComponent(offerId) + '/publish',
      '{}',
    );
    if (response.status !== 200) {
      const sanitized = response.text
        .replace(/[A-Za-z0-9+/=_-]{20,}/g, '…')
        .slice(0, 300);
      console.warn('EBAY_RELIST_PUBLISH_REJECTED status=' + response.status
        + ' offer=' + offerId + ' ' + sanitized);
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
    verifyActiveRestock,
    publishOffer,
  });
}
