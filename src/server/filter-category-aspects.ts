/** Full taxonomy rules for one US leaf category. Never use the editor's
 * truncated value hints to decide what is legal to publish. */
export type EbayAspectRule = Readonly<{
  name: string;
  required: boolean;
  mode: 'FREE_TEXT' | 'SELECTION_ONLY';
  values: readonly string[];
  usage?: 'RECOMMENDED' | 'OPTIONAL';
  cardinality: 'SINGLE' | 'MULTI';
  maxLength?: number;
  dataType?: 'DATE' | 'NUMBER' | 'STRING' | 'STRING_ARRAY';
  format?: string;
  numericRange?: boolean;
  /** Conditional value -> the controlling fields and their permitted values. */
  constraints?: Readonly<Record<string, readonly Readonly<{ name: string; values: readonly string[] }>[]>>;
}>;

export type EbayCategorySchema = Readonly<{
  available: boolean;
  categoryId: string;
  aspects: readonly EbayAspectRule[];
}>;

type Specifics = Readonly<Record<string, readonly string[]>>;
const fold = (s: string) => s.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
// Preserve the provider's spelling for an unambiguous unit or chemistry.
// Only normalize equivalent notations, never strip punctuation from models.
function comparable(name: string, raw: string) {
  const value = fold(raw);
  if (['battery type', 'chemistry'].includes(fold(name)) && /^(?:li|lithium)[ -]?ion$/.test(value)) return 'li-ion';
  if (['screen size', 'display size', 'maximum resolution', 'max resolution', 'compatible filter size',
    'focal length', 'maximum aperture', 'optical zoom'].includes(fold(name))) {
    return value.replace(/^(\d+)\.0+(?=\s*(?:in|mm|mp|x)$)/, '$1').replace(/(\d)\s+(in|mm|mp|x)$/, '$1$2');
  }
  return value;
}
const clean = (s: string) => typeof s === 'string' && s.length > 0 && s.length <= 65
  && s.trim() === s && !/[\u0000-\u001f\u007f]/u.test(s);
const safeName = (s: string) => clean(s) && !['constructor', 'prototype', '__proto__'].includes(fold(s));

function validFormat(rule: EbayAspectRule, value: string): boolean {
  // Advanced formats must come directly from the allowed value list.
  if (rule.numericRange) return false;
  if (rule.dataType === 'NUMBER') {
    if (rule.format === 'int32') {
      return /^-?\d+$/u.test(value) && Number(value) >= -2147483648 && Number(value) <= 2147483647;
    }
    return (!rule.format || rule.format === 'double') && /^-?\d+(?:\.\d+)?$/u.test(value);
  }
  if (rule.dataType === 'DATE') {
    if (!['YYYY', 'YYYYMM', 'YYYYMMDD'].includes(rule.format ?? '')
      || value.length !== rule.format?.length || !/^\d+$/u.test(value)) return false;
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6) || '1');
    const day = Number(value.slice(6, 8) || '1');
    return year >= 1000 && month >= 1 && month <= 12 && day >= 1
      && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
  }
  return !rule.format;
}

/** Preserve operator fields verbatim. Unit evidence takes precedence over
 * model facts even when the unit's value cannot safely be submitted.
 * Only additions are returned. The caller blocks on review/missingRequired. */
