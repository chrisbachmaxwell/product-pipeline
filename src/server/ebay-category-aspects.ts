/**
 * US category metadata from eBay's read-only Taxonomy API. The editor
 * gets bounded suggestions. Publication checks the complete category
 * rules, including values beyond that sample and their dependencies.
 */
import { loadEbayCredentials } from '../config/credentials.js';
import type { EbayAspectRule, EbayCategorySchema } from './filter-category-aspects.js';

export type { EbayCategorySchema } from './filter-category-aspects.js';
export type EbayCategoryAspect = Pick<EbayAspectRule, 'name' | 'required' | 'mode' | 'values'>;
export type EbayCategoryAspectsDto = Readonly<{
  available: boolean;
  categoryId: string;
  aspects: readonly EbayCategoryAspect[];
}>;

const CATEGORY_ID = /^[1-9][0-9]{0,9}$/u;
const SUCCESS_CACHE_MS = 24 * 60 * 60 * 1000;
const FAILURE_CACHE_MS = 5 * 60 * 1000;
const MAX_CACHED_CATEGORIES = 40;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ASPECTS = 40;
const MAX_VALUES_PER_ASPECT = 30;

function unavailable(categoryId: string): EbayCategorySchema {
  return Object.freeze({ available: false, categoryId, aspects: Object.freeze([]) });
}

type FetchLike = typeof fetch;

async function applicationToken(fetchImpl: FetchLike): Promise<string | null> {
  const credentials = await loadEbayCredentials();
  const basic = Buffer.from(`${credentials.appId}:${credentials.certId}`).toString('base64');
  const response = await fetchImpl('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basic}`,
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'https://api.ebay.com/oauth/api_scope',
    }),
  });
  if (!response.ok) return null;
  const token = (await response.json() as { access_token?: string }).access_token;
  return typeof token === 'string' && token.length > 0 ? token : null;
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 512
  && !/[\u0000-\u001f\u007f]/u.test(v);
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// https://developer.ebay.com/api-docs/commerce/taxonomy/resources/category_tree/methods/getItemAspectsForCategory
// Unknown modes/cardinality and broken dependencies must never degrade to
// unconstrained free text. The category identity comes from our exact URL.
export function parseEbayCategorySchema(categoryId: string, body: unknown): EbayCategorySchema {
  const invalid = () => unavailable(categoryId);
  if (!CATEGORY_ID.test(categoryId) || !record(body) || !Array.isArray(body.aspects)
    || !body.aspects.length || body.aspects.length > 250
    || (body.categoryId !== undefined && body.categoryId !== categoryId)
    || (body.categoryTreeId !== undefined && body.categoryTreeId !== '0')
    || (body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length))) return invalid();
  const names = new Set<string>();
  const aspects: EbayAspectRule[] = [];
  for (const raw of body.aspects) {
    if (!record(raw) || !record(raw.aspectConstraint) || !text(raw.localizedAspectName)) return invalid();
    const name = raw.localizedAspectName.trim();
    const folded = name.toLocaleLowerCase('en-US');
    if (names.has(folded) || ['prototype', 'constructor', '__proto__'].includes(folded)) return invalid();
    names.add(folded);
    const {
      aspectRequired: required, aspectMode: mode, aspectUsage: usage,
      aspectDataType: dataType, aspectFormat: format, aspectMaxLength: maxLength,
      itemToAspectCardinality: cardinality, aspectAdvancedDataType: advanced,
    } = raw.aspectConstraint;
    if (typeof required !== 'boolean' || (mode !== 'FREE_TEXT' && mode !== 'SELECTION_ONLY')
      || (cardinality !== 'SINGLE' && cardinality !== 'MULTI')
      || (usage !== 'RECOMMENDED' && usage !== 'OPTIONAL')
      || (dataType !== 'DATE' && dataType !== 'NUMBER' && dataType !== 'STRING' && dataType !== 'STRING_ARRAY')
      || (maxLength !== undefined && (typeof maxLength !== 'number' || !Number.isSafeInteger(maxLength) || maxLength < 1))
      || (format !== undefined && !text(format)) || (advanced !== undefined && advanced !== 'NUMERIC_RANGE')) {
      return invalid();
    }
    const values: string[] = [];
    const constraints: Record<string, readonly { name: string; values: readonly string[] }[]> = Object.create(null);
    const options = raw.aspectValues === undefined && mode === 'FREE_TEXT' ? [] : raw.aspectValues;
    if (!Array.isArray(options) || (!options.length && mode === 'SELECTION_ONLY')) return invalid();
    for (const option of options) {
      if (!record(option) || !text(option.localizedValue)) return invalid();
      const value = option.localizedValue;
      values.push(value);
      if (option.valueConstraints === undefined) continue;
      if (!Array.isArray(option.valueConstraints) || !option.valueConstraints.length) return invalid();
      const rules = [];
      for (const constraint of option.valueConstraints) {
        if (!record(constraint)) return invalid();
        const { applicableForLocalizedAspectName: control, applicableForLocalizedAspectValues: allowed } = constraint;
        if (!text(control) || !Array.isArray(allowed) || !allowed.length || !allowed.every(text)) return invalid();
        rules.push(Object.freeze({ name: control, values: Object.freeze([...allowed]) }));
      }
      constraints[value] = Object.freeze(rules);
    }
    aspects.push(Object.freeze({
      name, required, mode, usage, dataType, cardinality, format, maxLength, numericRange: advanced === 'NUMERIC_RANGE',
      values: Object.freeze(values), constraints: Object.freeze(constraints),
    }));
  }
  aspects.sort((a, b) => Number(b.required) - Number(a.required)
    || Number(a.usage === 'OPTIONAL') - Number(b.usage === 'OPTIONAL'));
  return Object.freeze({ available: true, categoryId, aspects: Object.freeze(aspects) });
}

