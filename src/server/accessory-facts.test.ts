import { describe, expect, it, vi } from 'vitest';
import type { EbayCategorySchema } from './filter-category-aspects.js';
import { createListingDefaultsReader } from './listing-defaults.js';
import { preparePhotoSpecifics, type PhotoInput } from './photo-specifics.js';
import { prepareResearchedSpecifics } from './photo-research.js';
import { ATOMOS_KIT_CONFLICT } from './accessory-facts.js';

function schema(categoryId: string, name = 'Type', values: string[] = []): EbayCategorySchema {
  return { categoryId, available: true, aspects: [
    { name, values, required: true, mode: values.length ? 'SELECTION_ONLY' : 'FREE_TEXT', cardinality: 'SINGLE' },
  ] };
}
function unit(title: string, mpn: string, upc: string, categoryId: string): PhotoInput {
  const sku = mpn + '-UT01';
  return { title: title + ' (#T01) *USED*', brand: title.split(' ')[0], sku, variantSku: sku,
    mpn, upc, categoryId, existing: {}, descriptionHtml: null };
}

describe('accessory draft preparation', () => {
  const trigger = unit('Canon ST-E3-RT Speedlite Transmitter', '5743B002', '13803142488', '30086');
  const monitor = unit('Atomos Ninja V 5" Recording Monitor', 'ATOMNJAV01', '814164021173', '21517');
  const mic = unit('DJI Mic Mini 1-Person Wireless Microphone System', 'CP.RN.00000432.02', '190021116535', '83857');
  it.each([
    [unit('Canon EF-EOS R Mount Adapter', '2971C002', '013803304886', '30059'), 'Type', 'Lens Adapters'],
    [unit('Canon Extension Tube EF12 II', '9198A001', '013803035599', '30059'), 'Type', 'Extension Tubes'],
    [trigger, 'Type', 'Radio'],
    [trigger, 'Type', 'Triggering Devices'],
    [mic, 'Form Factor', 'Lavalier/Lapel'],
    [{ ...mic, categoryId: '29946' }, 'Form Factor', 'Clip-On'],
    [monitor, 'Model', 'Ninja V'],
    [monitor, 'Type', 'Video Monitor'],
    [{ ...monitor, categoryId: '21168' }, 'Type', 'Video Recorder'],
  ] as const)('validates the actual category wording and survives draft save for %o', async (input, name, value) => {
    const leaf = schema(input.categoryId, name, ['Unrelated', value]);
    const result = await prepareResearchedSpecifics(input, leaf, async () => null);
    expect(result).toMatchObject({ review: [], aspects: { [name]: [value] } });
    expect(preparePhotoSpecifics({ ...input, existing: result.aspects, draftTitle: input.title }, leaf))
      .toMatchObject({ review: [], additions: {} });
  });

  it('holds the conflicting kit before research even when a draft has required values', async () => {
    const read = vi.fn(async () => null);
    const kit = unit('Atomos Ninja V 5" Recording Monitor', 'ATOMACCKT4', '814164022903', '21517');
    const result = await prepareResearchedSpecifics({ ...kit, existing: { Type: ['Video Monitor'] } },
      schema('21517', 'Model'), read);
    expect(result.review[0]).toBe(ATOMOS_KIT_CONFLICT);
    expect(result.additions).toEqual({});
    expect(read).not.toHaveBeenCalled();
  });

  it('requires matching version, identity, category and permitted choices', () => {
    for (const change of [
      { brand: 'Other' }, { upc: mic.upc }, { mpn: '5743B012' }, { variantSku: 'changed' },
      { title: trigger.title + ' V2' }, { title: 'Case for ' + trigger.title },
      { draftTitle: 'Canon ST-E3-RT Speedlite Transmitter V2' }, { existing: { UPC: ['190021116535'] } },
    ]) {
      expect(preparePhotoSpecifics({ ...trigger, ...change }, schema('30086')).review.length).toBeGreaterThan(0);
    }
    expect(preparePhotoSpecifics(trigger, schema('30086', 'Type', ['Flash'])).review).toContain('Required by eBay: Type.');
    expect(preparePhotoSpecifics({ ...trigger, categoryId: '48515' }, schema('48515')).review[0]).toContain('category');
    expect(preparePhotoSpecifics({ ...trigger, existing: { Type: ['Radio'] } }, schema('30086')).aspects.Type).toEqual(['Radio']);
  });

  it('uses an appropriate eBay suggestion instead of a compatible flash or a parent category', async () => {
    const read = createListingDefaultsReader({
      getSnapshot: async () => { throw new Error('offline'); },
      searchCategories: async () => ({ categories: [
        { id: '48515', name: 'Flashes', leaf: true },
        { id: '30086', name: 'Slaves & Trigger Systems', leaf: true },
      ] }) as never,
    });
    expect((await read({ title: trigger.title, productTags: [] })).categoryId).toBe('30086');
  });

  it('researches a different microphone when only its form factor is missing', async () => {
    const input = unit('Example TX88 Microphone', 'TX88', '012345678905', '83857');
    const result = await prepareResearchedSpecifics(input, schema('83857', 'Form Factor', ['Handheld']), async () => ({
      categoryId: '83857', brand: 'Example', title: 'Example TX88 Microphone', epid: '456789',
      gtins: ['012345678905'], mpns: ['TX88'], aspects: { Model: ['TX88'], 'Form Factor': ['Handheld'] },
    }));
    expect(result).toMatchObject({ review: [], aspects: { 'Form Factor': ['Handheld'] } });
  });

  it('retries a bad category suggestion once and ignores a non-leaf match', async () => {
    const searchCategories = vi.fn(async (query: unknown) => ({ categories: [
      { id: '30059', name: 'Lens Adapters, Mounts & Tubes', path: '', leaf: query === 'Canon extension tube' },
    ] }));
    const read = createListingDefaultsReader({
      getSnapshot: async () => { throw new Error('offline'); }, searchCategories,
    });
    expect((await read({ title: 'Canon Extension Tube EF12 II', productTags: [] })).categoryId).toBe('30059');
    expect(searchCategories).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Vivitar Auto Teleconverter 2x-1 for Pentax M42', 'VIV2X-1', '', '80390', 'M42 screw mount', 'Teleconverter'],
    ['Sigma USB Dock for Canon Lenses', '878101', '85126878542', '162480',
      'Updates lens firmware using Sigma Optimization Pro', 'Cradles/Docks'],
    ['Nikon F bellows focusing attachment III', 'FBA-3', '', '30059',
      'Bellows focusing attachment for Nikon F cameras', 'Bellows'],
  ])('uses structured evidence and ignores box contents for %s', (title, part, code, id, feature, type) => {
    const input = { ...unit(title, part, code, id), upc: code || null };
    const descriptionHtml = '<p>Key Features</p><ul><li>' + feature + '</li></ul>';
    const leaf = schema(id, 'Type', [type]);
    expect(preparePhotoSpecifics({ ...input, descriptionHtml }, leaf)).toMatchObject({ aspects: { Type: [type] }, review: [] });
    expect(preparePhotoSpecifics({ ...input, descriptionHtml: descriptionHtml.replace('Key Features', 'Includes') },
      leaf).review).toContain('Required by eBay: Type.');
  });

  it('accepts the omitted mm on the verified Sony edition', () => {
    const input = unit('Sony FE 24-70 f/2.8 GM II Lens', 'SEL2470GM2', '027242923775', '3323');
    expect(preparePhotoSpecifics(input, schema('3323'))).toMatchObject({ review: [], aspects: { Type: ['Zoom'] } });
  });
});
