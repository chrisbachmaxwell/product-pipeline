import type { EbayCategorySchema } from './filter-category-aspects.js';
import type { PhotoInput } from './photo-specifics.js';
import { featureRows } from './lens-source-facts.js';

type Accessory = {
  subject: RegExp;
  brand: string;
  categories: string[];
  search: string;
  mpn?: string;
  upc?: string;
  feature?: RegExp;
  fields: Record<string, string[]>;
};

// Match the entire product, including the direction of a mount adapter.
// A camera or lens mentioned in compatibility text isn't the item for sale.
// Manufacturer and identifier references are in docs/PHOTO_SPECIFICS.md.
const canon = ['For Canon', 'Canon'];
const accessories: Accessory[] = [
  {
    subject: /^Canon (?:EF-EOS R Mount Adapter|Mount Adapter EF-EOS R)$/i,
    brand: 'Canon', categories: ['30059'], search: 'Canon EF lens mount adapter',
    mpn: '2971C002', upc: '013803304886',
    fields: { Type: ['Lens Adapters', 'Lens Adapter', 'Mount Adapter', 'Lens Mount Adapter'],
      'Compatible Brand': canon, 'Lens Fitting': ['Canon EF'] },
  },
  {
    subject: /^Canon Extension Tube EF ?12 II$/i,
    brand: 'Canon', categories: ['30059'], search: 'Canon extension tube',
    mpn: '9198A001', upc: '013803035599',
    fields: { Type: ['Extension Tubes', 'Extension Tube'], 'Compatible Brand': canon, 'Lens Fitting': ['Canon EF'] },
  },
  {
    subject: /^Canon (?:ST-E3-RT Speedlite Transmitter|Speedlite Transmitter ST-E3-RT)$/i,
    brand: 'Canon', categories: ['30086'], search: 'Canon radio flash trigger',
    mpn: '5743B002', upc: '013803142488',
    fields: { Type: ['Triggering Devices', 'Radio', 'Radio Transmitter', 'Transmitter', 'Flash Trigger'],
      'Compatible Brand': canon },
  },
  {
    subject: /^DJI Mic Mini 1[- ]Person Wireless Microphone System$/i,
    brand: 'DJI', categories: ['83857', '29946'], search: 'DJI wireless lavalier microphone',
    mpn: 'CP.RN.00000432.02', upc: '190021116535',
    fields: { 'Form Factor': ['Clip-On', 'Lavalier/Lapel', 'Lavalier', 'Lavalier Microphone'], Connectivity: ['Wireless'] },
  },
  {
    subject: /^Atomos Ninja V 5(?:\.2)?(?:["″]|[- ]inch) Recording Monitor$/i,
    brand: 'Atomos', categories: ['21517', '21168'], search: 'Atomos video monitor',
    mpn: 'ATOMNJAV01', upc: '814164021173',
    fields: { Model: ['Ninja V', 'Atomos Ninja V'], Type: ['Video Monitor', 'On-Camera Monitor', 'Monitor/Recorder'] },
  },
  {
    subject: /^Sigma USB Dock for Canon Lenses$/i,
    brand: 'Sigma', categories: ['162480', '79000', '30059'], search: 'Sigma USB lens dock',
    mpn: '878101', upc: '085126878542', feature: /^Updates lens firmware using Sigma Optimization Pro$/i,
    fields: { Type: ['Cradles/Docks', 'USB Dock', 'Lens Dock', 'Dock'], 'Lens Fitting': ['Canon EF'] },
  },
  {
    subject: /^Vivitar Auto Teleconverter 2x-1 for Pentax M42$/i,
    brand: 'Vivitar', categories: ['80390', '30059'], search: 'Vivitar teleconverter',
    feature: /^M42 screw mount$/i,
    fields: { Type: ['Teleconverter', 'Teleconverters'], 'Lens Fitting': ['M42', 'M42/Universal'] },
  },
  {
    subject: /^Nikon F bellows focusing attachment III$/i,
    brand: 'Nikon', categories: ['30059', '162480'], search: 'Nikon macro bellows',
    feature: /^Bellows focusing attachment for Nikon F cameras$/i,
    fields: { Type: ['Bellows', 'Extension Bellows'], 'Lens Fitting': ['Nikon F'], 'Compatible Brand': ['For Nikon', 'Nikon'] },
  },
];

const clean = (title: string) => title.replace(/\(#[\w-]+\)|\*(?:used|display|open box)\*/gi, ' ')
  .replace(/[–—‑]/g, '-').replace(/\s+/g, ' ').trim();
const match = (title: string) => accessories.find(a => a.subject.test(clean(title)));
export function accessoryCategorySearch(title: string) {
  const item = match(title);
  if (item) return { categories: item.categories, search: item.search };
}

export function accessoryFacts(input: PhotoInput, rows: string[], schema: EbayCategorySchema | null, review: string[]) {
  const facts: Record<string, string[]> = {};
  const item = match(input.title);
  if (!item) return facts;
  const fold = (value: string) => value.toLowerCase().trim();
  const sameBarcode = (value: string) => value.padStart(13, '0') === item.upc?.padStart(13, '0');
  const conflicts = (name: string, valid: (v: string) => boolean) => Object.entries(input.existing)
    .some(([key, values]) => fold(key) === name && values.some(v => !valid(v)));
  const brandMatches = (v: string) => fold(v) === fold(item.brand);
  const partMatches = (v: string) => fold(v) === fold(item.mpn!);
  // Name the exact conflict so the operator can correct it (incident #328).
  const conflict = !input.brand || !brandMatches(input.brand) ? 'The Shopify brand is not ' + item.brand + '.'
    : conflicts('brand', brandMatches) ? 'The saved Brand differs from ' + item.brand + '.'
    : input.draftTitle && match(input.draftTitle) !== item ? 'The draft title names a different product.'
    : item.mpn && !input.mpn && !input.upc ? 'Shopify has no part number or barcode for this item.'
    : item.mpn && input.mpn && !partMatches(input.mpn) ? 'The Shopify part number is not ' + item.mpn + '.'
    : item.mpn && conflicts('mpn', partMatches) ? 'The saved MPN differs from ' + item.mpn + '.'
    : item.upc && input.upc && !sameBarcode(input.upc) ? 'The Shopify barcode is not ' + item.upc + '.'
    : item.upc && (conflicts('upc', sameBarcode) || conflicts('ean', sameBarcode)) ? 'The saved UPC or EAN differs from ' + item.upc + '.'
    : null;
  if (conflict) {
    review.push(item.mpn === 'ATOMNJAV01' && input.mpn === 'ATOMACCKT4'
      ? 'Check the Atomos item. The title says Ninja V monitor but ATOMACCKT4 identifies an accessory kit.'
      : 'Check the accessory title, brand and identifiers against Shopify. ' + conflict);
    return facts;
  }
  if (!schema?.available || schema.categoryId !== input.categoryId || !item.categories.includes(input.categoryId)) {
    review.push('Check the eBay category for this accessory.');
    return facts;
  }
  if (item.feature && !featureRows(rows).some(row => item.feature!.test(row))) return facts;
  for (const [name, options] of Object.entries(item.fields)) {
    const rule = schema.aspects.find(r => fold(r.name) === fold(name));
    if (!rule) continue;
    const labels = name === 'Type' && input.categoryId === '21168' ? ['Video Recorder', 'Recorder'] : options;
    const option = labels.map(label => rule.values.find(v => fold(v) === fold(label))).find(Boolean);
    if (option || rule.mode === 'FREE_TEXT') facts[name] = [option ?? labels[0]!];
  }
  return facts;
}
