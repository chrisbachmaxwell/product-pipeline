import type { CatalogProduct, ResearchReader } from './ebay-product-research.js';
import type { EbayCategorySchema } from './filter-category-aspects.js';
import { checkedGtin, preparePhotoSpecifics, type PhotoInput } from './photo-specifics.js';
import { lensMounts } from './lens-source-facts.js';

// Hardware only. In particular never infer what is in this used unit's box,
// copy sale terms, modify identifiers, or take catalog prose or pictures.
const hardware = [
  'Model', 'Series', 'Type', 'Features', 'Connectivity', 'Battery Type', 'Screen Size', 'Display Size',
  'Maximum Resolution', 'Max Resolution', 'Optical Zoom', 'Digital Zoom', 'Sensor Type', 'Sensor Size',
  'Media Format', 'Recording Definition', 'Storage Type', 'Format', 'Film Format', 'Focus Type',
  'Mount', 'Lens Mount', 'Focal Length', 'Maximum Aperture', 'Compatible Filter Size', 'Exterior Material',
  'Compatible Brand', 'Compatible Model', 'Form Factor', 'Lens Fitting', 'Flash Modes', 'Guide Number',
  'Battery Capacity', 'Voltage', 'Chemistry', 'Dimensions', 'Item Weight', 'Item Width', 'Item Height',
  'Item Length',
];
type Fields = Readonly<Record<string, readonly string[]>>;
const fold = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const words = (s: string) => fold(s.replace(/α/gi, 'a').replace(/[^A-Za-z0-9]+/g, ' '));
function field(fields: Fields, name: string) {
  return Object.entries(fields).find(([key]) => fold(key) === fold(name))?.[1] ?? [];
}
function single(fields: Fields, name: string) {
  const values = field(fields, name);
  return values.length === 1 ? values[0] : undefined;
}

