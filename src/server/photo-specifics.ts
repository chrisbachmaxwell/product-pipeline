import { deriveCameraAspects, deriveLensAspects } from './camera-aspect-derivation.js';
import { filterCategoryAspects, type EbayCategorySchema } from './filter-category-aspects.js';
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

const mountPatterns: [RegExp, string][] = [
  [/\b(?:sony (?:e|fe)|e[- ]mount|fe\s*\d)/i, 'Sony E'],
  [/\b(?:leica l\b|l[- ]mount)/i, 'Leica L'],
  [/\b(?:canon )?rf(?:[- ]?s)?\b/i, 'Canon RF'],
  [/\b(?:canon )?ef(?:[- ]?[sm])?\b/i, 'Canon EF'],
  [/\b(?:nikon z|nikkor z|z[- ]mount)\b/i, 'Nikon Z'],
  [/\b(?:nikon f|f[- ]mount|af-[spdi]|af nikkor)\b/i, 'Nikon F'],
  [/\b(?:fuji(?:film)? x|x[- ]mount)\b/i, 'Fujifilm X'],
  [/\b(?:micro four thirds|mft|m4\/3)\b/i, 'Micro Four Thirds'],
];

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
    if (model.mount && mountPatterns.some(([pattern, mount]) =>
      pattern.test(text) && key(mount) !== key(model.mount!))) return false;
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

// Read only explicit unit labels and whole rows in the store's Includes
// section. A battery, charging cable, stock photo, or absence from that
// list says nothing about whether this used unit comes with a charger.
export function unitSpecifics(input: Pick<PhotoInput, 'title' | 'descriptionHtml'>) {
  const facts: Record<string, string[]> = {};
  const review: string[] = [];
  const rows = (input.descriptionHtml ?? '').slice(0, 40_000)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(?:ul|ol)>/gi, '\n/End list/\n')
    .replace(/<\/?(?:li|p|br|h[1-6]|div|ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').split(/\n/).map(s => s.trim()).filter(Boolean);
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

// For products outside the reviewed catalog only use directly stated facts.
// In particular a maker's name is not evidence of a focus mechanism.
function titleFacts(input: PhotoInput): Specifics {
  const { title, categoryId } = input;
  if (categoryId === '3323') {
    // The category already says this is a lens. A title such as "Sigma
    // 28-70mm for L-Mount" must still yield its stated focal range and mount.
    const facts = deriveLensAspects(/\blens\b/i.test(title) ? title : title + ' Lens');
    delete facts['Focus Type'];
    if (/\bmanual focus\b|\bMF\b/i.test(title)) facts['Focus Type'] = ['Manual'];
    else if (/\bauto(?:matic)?[ -]?focus\b|\bAF\b/i.test(title)) facts['Focus Type'] = ['Auto'];
    // eBay requires Type for every lens (incident #306). One explicit word
    // decides. Otherwise a stated focal range is a zoom, and a single stated
    // focal length uses the same convention as the reviewed model records'
    // source layer. Conflicting words (Macro and Fisheye) leave it blank.
    const types = (['Macro', 'Fisheye', 'Zoom', 'Wide Angle', 'Telephoto', 'Standard'] as const)
      .filter(t => new RegExp('\\b' + t.replace(' ', '[- ]') + '\\b', 'i').test(title));
    const range = facts['Focal Length']?.[0]?.includes('-') === true;
    if (types.length === 1) facts.Type = [types[0]!];
    else if (range && (!types.length || (types.includes('Zoom')
      && types.every(t => t === 'Zoom' || t === 'Telephoto' || t === 'Wide Angle' || t === 'Standard')))) {
      facts.Type = ['Zoom'];
    } else if (types.length) delete facts.Type;
    // Mount: two different mount families in one title (an adapter, a
    // "for X or Y" listing) leave it blank. Otherwise either reader's single
    // stated mount is used. EF-S and EF are the same family here.
    const family = (a: string, b: string) => key(a).startsWith(key(b)) || key(b).startsWith(key(a));
    const mounts = [...new Set(mountPatterns.filter(([pattern]) => pattern.test(title)).map(([, m]) => m))];
    const derived = facts.Mount?.[0];
    if (mounts.length > 1 || (derived && mounts.length === 1 && !family(derived, mounts[0]!))) delete facts.Mount;
    else if (!derived && mounts.length === 1) facts.Mount = [mounts[0]!];
    return facts;
  }
  if (categoryId === '31388' || categoryId === '15230') {
    const { Type } = deriveCameraAspects(title);
    return Type ? { Type } : {};
  }
  return {};
}

export function preparePhotoSpecifics(input: PhotoInput, schema: EbayCategorySchema | null,
  models: readonly PhotoModel[] = PHOTO_MODELS) {
  const { model, review } = identifyPhotoModel(input, models);
  const unit = unitSpecifics(input);
  review.push(...unit.review);
  const proposed: Record<string, readonly string[]> = { ...(model?.aspects ?? titleFacts(input)) };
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
  if (!model && !review.length) notes.push('No verified model match. Only explicit facts can be used. Review the item specifics.');
  if (filtered.skipped.length) notes.push('Check unsupported values for ' + filtered.skipped.join(', ') + '.');
  return { modelId: model?.id ?? null, sources: model?.sources ?? [], additions,
    aspects: { ...input.existing, ...additions }, review, notes };
}
