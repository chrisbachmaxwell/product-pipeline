import { deriveLensAspects } from './camera-aspect-derivation.js';
import { filterCategoryAspects, type EbayCategorySchema } from './filter-category-aspects.js';
import { cameraTitleFacts, m645Subject } from './camera-title-facts.js';
import { accessorySourceFacts, PHOTO_DEVICE_CATEGORIES } from './accessory-source-facts.js';
import { lensMounts, lensSourceFacts } from './lens-source-facts.js';
import { PHOTO_MODELS, type PhotoModel } from './photo-model-data.js';

type Specifics = Readonly<Record<string, readonly string[]>>;
export type PhotoInput = Readonly<{
  sku: string;
  variantSku?: string | null;
  brand: string | null;
  mpn: string | null;
  upc: string | null;
  title: string;
  draftTitle?: string | null;
  descriptionHtml: string | null;
  categoryId: string;
  categoryName?: string | null;
  existing: Specifics;
}>;

const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/α/g, 'a').replace(/[^a-z0-9]/g, '');
const part = (s: string) => key(s.replace(/-(?:OB|DISP)$/i, ''));
const valuesOf = (specifics: Specifics, name: string) =>
  Object.entries(specifics).find(([field]) => key(field) === key(name))?.[1] ?? [];

// Shopify sometimes drops a leading zero on a UPC. Accept UPC-A and EAN-13
// for the same product, preserving the actual barcode and SKU elsewhere.
export function checkedGtin(input: string | null): string | null {
  if (!input || !/^\d{11,13}$/.test(input) || /^0+$/.test(input)) return null;
  const digits = input.padStart(13, '0');
  const sum = Array.from(digits).reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0 ? digits : null;
}