function matchesTitle(title: string, product: CatalogProduct, model: string) {
  const subject = title.replace(/\(#[\w-]+\)|\*[^*]*\*/g, ' ').trim();
  const brand = words(product.brand);
  const text = words(subject);
  if (!brand || !text.startsWith(brand + ' ')) return false;
  // A compatible model, an included lens or a kit name is not a body match.
  if (/\b(?:kit|bundle|compatible|replacement|replica|with\b.*\blens)\b|\bw\//i.test(subject)) return false;
  if (['31388', '15230', '11724', '3323'].includes(product.categoryId)
    && /\b(?:bag|case|adapter|hood|cap|protector|grip|charger|housing|cover|strap|manual for)\b/i.test(subject)) return false;
  const part = text.split(/\s+for\s+/)[0];
  const id = words(model);
  const anchor = id.startsWith(brand + ' ') ? id.slice(brand.length + 1) : id;
  if (anchor.length < 2 || !/\d/.test(anchor) || !(' ' + part + ' ').includes(' ' + anchor + ' ')) return false;
  const editions = /\b(?:(?:mark |mk )\d+|ii|iii|iv|v|vi|vii|viii|ix|va|pro|plus|classic)\b/g;
  const tail = part.slice((part + ' ').indexOf(anchor + ' ') + anchor.length).trim();
  if (/^(?:(?:mark |mk )?\d+|ii|iii|iv|v|vi|vii|viii|ix|va|pro|plus|classic|z|s|r|c)\b/.test(tail)
    && !/^(?:\d+ (?:mp|megapixel|mm|k)\b)/.test(tail)) return false;
  const versions = part.match(editions) ?? [];
  return versions.every(v => (' ' + id + ' ').includes(' ' + v + ' '));
}

function corroborated(input: PhotoInput, current: Fields, product: CatalogProduct, mpn: string | null) {
  const gtin = checkedGtin(input.upc);
  if (product.categoryId !== input.categoryId || !input.brand || fold(product.brand) !== fold(input.brand)
    || !/^[1-9]\d{0,19}$/.test(product.epid)) return false;
  if (gtin && !product.gtins.some(code => checkedGtin(code) === gtin)) return false;
  if (mpn && (!gtin || product.mpns.length) && !product.mpns.some(code => fold(code) === fold(mpn))) return false;
  const model = single(product.aspects, 'Model');
  if (!model || ![input.title, input.draftTitle ?? input.title, product.title].every(t => matchesTitle(t, product, model))) return false;
  for (const fields of [current, product.aspects]) {
    if (field(fields, 'Brand').some(v => fold(v) !== fold(product.brand))
      || field(fields, 'MPN').some(v => !product.mpns.some(p => fold(v) === fold(p)))) return false;
    for (const value of [...field(fields, 'UPC'), ...field(fields, 'EAN')]) {
      if (!checkedGtin(value) || !product.gtins.some(code => checkedGtin(code) === checkedGtin(value))) return false;
    }
  }
  // Catalog disagreements never override a saved value or source evidence.
  for (const name of ['Model', 'Mount', 'Lens Mount', 'Compatible Brand', 'Focal Length', 'Maximum Aperture']) {
    const proposed = field(product.aspects, name);
    const known = field(current, name);
    const norm = (v: string) => fold(v).replace(/(\d) mm\b/g, '$1mm');
    if (known.length && proposed.length
      && (known.length !== proposed.length || known.some(v => !proposed.some(p => norm(v) === norm(p))))) return false;
  }
  if (input.categoryId === '3323') {
    const mount = single(product.aspects, 'Mount');
    const mounts = [input.title, input.draftTitle ?? '', product.title].flatMap(lensMounts);
    if (!mount || !mounts.length || mounts.some(v => fold(v) !== fold(mount))) return false;
  }
  return true;
}

/** Draft preparation only. The dispatch CLI never re-queries a mutable
 * external catalog and cannot quietly change a previously approved listing. */
export async function prepareResearchedSpecifics(
  input: PhotoInput, schema: EbayCategorySchema | null, read?: ResearchReader,
) {
  const local = preparePhotoSpecifics(input, schema);
  if (!read || !schema?.available || !input.brand || input.variantSku !== input.sku
    || local.review.some(reason => !reason.startsWith('Required by eBay:'))) return local;
  const wanted = hardware.filter(name => !field(local.aspects, name).length
    && schema.aspects.some(rule => fold(rule.name) === fold(name)));
  if (!wanted.length) return local;

  // The store derives MPN from a SKU. Never send a whole unit SKU or a title
  // to the catalog. Unknown unit suffixes do not establish a part number.
  const gtin = checkedGtin(input.upc);
  const cut = input.sku.toUpperCase().lastIndexOf('-U');
  const mpn = cut > 0 && input.mpn === input.sku.slice(0, cut) ? input.mpn : null;
  if (!gtin && !mpn) return local;
  const request = gtin ? { gtin: gtin.startsWith('0') ? gtin.slice(1) : gtin } : { mpn: mpn! };
  const product = await read({ categoryId: input.categoryId, ...request }).catch(() => null);
  if (!product || !corroborated(input, local.aspects, product, mpn)) {
    if (local.review.length) local.notes.push('No confirmed eBay catalog match. Check the missing fields on this unit.');
    return local;
  }
  const facts: Record<string, readonly string[]> = {};
  for (const name of wanted) {
    const values = field(product.aspects, name);
    if (!values.length || values.some(v => v.length > 65
      || /^(?:unknown|unbranded|n\/?a|none|does not apply|not specified|not applicable|other)$/i.test(v)
      || /\b(?:bundle|included|includes|warranty|shipping|used|refurbished|condition|sku|serial)\b/i.test(v))) continue;
    if (name === 'Features' && values.some(v => /\b(?:kit|accessories|charger|battery pack)\b/i.test(v))) continue;
    facts[name] = values;
  }
  const enriched = preparePhotoSpecifics(input, schema, undefined, facts);
  const added = wanted.filter(name => field(enriched.additions, name).length);
  if (!added.length || enriched.review.some(reason => !reason.startsWith('Required by eBay:'))) return local;
  enriched.notes = enriched.notes.filter(note => !note.startsWith('No verified model match.'));
  enriched.notes.unshift('Matched eBay catalog product ' + product.epid + '. Added ' + added.join(', ') + '.');
  return enriched;
}