export function filterCategoryAspects(input: {
  categoryId: string;
  schema: EbayCategorySchema | null | undefined;
  existing: Specifics;
  unit?: Specifics;
  proposed: Specifics;
}): { accepted: Record<string, string[]>; review: string[]; missingRequired: string[]; skipped: string[] } {
  const { categoryId, schema, existing, unit = {}, proposed } = input;
  const accepted: Record<string, string[]> = {};
  const review: string[] = [];
  const skipped = new Set<string>();
  const unavailable = () => ({
    accepted: {}, review: ['The eBay category rules could not be verified.'],
    missingRequired: [] as string[], skipped: [] as string[],
  });
  if (schema?.available !== true || !/^[1-9][0-9]{0,9}$/u.test(categoryId) || schema.categoryId !== categoryId
    || !Array.isArray(schema.aspects) || !schema.aspects.length) return unavailable();

  const rules = new Map<string, EbayAspectRule>();
  for (const rule of schema.aspects) {
    if (!rule || !safeName(rule.name) || rules.has(fold(rule.name)) || typeof rule.required !== 'boolean'
      || !['FREE_TEXT', 'SELECTION_ONLY'].includes(rule.mode)
      || !['SINGLE', 'MULTI'].includes(rule.cardinality)
      || !Array.isArray(rule.values) || (rule.mode === 'SELECTION_ONLY' && !rule.values.length)) return unavailable();
    rules.set(fold(rule.name), rule);
  }

  const candidates = new Map<string, { values: readonly string[]; preserved: boolean }>();
  let count = 0;
  let size = JSON.stringify(existing).length;
  for (const [index, facts] of [existing, unit, proposed].entries()) {
    const seen = new Set<string>();
    for (const [name, values] of Object.entries(facts)) {
      const key = fold(name);
      if (seen.has(key)) {
        review.push('Duplicate item specific. Review ' + name + '.');
        continue;
      }
      seen.add(key);
      if (candidates.has(key)) continue;
      const preserved = index === 0;
      if (preserved) count++;
      candidates.set(key, { values, preserved });
      if (!rules.has(key)) {
        if (!preserved) skipped.add(name);
        else if (!safeName(name) || !Array.isArray(values) || !values.length || values.length > 30
          || values.some(v => !clean(v)) || new Set(values).size !== values.length) {
          review.push('Check the custom item specific ' + name + '.');
        }
      }
    }
  }
  if (count > 50 || size > 20_000) review.push('The saved item specifics exceed the draft limits.');

  // A dependent option is legal only after a valid controller has been
  // selected. Resolve chains independently of provider order. Unresolved
  // dependencies and cycles cannot be satisfied by a proposed value alone.
  const confirmed = new Map<string, string[]>();
  const ordered = [...rules].sort(([, a], [, b]) => Number(b.required) - Number(a.required)
    || Number(a.usage === 'OPTIONAL') - Number(b.usage === 'OPTIONAL'));
  const visited = new Set<string>();
  const resolve = (key: string) => {
    if (visited.has(key)) return;
    visited.add(key);
    const rule = rules.get(key);
    const candidate = candidates.get(key);
    if (!rule || !candidate) return;
    const { values, preserved } = candidate;
    if (!Array.isArray(values) || !values.length || values.length > (rule.cardinality === 'MULTI' ? 30 : 1)) return;
    const options = new Map<string, string | null>();
    for (const value of rule.values) {
      const label = comparable(rule.name, value);
      options.set(label, options.has(label) ? null : value);
    }
    const matching: string[] = [];
    for (const value of values) {
      if (!clean(value) || value.length > (rule.maxLength ?? 65)) continue;
      const option = options.get(comparable(rule.name, value));
      if (option === null) continue; // multiple possible spellings in this category
      if (!option && (rule.mode === 'SELECTION_ONLY' || !validFormat(rule, value))) continue;
      if (preserved && rule.mode === 'SELECTION_ONLY' && option !== value) continue;
      const canonical = option ?? value;
      if (!clean(canonical) || canonical.length > (rule.maxLength ?? 65)) continue;
      const conditions = rule.constraints && Object.hasOwn(rule.constraints, canonical)
        ? rule.constraints[canonical] : undefined;
      if (conditions && !conditions.every(condition => {
        const control = fold(condition.name);
        resolve(control);
        return confirmed.get(control)?.some(v => condition.values.some(allowed => fold(allowed) === fold(v)));
      })) continue;
      if (!matching.includes(canonical)) matching.push(canonical);
    }
    if (!matching.length || (preserved && matching.length !== values.length)) return;
    if (!preserved) {
      const extra = JSON.stringify({ [rule.name]: matching }).length - (count ? 1 : 2);
      if (count >= 50 || size + extra > 20_000) return;
      accepted[rule.name] = matching;
      if (matching.length < values.length) skipped.add(rule.name);
      count++;
      size += extra;
    }
    confirmed.set(key, matching);
  };
  for (const [key, rule] of ordered) {
    resolve(key);
    const candidate = candidates.get(key);
    if (!candidate || confirmed.has(key)) continue;
    if (candidate.preserved) review.push('Check the saved value for ' + rule.name + ' against the eBay category.');
    else skipped.add(rule.name);
  }
  const missingRequired = ordered.filter(([key, rule]) => rule.required && !confirmed.has(key)).map(([, r]) => r.name);
  return { accepted, review, missingRequired, skipped: [...skipped] };
}