function titleMatches(model: PhotoModel, title: string): boolean {
  const text = title.replace(/\(#\w+\)|\*[^*]*\*/g, ' ').replace(/[–—]/g, '-');
  const words = text.toLowerCase().replace(/α/g, 'a').replace(/[^a-z0-9]+/g, ' ').trim();
  const tokens = words.split(' ');
  // Compare whole tokens, allowing spaces and punctuation to vary (Z6II
  // vs Z 6II). Never accept a substring of another part number.
  const contains = (alias: string) => {
    const normalized = key(alias);
    return tokens.some((_, start) => {
      let token = '';
      for (let i = start; i < tokens.length && token.length < normalized.length; i++) token += tokens[i];
      return token === normalized;
    });
  };
  if (![...model.aliases, ...model.mpns].some(contains)) return false;
  if (model.kind === 'accessory' && /\b(?:charger|grip|adapter|case|compatible|replacement|for)\b/i.test(text)) return false;
  if (model.kind !== 'accessory' && /\b(?:case|cage|charger|grip|protector|housing|strap|hood|battery|adapter|manual)\s+for\b/i.test(text)) return false;
  const maker = /^(sony|canon|nikon|sigma|fujifilm|leica|panasonic|tamron)\b/i.exec(text.trim());
  if (maker && key(maker[1]!) !== key(model.brand)) return false;
  if (model.kind === 'compact' && /\brx100\b/i.test(words)) {
    const generation = /\brx100\s+(?:(?:m|mark|mk)\s*)?([1-9]a?|viii|vii|vi|va|v|iv|iii|ii|i)\b/i.exec(words)?.[1];
    const editions = ['i','ii','iii','iv','v','vi','vii','viii'];
    if (generation) {
      const digit = generation === 'va' ? '5a' : editions.includes(generation)
        ? String(editions.indexOf(generation) + 1) : generation;
      if (model.id !== 'dsc-rx100' + (digit === '1' ? '' : 'm' + digit)) return false;
    }
  }
  if (model.kind === 'body' && /\b(?:r5 c|r5 mark [2-9]|r5 mk ?[2-9])\b/i.test(words)) return false;
  if (model.kind === 'lens' && /\b(?:gm [23]|mark [23]|mk ?[23])\b/i.test(words)) return false;
  const kit = /\bkit\b|(?:\bwith\b|\bw\/)\s*.*\b(?:lens|\d+mm)\b/i.test(text);
  if (model.kind === 'body' && kit || model.kind === 'kit' && (!kit || /\bbody only\b/i.test(text))) return false;
  if (model.kind === 'lens') {
    if (/\b(?:body|kit|adapter|cap|hood|collar|filter|case)\b/i.test(text.split(/\bwith\b|\bw\//i)[0]!)) return false;
    if (model.mount && lensMounts(text).some(mount => key(mount) !== key(model.mount!))) return false;
    if (model.id === 'canon-3792c002' && /\bz\b/i.test(text)) return false;
    if (model.id === 'sigma-30-ex-dc-nikon-f' && /\b(?:art|dn|contemporary|sports?)\b/i.test(text)) return false;
    const focal = deriveLensAspects(text + ' Lens');
    for (const name of ['Focal Length', 'Maximum Aperture']) {
      const spec = model.aspects[name]?.[0];
      if (spec && focal[name]?.[0] && focal[name][0].toLowerCase().replace(/\s/g, '') !== spec.toLowerCase().replace(/\s/g, '')) return false;
    }
  }
  // Don't let a shorter alias match the next generation (e.g. GM vs GM II).
  const versions = words.match(/\b(?:mark |mk )?(?:ii|iii|iv|v|va|vi|vii|viii|ix)\b/g) ?? [];
  return versions.every(version => model.aliases.some(alias =>
    alias.toLowerCase().split(/[^a-z0-9]+/).includes(version.split(' ').at(-1)!)));
}

export function identifyPhotoModel(input: PhotoInput, models: readonly PhotoModel[] = PHOTO_MODELS) {
  const review: string[] = [];
  const gtin = checkedGtin(input.upc);
  for (const code of [...valuesOf(input.existing, 'UPC'), ...valuesOf(input.existing, 'EAN')]) {
    if (gtin && checkedGtin(code) !== gtin) review.push('The saved barcode differs from Shopify.');
  }
  const byCode = gtin ? models.filter(m => m.upcs.some(code => checkedGtin(code) === gtin)) : [];
  const mpn = input.mpn && part(input.mpn);
  const byPart = mpn ? models.filter(m => m.mpns.some(p => part(p) === mpn)) : [];
  const candidates = byCode.length ? byCode : byPart;
  const model = candidates.length === 1 ? candidates[0] : undefined;
  // A trusted title alone cannot resolve a conflicting identifier. Unknown
  // models may use explicit unit facts, but never a near catalog match.
  if (!model && (input.upc || input.mpn) && models.some(other =>
    other.categoryIds.includes(input.categoryId) && titleMatches(other, input.title))) {
    review.push('The model in the title disagrees with the available identifiers.');
  }
  if (input.variantSku !== undefined && input.variantSku !== input.sku) {
    review.push('The Shopify variant SKU changed. Refresh the item.');
  }
  if (input.upc && !gtin) review.push('Check the Shopify barcode. Its check digit is invalid.');
  if (candidates.length > 1 || byPart.length > 1 ||
    (model && ((input.mpn && !byPart.includes(model)) || (gtin && model.upcs.length && !byCode.includes(model))))) {
    review.push('The UPC and manufacturer part number do not identify one version.');
  }
  if (model) {
    if (model.id === 'sigma-30-ex-dc-nikon-f' && !byCode.includes(model)) {
      review.push('Confirm the original Sigma 30mm edition with its Nikon F barcode.');
    }
    if (!input.brand && !byCode.length) review.push('Verify the brand or barcode for this part number.');
    if (input.brand && key(model.brand) !== key(input.brand)) review.push('Check the manufacturer against the product identifier.');
    if (!model.categoryIds.includes(input.categoryId)) review.push('Check the eBay category against the identified model.');
    if (!titleMatches(model, input.title) || (input.draftTitle && !titleMatches(model, input.draftTitle))) {
      review.push('Check the model, generation, kit and mount in the title against the identifier.');
    }
    for (const name of ['Brand', 'Model', 'MPN', 'Mount', 'UPC', 'EAN']) {
      const saved = valuesOf(input.existing, name);
      const supported = name === 'Brand' ? [model.brand] : name === 'MPN' ? model.mpns
        : name === 'Mount' && model.mount ? [model.mount]
        : name === 'Model' ? [...model.aliases, ...model.mpns, ...model.aspects.Model ?? []]
        : name === 'UPC' || name === 'EAN' ? model.upcs : model.aspects[name] ?? [];
      if (saved.some(v => !supported.some(s =>
        name === 'MPN' ? part(v) === part(s) : name === 'UPC' || name === 'EAN'
          ? checkedGtin(s) !== null && checkedGtin(v) === checkedGtin(s) : key(v) === key(s)))) {
        review.push('Review the saved ' + name + ' against the identified product.');
      }
    }
  }
  return { model: review.length ? undefined : model, review };
}

function descriptionRows(html: string | null) {
  return (html ?? '').slice(0, 40_000)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(?:ul|ol)>/gi, '\n/End list/\n')
    .replace(/<\/?(?:li|p|br|h[1-6]|div|ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').split(/\n/).map(s => s.trim()).filter(Boolean);
}

// Read only explicit unit labels and whole rows in the store's Includes
// section. A battery, charging cable, stock photo, or absence from that
// list says nothing about whether this used unit comes with a charger.
export function unitSpecifics(input: Pick<PhotoInput, 'title' | 'descriptionHtml'>, rows = descriptionRows(input.descriptionHtml)) {
  const facts: Record<string, string[]> = {};
  const review: string[] = [];
  const add = (name: string, value: string) => {
    if (facts[name] && key(facts[name][0]!) !== key(value)) review.push('Conflicting unit details for ' + name + '.');
    else facts[name] = [value];
  };
  if (/\b(?:no charger|charger not included)\b/i.test(input.title)) add('Charger Included', 'No');
  let includes = false;
  for (const line of rows) {
    if (/^(?:includes|included items|what.s included):?$/i.test(line)) { includes = true; continue; }
    if (line === '/End list/') { includes = false; continue; }
    if (/^(?:key features|specifications|condition|product overview)\b/i.test(line)) includes = false;
    if (includes && /^(?:(?:battery|wall|travel|usb|oem|original|sony|canon|nikon) ){0,3}charger$/i.test(line)) {
      add('Charger Included', 'Yes');
    }
    if (/^(?:no (?:battery )?charger|charger not included|charger included: no)[.!]?$/i.test(line)) add('Charger Included', 'No');
    if (/^charger included: yes$/i.test(line)) add('Charger Included', 'Yes');
    const color = /^colou?r:\s*([a-z]{3,18}(?: [a-z]{3,18})?)$/i.exec(line);
    if (color) add('Color', color[1]!);
    const count = /^shutter count:\s*(\d{1,8}|\d{1,3}(?:,\d{3}){1,2})[.]?$/i.exec(line);
    if (count) add('Shutter Count', count[1]!.replace(/,/g, ''));
  }
  return { facts, review };
}

// Use explicit store evidence on products outside the reviewed catalog.
// A separate draft title may confirm or contradict the source, never supply
// new product facts on its own.
function sourceFacts(input: PhotoInput, rows: string[], schema: EbayCategorySchema | null, review: string[]): Specifics {
  // Accessories (incident #320) use only labeled rows, the store's part
  // number and the title's own product noun. Never a camera or lens parser.
  const accessory = !PHOTO_DEVICE_CATEGORIES.includes(input.categoryId) && !m645Subject(input.title);
  const derive = (title: string, features: string[]) => input.categoryId === '3323'
    ? lensSourceFacts(title, features, review)
    : accessory ? accessorySourceFacts({ ...input, title }, rows, schema)
    : cameraTitleFacts(title, input.categoryId, schema, input.brand, features, input.categoryName);
  const facts = derive(input.title, rows);
  if (input.draftTitle && input.draftTitle !== input.title) {
    const draft = derive(input.draftTitle, []);
    for (const [name, values] of Object.entries(draft)) {
      if (facts[name] && facts[name][0] !== values[0]) review.push('Check the draft ' + name + ' against Shopify.');
    }
  }
  return facts;
}

export function preparePhotoSpecifics(input: PhotoInput, schema: EbayCategorySchema | null,
  models: readonly PhotoModel[] = PHOTO_MODELS, researched: Specifics = {}) {
  const { model, review } = identifyPhotoModel(input, models);
  const rows = descriptionRows(input.descriptionHtml);
  const unit = unitSpecifics(input, rows);
  review.push(...unit.review);
  // A catalog match must not mask conflicting specifications on the unit.
  if (model?.kind === 'lens') {
    const source = lensSourceFacts(input.title, rows, review);
    for (const name of ['Mount', 'Focal Length', 'Maximum Aperture', 'Focus Type']) {
      const expected = name === 'Mount' ? model.mount : model.aspects[name]?.[0];
      const actual = source[name]?.[0];
      if (actual && expected && actual !== expected && expected !== 'Auto & Manual') {
        review.push('Check the Shopify ' + name + ' against the identified lens.');
      }
    }
  }
  const proposed: Record<string, readonly string[]> = { ...researched, ...(model?.aspects ?? sourceFacts(input, rows, schema, review)) };
  // These fields cannot be inferred from a model, even if a future record
  // accidentally includes the contents of the original retail box.
  for (const name of Object.keys(proposed)) {
    if (/warranty|included|bundle|accessor|count|quantity|serial|condition|shutter|charger|manufacturer.?s guarantee/i.test(name)) delete proposed[name];
  }
  if (model || input.brand) proposed.Brand = [model?.brand ?? input.brand!];
  if (input.mpn && (model || /-U/i.test(input.sku))) proposed.MPN = [input.mpn.replace(/-(?:OB|DISP)$/i, '')];
  if (model?.mount && input.categoryId === '3323') proposed.Mount = [model.mount];
  // Common marketplace labels differ across leaf categories. Map only
  // equivalent names from the returned schema, never adjacent concepts.
  for (const [name, alias] of [['Maximum Resolution', 'Max Resolution'], ['Screen Size', 'Display Size']]) {
    const names = schema?.aspects.map(rule => key(rule.name)) ?? [];
    if (proposed[name] && !names.includes(key(name)) && names.includes(key(alias))) {
      proposed[alias] = proposed[name];
      delete proposed[name];
    }
  }
  const filtered = filterCategoryAspects({ categoryId: input.categoryId, schema,
    existing: input.existing, unit: unit.facts, proposed });
  const additions: Record<string, string[]> = review.length ? {} : filtered.accepted;
  review.push(...filtered.review);
  if (filtered.missingRequired.length) review.push('Required by eBay: ' + filtered.missingRequired.join(', ') + '.');
  const notes: string[] = [];
  for (const [name, values] of Object.entries(unit.facts)) {
    const override = valuesOf(input.existing, name);
    if (override.length && !override.some(v => key(v) === key(values[0]!))) {
      notes.push('The saved ' + name + ' differs from the unit record. Check the override.');
    }
  }
  if (!model && !review.length) notes.push('No verified model match. Review the item specifics derived from Shopify.');
  if (filtered.skipped.length) notes.push('Check unsupported values for ' + filtered.skipped.join(', ') + '.');
  return { modelId: model?.id ?? null, sources: model?.sources ?? [], additions,
    aspects: { ...input.existing, ...additions }, review, notes };
}
