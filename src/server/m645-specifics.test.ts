import { describe, expect, it } from 'vitest';
import type { EbayCategorySchema } from './filter-category-aspects.js';
import { createListingDefaultsReader } from './listing-defaults.js';
import { preparePhotoSpecifics, type PhotoInput } from './photo-specifics.js';

const film = { id: '15230', name: 'Film Cameras', path: 'Cameras & Photo > Film Cameras', leaf: true };
// The finder category ID is a fixture. Selection must use eBay's returned leaf.
const finder = { id: '9001', name: 'Viewfinders & Eyecups', path: 'Cameras & Photo > Viewfinders & Eyecups', leaf: true };
const schema = (categoryId: string, fields: Record<string, string[]>): EbayCategorySchema => ({
  categoryId, available: true,
  aspects: Object.entries(fields).map(([name, values]) => ({
    name, required: true, values, cardinality: 'SINGLE', mode: values.length ? 'SELECTION_ONLY' : 'FREE_TEXT',
  })),
});
const bodies = schema(film.id, { Brand: ['Mamiya'], Type: ['SLR', 'Medium Format'], Model: ['Mamiya M645 1000S', 'Mamiya M645'] });
const prisms = schema(finder.id, { Brand: ['Mamiya'], Type: ['Eyecup', 'Prism Viewfinder'], 'Compatible Brand': ['For Mamiya'] });
const listing = (sku: string, title: string, features: string[], category = film): PhotoInput => ({
  sku, variantSku: sku, title, brand: 'Mamiya', mpn: null, upc: null, existing: {},
  categoryId: category.id, categoryName: category.name,
  descriptionHtml: '<p><strong>Key Features</strong></p><ul><li>' + features.join('</li><li>') + '</li></ul>',
});
const camera = listing('M6451000S-U791', 'Mamiya M645 1000S Medium Format Camera W/ Prism Finder (#791) *USED*',
  ['6×4.5cm medium-format film frame', 'Accepts 120 or 220 roll film', 'Manual-focus single-lens reflex design']);
const kit = listing('211-145-U833', 'Mamiya M645 Body w/ Sekor 80mm f/2.8 Lens (#833) *USED*',
  ['6×4.5 medium-format film SLR', 'Uses 120 roll film']);
const prism = listing('M645PDPRISM-U', 'Mamiya M645 PD Prism Finder for M645, 1000S (#001) *USED*',
  ['Eye-level prism viewfinder', 'For Mamiya M645 and M645 1000S bodies'], finder);

describe('Mamiya M645 film cameras and separate finders', () => {
  it.each([
    { input: camera, rules: bodies, expected: { Model: ['Mamiya M645 1000S'], Type: ['SLR'] } },
    { input: kit, rules: bodies, expected: { Model: ['Mamiya M645'], Type: ['SLR'] } },
    { input: prism, rules: prisms, expected: { 'Compatible Brand': ['For Mamiya'], Type: ['Prism Viewfinder'] } },
  ])('keeps the correct subject and edition through a second draft review for $input.sku', async ({ input, rules, expected }) => {
    const read = createListingDefaultsReader({
      getSnapshot: async () => ({ rows: [] }) as never,
      searchCategories: async () => ({ categories: input === prism ? [film, finder] : [finder, film] }),
    });
    const defaults = await read({ title: input.title, productTags: [] });
    expect(defaults.categoryId).toBe(rules.categoryId);
    const first = preparePhotoSpecifics(input, rules);
    expect(first.review).toEqual([]);
    expect(first.aspects).toEqual({ Brand: ['Mamiya'], ...expected });
    expect(preparePhotoSpecifics({ ...input, existing: first.aspects }, rules))
      .toMatchObject({ review: [], additions: {}, aspects: first.aspects });
  });

  it('fills manufacturer-verified format and focus without claiming an included film insert', () => {
    const rules = schema(film.id, { Format: ['6x4.5', '6x7'], 'Focus Type': ['Manual', 'Auto'] });
    expect(preparePhotoSpecifics(kit, rules).aspects).toEqual({ Format: ['6x4.5'], 'Focus Type': ['Manual'] });
  });

  it('requires a matching suggestion and keeps a lens category from taking over a kit', async () => {
    const read = createListingDefaultsReader({
      getSnapshot: async () => ({ rows: [] }) as never,
      searchCategories: async () => ({ categories: [{ ...film, id: '3323', name: 'Lenses' }, { ...film, leaf: false }] }),
    });
    expect((await read({ title: kit.title.replace('Sekor', 'Sekor C'), productTags: [] })).categoryId).toBeNull();
  });

  it('requires explicit features and supports only the actual taxonomy options', () => {
    const onlySlr = schema(film.id, { Type: ['SLR'], Model: ['Mamiya M645'] });
    expect(preparePhotoSpecifics({ ...camera, descriptionHtml: camera.descriptionHtml!.replace('single-lens reflex design', 'camera') }, onlySlr).review).toEqual(['Required by eBay: Type, Model.']);
    expect(preparePhotoSpecifics({ ...kit, descriptionHtml: kit.descriptionHtml!.replace('Key Features', 'Condition') }, bodies)
      .review).toEqual(['Required by eBay: Type.']);
    expect(preparePhotoSpecifics({ ...kit, existing: { Type: ['Medium Format'] } }, bodies).aspects.Type).toEqual(['Medium Format']);
    expect(preparePhotoSpecifics({ ...camera, draftTitle: kit.title }, bodies).review).toContain('Check the draft Model against Shopify.');
  });

  it('does not infer finder compatibility from the manufacturer or included accessories', () => {
    for (const input of [
      { ...prism, descriptionHtml: prism.descriptionHtml!.replace('Key Features', 'Includes') },
      { ...prism, descriptionHtml: prism.descriptionHtml!.replace('For Mamiya', 'Not for Mamiya') },
      { ...prism, title: 'Mamiya Cover for M645 PD Prism Finder' },
      { ...prism, categoryName: 'Camera Bags' },
      { ...camera, categoryId: finder.id, categoryName: finder.name },
    ]) {
      expect(preparePhotoSpecifics(input, prisms).review).toEqual(['Required by eBay: Type, Compatible Brand.']);
    }
  });
});
