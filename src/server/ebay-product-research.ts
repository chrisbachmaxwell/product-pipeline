import { checkedGtin } from './photo-specifics.js';

export type CatalogRequest = { categoryId: string; gtin?: string; mpn?: string };
export type CatalogProduct = {
  epid: string; categoryId: string; title: string; brand: string;
  mpns: string[]; gtins: string[]; aspects: Record<string, string[]>;
};
export type ResearchReader = (request: CatalogRequest) => Promise<CatalogProduct | null>;

// https://developer.ebay.com/develop/api/spec/catalog_api.json
// Search on one exact identifier. Never use keyword results, refinements,
// provider-supplied links, listing text, images, or a different marketplace.
const BASE = 'https://api.ebay.com/commerce/catalog/v1_beta';
const MAX_BYTES = 256 * 1024;
const CATEGORY = /^[1-9]\d{0,9}$/;
const fold = (s: string) => s.toLowerCase();
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const barcode = (v: string) => /^\d{12,13}$/.test(v) ? checkedGtin(v) : null;
const part = (v: string) => /^[a-z0-9][a-z0-9 ./_+-]{0,64}$/i.test(v) && v === v.trim()
  && !/^(?:0+|n\/?a|none|unknown|generic|does not apply|not applicable)$/i.test(v);

function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Catalog product unavailable');
}