async function fetchSchema(
  fetchImpl: FetchLike, categoryId: string, token: string | null,
): Promise<EbayCategorySchema> {
  if (!token) return unavailable(categoryId);
  const response = await fetchImpl(
    'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_item_aspects_for_category'
    + `?category_id=${encodeURIComponent(categoryId)}`,
    {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    },
  );
  if (response.status !== 200 || !response.body) return unavailable(categoryId);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return unavailable(categoryId);
    }
    chunks.push(next.value);
  }
  return parseEbayCategorySchema(categoryId, JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

type Dependencies = Readonly<{
  fetchImpl?: FetchLike;
  now?: () => number;
  getApplicationToken?: () => Promise<string | null>;
}>;

export function createEbayCategorySchemaReader(dependencies: Dependencies = {}) {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const token = dependencies.getApplicationToken ?? (() => applicationToken(fetchImpl));
  const now = dependencies.now ?? Date.now;
  const cache = new Map<string, { at: number; ttlMs: number; value: EbayCategorySchema }>();
  const flights = new Map<string, Promise<EbayCategorySchema>>();
  return async (categoryId: string) => {
    if (!CATEGORY_ID.test(categoryId)) return unavailable(String(categoryId).slice(0, 10));
    const hit = cache.get(categoryId);
    if (hit && now() - hit.at < hit.ttlMs) return hit.value;
    const inFlight = flights.get(categoryId);
    if (inFlight) return inFlight;
    const flight = (async () => {
      let value: EbayCategorySchema;
      try {
        value = await fetchSchema(fetchImpl, categoryId, await token());
      } catch {
        value = unavailable(categoryId);
      }
      if (cache.size >= MAX_CACHED_CATEGORIES) cache.clear();
      cache.set(categoryId, {
        at: now(),
        ttlMs: value.available ? SUCCESS_CACHE_MS : FAILURE_CACHE_MS,
        value,
      });
      return value;
    })();
    flights.set(categoryId, flight);
    try {
      return await flight;
    } finally {
      flights.delete(categoryId);
    }
  };
}

export const getEbayCategorySchema = createEbayCategorySchemaReader();

function editorView(schema: EbayCategorySchema): EbayCategoryAspectsDto {
  const aspects = schema.aspects.slice(0, MAX_ASPECTS).map(({ name, required, mode, values }) => Object.freeze({
    name, required, mode,
    values: Object.freeze(values.filter(v => v.length <= 80).slice(0, MAX_VALUES_PER_ASPECT)),
  }));
  return Object.freeze({ available: schema.available, categoryId: schema.categoryId, aspects: Object.freeze(aspects) });
}

export function createEbayCategoryAspectsReader(dependencies: Dependencies = {}) {
  const read = createEbayCategorySchemaReader(dependencies);
  return async (categoryId: string) => editorView(await read(categoryId));
}

export const getEbayCategoryAspects = async (categoryId: string) => editorView(await getEbayCategorySchema(categoryId));
