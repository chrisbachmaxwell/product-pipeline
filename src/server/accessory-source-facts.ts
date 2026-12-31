import type { EbayAspectRule, EbayCategorySchema } from './filter-category-aspects.js';

/** Camera, camcorder, film-camera and lens categories have their own
 * reviewed parsers, where Model names a body designation. */
export const PHOTO_DEVICE_CATEGORIES: readonly string[] = ['31388', '11724', '15230', '3323'];

// Product nouns a store title can use for an accessory. A longer phrase wins
// over a shorter one inside it (Battery Grip over Battery).
const ACCESSORY_TYPES = [
  'Accessory Kit', 'Accessory Bundle', 'Starter Kit', 'Power Kit', 'Battery Kit', 'Battery Grip', 'Battery Pack',
  'Battery Charger', 'Dual Charger', 'Charger', 'Battery', 'Sun Hood', 'Sunhood', 'Lens Hood', 'Hood',
  'Screen Protector', 'Cage', 'Case', 'Bag', 'Strap', 'Remote', 'Cable Release', 'Monitor', 'Recorder',
  'Microphone', 'Tripod', 'Monopod', 'Ball Head', 'Adapter', 'Filter', 'Flash', 'Kit',
];
const vague = /^(?:other|unknown|none|n\/?a|not applicable|does not apply|not specified|unbranded)$/i;
const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const singular = (s: string) => s.replace(/(?<=[a-z]{3})s\b/g, '');

/** The product itself, never what it fits or comes with. */
function subjectOf(title: string, brand: string | null) {
  let text = title.replace(/\(#[\w-]+\)|\*[^*]*\*/g, ' ');
  text = text.split(/\s+(?:for|with|w\/|\+|compatible|fits|includes?)\b/i)[0] ?? '';
  let words = ' ' + singular(fold(text)) + ' ';
  if (brand) words = words.replace(' ' + singular(fold(brand)) + ' ', ' ');
  return words;
}
const contains = (subject: string, phrase: string) => {
  const p = singular(fold(phrase));
  return p.length > 0 && subject.includes(' ' + p + ' ');
};

/** One explicit labeled row anywhere in the description, e.g. "Model: X". */
function labeled(rows: readonly string[], label: RegExp): string | undefined | null {
  const values = new Set<string>();
  for (const row of rows) {
    const match = label.exec(row);
    const value = match?.[1]?.trim().replace(/[.;]$/, '');
    if (value && value.length <= 65 && /[a-z0-9]/i.test(value) && !vague.test(value)) values.add(value);
  }
  if (values.size > 1) return null;
  return [...values][0];
}

function pick(rule: EbayAspectRule, candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    const listed = rule.values.find(v => fold(v) === fold(candidate));
    if (listed) return listed;
  }
  return rule.mode === 'FREE_TEXT' ? candidates[0] : undefined;
}

/**
 * Model and Type for an accessory in a category outside the reviewed camera
 * and lens parsers (incident #320). Only explicit store evidence is used:
 * a labeled description row, the manufacturer part number the store encodes
 * before the -U unit suffix (already published as MPN), and the product noun
 * in the title before any "for"/"with" clause. Ambiguity fills nothing, so
 * the draft review still reports the field as required.
 */
export function accessorySourceFacts(input: {
  sku: string; mpn: string | null; brand: string | null; title: string; categoryId: string;
}, rows: readonly string[], schema: EbayCategorySchema | null): Record<string, string[]> {
  const facts: Record<string, string[]> = {};
  if (!schema?.available || schema.categoryId !== input.categoryId
    || PHOTO_DEVICE_CATEGORIES.includes(input.categoryId)) return facts;
  const rule = (name: string) => schema.aspects.find(r => fold(r.name) === fold(name));

  const modelRule = rule('Model');
  if (modelRule) {
    const row = labeled(rows, /^model(?: number| no\.?)?:\s*(.+)$/i);
    const cut = input.sku.toUpperCase().lastIndexOf('-U');
    const part = input.brand && input.mpn && cut > 0 && input.mpn === input.sku.slice(0, cut)
      && /^[A-Z0-9][A-Z0-9./-]{2,38}$/i.test(input.mpn) && /\d/.test(input.mpn) && /[a-z]/i.test(input.mpn)
      ? input.mpn : undefined;
    const candidates = row === null ? [] : row ? [row] : part ? [part, input.brand + ' ' + part] : [];
    const model = candidates.length ? pick(modelRule, candidates) : undefined;
    if (model) facts.Model = [model];
  }

  const typeRule = rule('Type');
  if (typeRule) {
    const row = labeled(rows, /^(?:product )?type:\s*(.+)$/i);
    const subject = subjectOf(input.title, input.brand);
    let type: string | undefined;
    if (row) type = pick(typeRule, [row]);
    else if (row === undefined) {
      const listed = typeRule.values.filter(v => !vague.test(v) && contains(subject, v));
      // Prefer the most specific listed value; equal-length distinct matches are ambiguous.
      const longest = Math.max(0, ...listed.map(v => fold(v).length));
      const best = listed.filter(v => fold(v).length === longest);
      if (best.length === 1 && !listed.some(v => v !== best[0] && !contains(' ' + singular(fold(best[0]!)) + ' ', v))) {
        type = best[0];
      } else if (!listed.length && typeRule.mode === 'FREE_TEXT') {
        type = ACCESSORY_TYPES.find(t => contains(subject, t));
      }
    }
    if (type) facts.Type = [type];
  }
  return facts;
}
