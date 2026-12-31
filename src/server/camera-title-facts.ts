import { deriveCameraAspects } from './camera-aspect-derivation.js';
import type { EbayAspectRule, EbayCategorySchema } from './filter-category-aspects.js';
import { featureRows } from './lens-source-facts.js';

// Only accept an entire body designation. A free-text Model field is not
// permission to use the remainder of the title, the unit number or the SKU.
const bodyNames: Record<string, RegExp> = {
  Canon: /^(?:EOS (?:Rebel )?(?:[CRMT]\d{1,4}[a-z]?|\d{1,4}D[a-z]?|SL\d)|AE-1|A-1|F-1)(?: (?:Mark|MK) (?:I{1,3}|IV|V|VI|[1-6]))?$/i,
  Nikon: /^(?:D\d{1,4}[a-z]{0,2}|Z ?\d{1,2}(?:I{1,3}|f)?|F(?:[EM])?\d{1,3}[a-z]?)$/i,
  Sony: /^(?:Alpha )?(?:a\d{1,4}[rs]?|NEX[- ]?\d[a-z]?|RX\d{1,3})(?: (?:I{1,3}|IV|V|VI{0,2}))?$/i,
};

const fold = (value: string) => value.trim().toLowerCase();
function choice(rule: EbayAspectRule | undefined, names: string[]): string | undefined {
  if (!rule) return;
  for (const name of names) {
    const label = rule.values.find(value => fold(value) === fold(name));
    if (label) return label;
  }
  return rule.mode === 'FREE_TEXT' ? names[0] : undefined;
}

