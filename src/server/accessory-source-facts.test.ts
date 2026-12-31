import { describe, expect, it } from 'vitest';
import type { EbayAspectRule, EbayCategorySchema } from './filter-category-aspects.js';
import { accessorySourceFacts } from './accessory-source-facts.js';
import { preparePhotoSpecifics, type PhotoInput } from './photo-specifics.js';

const rule = (name: string, required: boolean, values: string[] = [],
  mode: EbayAspectRule['mode'] = values.length ? 'SELECTION_ONLY' : 'FREE_TEXT'): EbayAspectRule =>
  ({ name, required, mode, values, cardinality: 'SINGLE', usage: 'RECOMMENDED' });
const schema = (categoryId: string, type: EbayAspectRule): EbayCategorySchema => ({
  available: true, categoryId,
  aspects: [rule('Brand', true), rule('MPN', false), rule('Model', true), type, rule('Color', false)],
});
const kitTypes = rule('Type', true, ['Accessory Kit', 'Battery', 'Charger', 'Kit', 'Monitor', 'Other']);
// Incident #320 shape: an Atomos monitor accessory kit outside the camera and lens categories.
const atomos: PhotoInput = {
  sku: 'ATOMACCKT4-UB66', variantSku: 'ATOMACCKT4-UB66', categoryId: '15200',
  brand: 'Atomos', mpn: 'ATOMACCKT4', upc: null, existing: {},
  title: 'Atomos 5" Accessory Kit Version II for Ninja V, Shinobi Monitors (#66) *USED*',
  descriptionHtml: '<p>Includes</p><ul><li>2x NP-F750 Battery</li><li>Fast Charger</li></ul>'
    + '<p>Condition</p><p>Tested and working.</p>',
};

describe('accessory Model and Type (incident #320)', () => {
  it('publishes the Atomos kit with Model from the store part number and Type from the title noun', () => {
    const result = preparePhotoSpecifics(atomos, schema('15200', kitTypes));
    expect(result.review).toEqual([]);
    expect(result.aspects).toMatchObject({
      Brand: ['Atomos'], MPN: ['ATOMACCKT4'], Model: ['ATOMACCKT4'], Type: ['Accessory Kit'],
    });
  });

  it('never reads a type from what the accessory fits or contains', () => {
    const facts = accessorySourceFacts({ ...atomos, title: 'Atomos Sun Hood for Ninja V Monitor (#1)' },
      [], schema('15200', kitTypes));
    expect(facts.Type).toBeUndefined();
    expect(preparePhotoSpecifics({ ...atomos, title: 'Atomos Shade for Ninja V Monitor' }, schema('15200', kitTypes))
      .review).toEqual(['Required by eBay: Type.']);
  });

  it('uses a labeled description row and blocks on conflicting rows', () => {
    const rows = ['Specifications', 'Model: AtomX 5 Accessory Kit', 'Type: Kit'];
    expect(accessorySourceFacts(atomos, rows, schema('15200', kitTypes)))
      .toEqual({ Model: ['AtomX 5 Accessory Kit'], Type: ['Kit'] });
    expect(accessorySourceFacts(atomos, ['Model: A1', 'Model: B2'], schema('15200', kitTypes)).Model).toBeUndefined();
  });

  it('chooses a free-text Type from the product noun and fails closed on ambiguity', () => {
    const free = schema('15200', rule('Type', true));
    expect(accessorySourceFacts(atomos, [], free).Type).toEqual(['Accessory Kit']);
    const two = schema('15200', rule('Type', true, ['Battery', 'Charger']));
    expect(accessorySourceFacts({ ...atomos, title: 'Atomos Battery Charger' }, [], two).Type).toBeUndefined();
  });

  it('never invents a Model without the -U part number convention or for camera and lens categories', () => {
    const s = schema('15200', kitTypes);
    expect(accessorySourceFacts({ ...atomos, sku: 'ATOMACCKT4', mpn: 'ATOMACCKT4' }, [], s).Model).toBeUndefined();
    expect(accessorySourceFacts({ ...atomos, mpn: 'OTHER1' }, [], s).Model).toBeUndefined();
    expect(accessorySourceFacts({ ...atomos, brand: null }, [], s).Model).toBeUndefined();
    for (const id of ['31388', '3323']) expect(accessorySourceFacts({ ...atomos, categoryId: id }, [], schema(id, kitTypes))).toEqual({});
    const listed = schema('15200', kitTypes);
    const selection = { ...listed, aspects: listed.aspects.map(r => r.name === 'Model' ? rule('Model', true, ['Ninja V']) : r) };
    expect(accessorySourceFacts(atomos, [], selection).Model).toBeUndefined();
  });
});
