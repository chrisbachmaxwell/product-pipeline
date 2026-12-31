import { describe, expect, it, vi } from 'vitest';
import { prepareResearchedSpecifics } from './photo-research.js';
import type { PhotoInput } from './photo-specifics.js';
import type { CatalogProduct } from './ebay-product-research.js';
import type { EbayCategorySchema } from './filter-category-aspects.js';

const camera: PhotoInput = {
  title: 'Example XR8 Digital Camera (#123) *USED*', brand: 'Example', sku: 'XR8-B-U123',
  variantSku: 'XR8-B-U123', mpn: 'XR8-B', upc: '012345678905', categoryId: '31388',
  existing: {}, descriptionHtml: '<p>Includes</p><ul><li>USB cable</li></ul>',
};
const product: CatalogProduct = {
  categoryId: '31388', epid: '456789', title: 'Example XR8 Digital Camera', brand: 'Example',
  mpns: ['XR8-B'], gtins: ['0012345678905'], aspects: {
    Model: ['XR8'], Type: ['Compact'], 'Battery Type': ['Lithium-Ion'], 'Screen Size': ['3 in'],
    'Maximum Resolution': ['24 MP'], Features: ['Wi-Fi', 'Flash'], 'Charger Included': ['Yes'],
    'Shutter Count': ['0'], 'Manufacturer Warranty': ['1 year'], 'Price': ['599.00'], 'Color': ['Red'],
    'Compatible Brand': ['Does Not Apply'], Series: ['Unknown'],
  },
};
const schema: EbayCategorySchema = {
  categoryId: '31388', available: true,
  aspects: Object.keys(product.aspects).map(name => ({
    name, required: ['Type', 'Model'].includes(name), mode: name === 'Features' ? 'SELECTION_ONLY' : 'FREE_TEXT',
    values: name === 'Features' ? ['Wi-Fi'] : [], cardinality: name === 'Features' ? 'MULTI' : 'SINGLE',
  })),
};

describe('model research before a new draft is saved', () => {
  it('fills supported missing hardware fields and keeps manual, unit and blocked fields separate', async () => {
    const read = vi.fn(async () => product);
    const result = await prepareResearchedSpecifics({
      ...camera, existing: { 'Screen Size': ['3.2 in'] }, descriptionHtml: '<p>Color: Black</p>',
    }, schema, read);
    expect(read).toHaveBeenCalledExactlyOnceWith({ categoryId: '31388', gtin: '012345678905' });
    expect(result.aspects).toEqual({ Model: ['XR8'], Type: ['Compact'], 'Battery Type': ['Lithium-Ion'],
      'Screen Size': ['3.2 in'], 'Maximum Resolution': ['24 MP'], Features: ['Wi-Fi'], Color: ['Black'] });
    expect(result.review).toEqual([]);
    expect(result.notes[0]).toContain('eBay catalog product 456789');
  });

  it('searches by manufacturer part when there is no barcode and never transmits the used SKU', async () => {
    const read = vi.fn(async () => product);
    const found = await prepareResearchedSpecifics({ ...camera, upc: null }, schema, read);
    expect(read).toHaveBeenCalledExactlyOnceWith({ categoryId: '31388', mpn: 'XR8-B' });
    expect(found.aspects.Type).toEqual(['Compact']);
    expect(found.aspects).not.toHaveProperty('Charger Included');
    expect(found.aspects).not.toHaveProperty('Color');
  });

  it('does not query for a stale SKU, invalid barcode, raw unit identifier or unavailable category', async () => {
    const read = vi.fn(async () => product);
    for (const change of [
      { variantSku: 'OTHER' }, { upc: '012345678906' }, { mpn: camera.sku, upc: null },
      { brand: null }, { sku: 'XR8-B', variantSku: 'XR8-B', upc: null },
    ]) await prepareResearchedSpecifics({ ...camera, ...change }, schema, read);
    await prepareResearchedSpecifics(camera, null, read);
    expect(read).not.toHaveBeenCalled();
  });

  it('does not infer a match from an ambiguous generation, accessory, kit, changed draft, saved identifier or conflicting product', async () => {
    for (const change of [
      { title: 'Example XR80 Digital Camera' }, { title: 'Example Case for XR8 Digital Camera' },
      { title: 'Example XR8 Kit' }, { title: 'Example XR8 Camera Case' }, { title: 'Example XR8 w/ 18mm Lens' }, { title: 'Example XR8 Mark II Digital Camera' },
      { draftTitle: 'Example XR8 Pro' }, { existing: { MPN: ['XR9'] } },
    ]) {
      const result = await prepareResearchedSpecifics({ ...camera, ...change }, schema, async () => product);
      expect(result.aspects).not.toHaveProperty('Screen Size');
    }
    for (const change of [{ brand: 'Other' }, { categoryId: '3323' }, { mpns: ['XR8-C'] }, { gtins: ['013803325164'] },
      { title: 'Example XR8 II Camera' }, { aspects: { ...product.aspects, Model: ['XR8', 'XR9'] } }]) {
      const result = await prepareResearchedSpecifics(camera, schema, async () => ({ ...product, ...change }));
      expect(result.aspects).not.toHaveProperty('Screen Size');
      expect(result.review.join(' ')).toContain('Required by eBay');
    }
  });

  it('leaves a required gap visible if the catalog is unavailable or the taxonomy refuses a value', async () => {
    const rules: EbayCategorySchema = { ...schema, aspects: schema.aspects.map(rule => rule.name === 'Type'
      ? { ...rule, mode: 'SELECTION_ONLY', values: ['Mirrorless'] } : rule) };
    for (const read of [async () => product, async () => null, async () => { throw Error('secret'); }]) {
      const result = await prepareResearchedSpecifics(camera, rules, read);
      expect(result.review.join(' ')).toContain('Type');
      expect(result.aspects).not.toHaveProperty('Type');
      expect(JSON.stringify(result)).not.toContain('secret');
    }
  });
});