// The body can be bundled with either a lens or a finder. A finder sold
// separately names the bodies it fits, which are not its own model.
export function m645Subject(title: string) {
  const clean = title.replace(/\(#\d+\)|\*USED\*/gi, ' ').replace(/\s+/g, ' ').trim();
  if (/^Mamiya M645 PD Prism Finder for (?:Mamiya )?M645, (?:M645 )?1000S$/i.test(clean)) return 'finder';
  const [subject, ...kit] = clean.split(/\s+(?:with\b|w\/|\+)/i);
  if (kit.some(item => /\b(?:camera|body|M645)\b/i.test(item))) return;
  const body = /^Mamiya M645( 1000S)? (?:Medium[- ]Format )?(?:Camera(?: Body)?|Body)$/i.exec(subject);
  if (body) return body[1] ? 'M645 1000S' : 'M645';
}

export const isViewfinderCategory = (name: string) => /\bviewfinders?\b/i.test(name);

function m645Facts(subject: string, rows: readonly string[], schema: EbayCategorySchema, categoryName?: string | null) {
  const facts: Record<string, string[]> = {};
  const features = featureRows(rows, /^(?:(?:key )?features|specifications):?$/i);
  const rule = (name: string) => schema.aspects.find(r => fold(r.name) === name);
  const typeRule = rule('type');
  if (subject === 'finder') {
    const compatible = rule('compatible brand');
    const types = ['Prism Finder', 'Prism Viewfinder', 'Viewfinder', 'Prism'];
    if (!compatible || !typeRule || !features.some(row => /^eye[- ]level prism viewfinder\b/i.test(row))
      || !features.some(row => /^for Mamiya M645 and (?:Mamiya )?M645 1000S bodies\b/i.test(row))
      || !(categoryName ? isViewfinderCategory(categoryName)
        : typeRule.values.some(v => types.slice(0, 3).some(t => fold(v) === fold(t))))) return facts;
    const type = choice(typeRule, types);
    const brand = choice(compatible, ['For Mamiya', 'Mamiya']);
    if (type) facts.Type = [type];
    if (brand) facts['Compatible Brand'] = [brand];
  } else if (schema.categoryId === '15230') {
    const model = choice(rule('model'), [subject, 'Mamiya ' + subject, 'Mamiya ' + subject.slice(1)]);
    if (model) facts.Model = [model];
    const frame = features.find(row => /^6\s*(?:×|x|&times;|&#215;)\s*4\.5\s*(?:cm )?medium[- ]format film\b/i.test(row));
    if (frame) {
      const slr = /\bSLR\b/i.test(frame) || features.some(row => /^Manual-focus single-lens reflex design$/i.test(row));
      // Mamiya M645 and 1000S instructions, Specifications and Lenses.
      // Use the body format, never infer which roll film insert is present.
      const format = choice(rule('format'), ['6x4.5 cm', '6x4.5', '6 x 4.5 cm', '6×4.5 cm']);
      if (format) facts.Format = [format];
      const focus = choice(rule('focus type'), ['Manual', 'Manual Focus']);
      if (focus) facts['Focus Type'] = [focus];
      const type = choice(typeRule, slr ? ['SLR', 'Medium Format'] : ['Medium Format']);
      if (type) facts.Type = [type];
    }
  }
  return facts;
}

/** Propose just the camera facts the Shopify title supports. The category
 * filter still checks lengths, dependencies and saved operator overrides. */
export function cameraTitleFacts(title: string, categoryId: string, schema: EbayCategorySchema | null,
  brand: string | null, rows: readonly string[] = [], categoryName?: string | null): Record<string, string[]> {
  if (!schema?.available || schema.categoryId !== categoryId) return {};
  const m645 = m645Subject(title);
  if (m645) return brand && fold(brand) === 'mamiya' ? m645Facts(m645, rows, schema, categoryName) : {};
  if (!['31388', '11724', '15230'].includes(categoryId)) return {};
  const [subject, ...kit] = title.split(/\s+(?:with\b|w\/|\+)/i);
  if (kit.some(item => /\b(?:camera|dslr|slr|mirrorless|camcorder|body)\b/i.test(item))) return {};
  const body = subject!
    .replace(/\(#\d+\)|\*(?:used|new|display|open box)\*/gi, ' ').replace(/\s+/g, ' ').trim();
  if (body.length > 200 || /[()*]/.test(body) || !/\b(?:camera|dslr|slr|mirrorless|camcorder|body)\b/i.test(body)
    || /\b(?:for|compatible|case|cage|housing|protector|battery|charger|grip|adapter|strap|manual|cap|bag|tripod|flash|cable|replacement)\b/i.test(body)) return {};
  const parsed = deriveCameraAspects(body);
  const maker = parsed.Brand?.[0];
  if (brand && maker && fold(brand) !== fold(maker)) return {};
  const cinema = /\bcinema camera\b/i.test(body);
  const compact = /\bcompact\b/i.test(body);
  if ([cinema, compact, /\b(?:DSLR|SLR)\b/i.test(body), /\bmirrorless\b/i.test(body)].filter(Boolean).length > 1) return {};

  const facts: Record<string, string[]> = {};
  const rule = (name: string) => schema.aspects.find(r => fold(r.name) === name);
  const candidate = parsed.Model?.[0].replace(/\b(?:[48]K|compact|35mm film|film|only)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  if (maker && brand && candidate && /[a-z]/i.test(candidate) && /\d/.test(candidate)) {
    const modelRule = rule('model');
    const model = choice(modelRule, [candidate, maker + ' ' + candidate]);
    // A matching taxonomy option also supports unfamiliar naming patterns.
    if (model && (bodyNames[maker]?.test(candidate) || modelRule?.values.includes(model))) facts.Model = [model];
  }

  const types = cinema ? ['Cinema Camera'] : compact ? ['Compact'] : parsed.Type ?? [];
  // Some camcorder categories group professional Cinema EOS bodies under
  // Professional. Do not equate arbitrary video cameras with this class.
  if (cinema && maker === 'Canon' && facts.Model && candidate && /^EOS (?:C100 Mark II|C200)$/i.test(candidate)) {
    types.push('Professional');
  }
  const type = choice(rule('type'), types);
  if (type) facts.Type = [type];
  return facts;
}