function text(value: unknown, max = 65): string {
  valid(typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim()
    && !/[<>\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|&(?:#\w+|[a-z]+);|(?:https?|javascript|data):|www\./iu.test(value));
  return value;
}

function list(raw: unknown, max = 65): string[] {
  if (raw === undefined) return [];
  valid(Array.isArray(raw) && raw.length <= 30);
  return raw.map(value => text(value, max));
}

function identifiers(data: Record<string, unknown>) {
  const mpns = list(data.mpn);
  const gtins = [...new Set([...list(data.gtin), ...list(data.upc), ...list(data.ean)])];
  valid(mpns.every(part) && gtins.every(barcode));
  return { mpns, gtins };
}

function aspects(raw: unknown, brand: string, ids: ReturnType<typeof identifiers>): CatalogProduct['aspects'] {
  valid(Array.isArray(raw) && raw.length > 0 && raw.length <= 100);
  const result: CatalogProduct['aspects'] = {};
  const seen = new Set(['constructor', '__proto__', 'prototype']);
  for (const aspect of raw) {
    valid(record(aspect));
    const name = text(aspect.localizedName);
    const key = fold(name.normalize('NFKC')).replace(/\s+/g, ' ');
    const values = list(aspect.localizedValues, 256);
    valid(!seen.has(key) && values.length && new Set(values.map(fold)).size === values.length);
    // A catalog product can repeat its identity in its aspect list. Do
    // not pass conflicting versions on to the draft matcher.
    if (key === 'brand') valid(values.length === 1 && fold(values[0]) === fold(brand));
    if (key === 'mpn') valid(values.every(v => ids.mpns.some(m => fold(m) === fold(v))));
    if (['gtin', 'upc', 'ean'].includes(key)) valid(values.every(v => ids.gtins.some(g => barcode(g) === barcode(v))));
    seen.add(key);
    result[name] = values;
  }
  return result;
}

async function readJson(fetchImpl: typeof fetch, url: string, token: string, signal: AbortSignal) {
  const response = await fetchImpl(url, {
    method: 'GET', redirect: 'error', signal, headers: {
      Authorization: 'Bearer ' + token, Accept: 'application/json', 'Accept-Language': 'en-US',
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
    },
  });
  valid(response.body);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const length = response.headers.get('content-length');
    valid(response.status === 200 && !response.redirected
      && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
      && (length === null || (/^\d+$/.test(length) && Number(length) <= MAX_BYTES)));
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      valid(size <= MAX_BYTES);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  valid(record(body) && !body.errors && !body.warnings);
  return body;
}

async function lookup(fetchImpl: typeof fetch, token: string, categoryId: string, field: 'mpn' | 'gtin',
  value: string): Promise<CatalogProduct> {
  valid(typeof token === 'string' && token.length > 0 && token.length <= 4096 && !/\s/u.test(token));
  const signal = AbortSignal.timeout(6_000);
  const query = '?category_ids=' + categoryId + '&' + field + '=' + encodeURIComponent(value) + '&limit=2';
  const search = await readJson(fetchImpl, BASE + '/product_summary/search' + query, token, signal);
  // total and next are reserved in v1_beta. Ask for two to expose ambiguity
  // even when they are absent. Reject any indication of another page.
  valid(search.limit === 2 && (search.offset ?? 0) === 0 && (search.total ?? 1) === 1
    && search.next === undefined && search.prev === undefined
    && Array.isArray(search.productSummaries) && search.productSummaries.length === 1);
  const summary: unknown = search.productSummaries[0];
  valid(record(summary) && typeof summary.epid === 'string' && /^[1-9]\d{0,19}$/.test(summary.epid));
  const epid = summary.epid;
  const preview = identifiers(summary);
  const matches = ({ gtins, mpns }: typeof preview) => field === 'gtin'
    ? gtins.some(g => barcode(g) === barcode(value)) : mpns.some(m => fold(m) === fold(value));
  if (field === 'gtin' ? preview.gtins.length : preview.mpns.length) valid(matches(preview));
  const detail = await readJson(fetchImpl, BASE + '/product/' + epid, token, signal);
  valid(detail.epid === epid && typeof detail.primaryCategoryId === 'string');
  if (summary.primaryCategoryId !== undefined) valid(summary.primaryCategoryId === detail.primaryCategoryId);
  for (const product of [summary, detail]) {
    if (product.categoryId !== undefined) valid(product.categoryId === categoryId);
    if (product.primaryCategoryId !== undefined || product.otherApplicableCategoryIds !== undefined) {
      const categories = [text(product.primaryCategoryId), ...list(product.otherApplicableCategoryIds)];
      valid(categories.every(id => CATEGORY.test(id)) && categories.includes(categoryId));
    }
  }
  const brand = text(detail.brand);
  const title = text(detail.title, 256);
  if (summary.brand !== undefined) valid(fold(text(summary.brand)) === fold(brand));
  if (summary.title !== undefined) valid(fold(text(summary.title, 256)) === fold(title));
  const ids = identifiers(detail);
  valid(matches(ids) && preview.mpns.every(m => ids.mpns.some(v => fold(v) === fold(m)))
    && preview.gtins.every(g => ids.gtins.some(v => barcode(v) === barcode(g))));
  if (summary.aspects !== undefined) aspects(summary.aspects, brand, ids);
  return { epid, categoryId, title, brand, ...ids, aspects: aspects(detail.aspects, brand, ids) };
}

export function createCatalogProductReader(dependencies: {
  fetchImpl?: typeof fetch; getAccessToken?: () => Promise<string>; now?: () => number;
} = {}): ResearchReader {
  const { now = Date.now, fetchImpl = fetch } = dependencies;
  // Both Catalog methods accept the existing sell.inventory user grant.
  const token = dependencies.getAccessToken ?? (async () =>
    (await import('./live-listing-catalog-source.js')).getRuntimeEbayReadToken());
  const cache = new Map<string, { expires: number; product: CatalogProduct | null }>();
  const flights = new Map<string, Promise<CatalogProduct | null>>();
  return async ({ categoryId, mpn, gtin }) => {
    if (typeof categoryId !== 'string' || !CATEGORY.test(categoryId)
      || (mpn === undefined) === (gtin === undefined)) return null;
    const field = mpn === undefined ? 'gtin' : 'mpn';
    const value = mpn ?? gtin;
    if (typeof value !== 'string' || !(field === 'gtin' ? barcode(value) : part(value))) return null;
    const key = [categoryId, field, value].join(':');
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return structuredClone(hit.product);
    const pending = flights.get(key);
    if (pending) return structuredClone(await pending);
    if (flights.size >= 4) return null;
    const flight = (async () => lookup(fetchImpl, await token(), categoryId, field, value))().catch(() => null);
    flights.set(key, flight);
    try {
      const product = await flight;
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(key, { product, expires: now() + (product ? 6 * 60 * 60_000 : 2 * 60_000) });
      return structuredClone(product);
    } finally {
      flights.delete(key);
    }
  };
}

export const readCatalogProduct: ResearchReader = createCatalogProductReader();
