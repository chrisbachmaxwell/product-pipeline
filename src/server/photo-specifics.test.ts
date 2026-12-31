import { describe, expect, it } from 'vitest';
import type { EbayCategorySchema } from './filter-category-aspects.js';
import { PHOTO_MODELS } from './photo-model-data.js';
import { checkedGtin, preparePhotoSpecifics, unitSpecifics, type PhotoInput } from './photo-specifics.js';

const camera: PhotoInput = {
  sku: 'DSCRX100M5B-U999', variantSku: 'DSCRX100M5B-U999', categoryId: '31388',
  title: 'Sony Cyber-Shot DSC-RX100 V Digital Camera (#999) *USED*',
  brand: 'Sony', mpn: 'DSCRX100M5B', upc: '27242903371', existing: {},
  descriptionHtml: '<p><strong>Includes</strong></p><ul><li>Battery</li><li>USB cable</li></ul>'
    + '<p><strong>Key Features</strong></p><p>Charger sold separately. Shutter count: Does not apply.</p>',
};
const fixture = (categoryId = '31388'): EbayCategorySchema => ({
  available: true, categoryId,
  aspects: ['Brand', 'Model', 'MPN', 'Type', 'Series', 'Features', 'Maximum Resolution', 'Screen Size',
    'Charger Included', 'Battery Type', 'Color', 'Optical Zoom', 'Mount', 'Maximum Aperture',
    'Manufacturer Warranty', 'Shutter Count', 'Bundled Items', 'Focal Length', 'Focus Type',
    'Compatible Filter Size', 'Chemistry', 'Capacity', 'Voltage'].map(name => ({
    name, required: name === 'Brand', usage: 'RECOMMENDED', mode: 'FREE_TEXT',
    cardinality: name === 'Features' ? 'MULTI' : 'SINGLE', values: [],
  })),
});
function gear(mpn: string, title: string, categoryId: string, brand: string): PhotoInput {
  return { ...camera, mpn, title, categoryId, brand, sku: mpn + '-U001', variantSku: mpn + '-U001',
    upc: null, descriptionHtml: null };
}
const prepare = (input: PhotoInput) => preparePhotoSpecifics(input, fixture(input.categoryId));

describe('manufacturer and unit evidence', () => {
  it('fills verified required and recommended specifics for the original RX100 V, with a dropped leading zero', () => {
    const result = prepare(camera);
    expect(result.review).toEqual([]);
    expect(result.modelId).toBe('dsc-rx100m5');
    expect(result.aspects).toMatchObject({
      Brand: ['Sony'], MPN: ['DSCRX100M5B'], Series: ['Sony Cyber-shot'], Color: ['Black'],
      'Maximum Aperture': ['f/1.8'], 'Battery Type': ['Lithium-Ion'],
      'Maximum Resolution': ['20.1 MP'], 'Screen Size': ['3 in'], Features: expect.arrayContaining(['Wi-Fi']),
    });
    for (const name of ['Manufacturer Warranty', 'Charger Included', 'Shutter Count', 'Bundled Items']) {
      expect(result.aspects).not.toHaveProperty(name);
    }
    expect(checkedGtin(camera.upc)).toEqual(checkedGtin('027242903371'));
    expect(checkedGtin('027242903372')).toBeNull();
  });

  it('chooses eBay values for equivalent units and chemistry, with no inference from a detached charger mention', () => {
    const base = fixture();
    const rules = [
      { name: 'Battery Type', values: ['Li-Ion', 'NiMH'] },
      { name: 'Screen Size', values: ['3.0 in', '3.2 in'] },
      { name: 'Max Resolution', values: ['20.1MP', '20.2MP'] },
    ].map(r => ({ ...r, required: false, mode: 'SELECTION_ONLY' as const, cardinality: 'SINGLE' as const }));
    const result = preparePhotoSpecifics(camera, { ...base, aspects: rules });
    expect(result.aspects).toEqual({ 'Battery Type': ['Li-Ion'], 'Screen Size': ['3.0 in'], 'Max Resolution': ['20.1MP'] });
    const other = unitSpecifics({ ...camera, descriptionHtml: '<p>Includes</p><ul><li>Battery</li></ul><p>Sold separately</p><ul><li>Charger</li></ul>' });
    expect(other.facts).not.toHaveProperty('Charger Included');
  });

  it('keeps operator specifics verbatim, honors explicit unit facts and never copies model package defaults', () => {
    const existing = { color: ['Custom finish'], Features: ['Touch Screen'], 'Custom Note': ['Sample'] };
    const record = { ...camera, existing, descriptionHtml: '<p>Includes</p><ul><li>Travel charger</li></ul>'
      + '<p>Shutter Count: 1,254</p><p>Color: White</p>' };
    const models = PHOTO_MODELS.map(m => ({ ...m, aspects: { ...m.aspects, 'Manufacturer Warranty': ['3 months'],
      'Charger Included': ['No'], 'Bundled Items': ['Original box'], 'Shutter Count': ['0'] } }));
    const result = preparePhotoSpecifics(record, fixture(), models);
    expect(result.review).toEqual([]);
    expect(result.aspects).toMatchObject({ ...existing, 'Charger Included': ['Yes'], 'Shutter Count': ['1254'] });
    expect(result.aspects).not.toHaveProperty('Color');
    expect(result.aspects).not.toHaveProperty('Manufacturer Warranty');
    expect(result.aspects).not.toHaveProperty('Bundled Items');
    expect(prepare({ ...record, existing: {} }).aspects.Color).toEqual(['White']);
    expect(unitSpecifics({ ...record, title: 'No charger' }).review.length).toBeGreaterThan(0);
  });

  it.each([
    ['ILCE-7M4/B', 'Sony Alpha a7 IV Mirrorless Camera Body', 'ilce-7m4'],
    ['ILCE-7M4KB-OB', 'Sony Alpha a7 IV with FE 28-70mm f3.5-5.6 OSS Lens Kit *DISPLAY*', 'ilce-7m4k'],
    ['ILCE-7M4M', 'Sony Alpha a7 IV with FE 28-70mm OSS II Lens Kit', 'ilce-7m4m'],
    ['DSC-RX100M5A', 'Sony RX100 VA Digital Camera', 'dsc-rx100m5a'],
    ['DSC-RX100M7', 'Sony RX100 VII Digital Camera', 'dsc-rx100m7'],
  ])('separates body, kit, kit version and compact generation for %s', (mpn, title, id) => {
    const result = prepare(gear(mpn, title, '31388', 'Sony'));
    expect(result.modelId).toBe(id);
    expect(result.aspects.Model).toBeDefined();
    for (const name of ['Focal Length', 'Mount', 'Charger Included', 'Bundled Items']) expect(result.aspects).not.toHaveProperty(name);
  });

  it.each([
    ['8014A002', 'Canon EF 24-70mm f/2.8L USM Lens', 'Canon EF', '77 mm'],
    ['5175B002', 'Canon EF 24-70mm f/2.8L II USM Lens', 'Canon EF', '82 mm'],
    ['4515C002', 'Canon RF 50mm f/1.8 STM Lens', 'Canon RF', '43 mm'],
    ['0570C002', 'Canon EF 50mm f/1.8 STM Lens', 'Canon EF', '49 mm'],
    ['592965', 'Sigma 28-70mm f/2.8 DG DN Contemporary Lens for Sony FE', 'Sony E', '67 mm'],
    ['592969', 'Sigma 28-70mm f/2.8 DG DN Contemporary for L-Mount', 'Leica L', '67 mm'],
  ])('uses the exact lens generation and mount for %s', (mpn, title, mount, filter) => {
    const result = prepare(gear(mpn, title, '3323', title.split(' ')[0]!));
    expect(result.review).toEqual([]);
    expect(result.aspects).toMatchObject({ Mount: [mount], 'Compatible Filter Size': [filter] });
  });

  it.each([
    {
      sku: '3792C002-U937', upc: '013803325164', title: 'Canon RF 70-200mm f/2.8L IS USM Lens (#937) *USED*',
      model: 'RF 70-200mm f/2.8L IS USM', mount: 'Canon RF', aperture: 'f/2.8', filter: '77 mm',
    },
    {
      sku: '1258B002-U963', upc: '013803064568', title: 'Canon EF 70-200mm f4L IS USM Lens (#963) *USED*',
      model: 'EF 70-200mm f/4L IS USM', mount: 'Canon EF', aperture: 'f/4', filter: '67 mm',
    },
  ])('verifies the original Canon 70-200mm $sku by both retail identifiers', ({ sku, upc, title, model, mount, aperture, filter }) => {
    const mpn = sku.split('-')[0];
    const input = { ...gear(mpn, title, '3323', 'Canon'), sku, variantSku: sku, upc };
    const result = prepare(input);
    expect(result.review).toEqual([]);
    expect(result.modelId).toBe('canon-' + mpn.toLowerCase());
    expect(result.aspects).toMatchObject({
      Model: [model], MPN: [mpn], Mount: [mount], 'Focal Length': ['70-200mm'], 'Maximum Aperture': [aperture],
      Type: ['Zoom'], 'Focus Type': ['Auto & Manual'], 'Compatible Filter Size': [filter],
    });
    expect(prepare({ ...input, existing: result.aspects })).toMatchObject({ review: [], additions: {} });
  });

  it('uses a verified battery part, without camera or retail package attributes', () => {
    const result = prepare(gear('4132C002', 'Canon LP-E6NH Battery', '43440', 'Canon'));
    expect(result.aspects).toMatchObject({ Model: ['LP-E6NH'], Chemistry: ['Li-Ion'] });
    expect(result.aspects).not.toHaveProperty('Series');
    expect(result.aspects).not.toHaveProperty('Charger Included');
  });

  it.each([
    { ...camera, title: 'Sony RX100 VA Digital Camera' },
    { ...camera, draftTitle: 'Sony RX100 VII' },
    { ...camera, brand: 'Nikon' }, { ...camera, categoryId: '3323' }, { ...camera, variantSku: 'OTHER' },
    { ...camera, existing: { Model: ['Sony RX100 VII'] } }, { ...camera, mpn: 'DSC-RX100M7' },
    { ...camera, upc: '027242918511' }, { ...camera, upc: '027242903372' },
    gear('DSC-RX100', 'Sony RX100 M7 Camera', '31388', 'Sony'),
    gear('SEL2470GM', 'Sony FE 24-70mm f/2.8 GM II Lens', '3323', 'Sony'),
    gear('3792C002', 'Canon RF70-200mm F2.8 L IS USM Z Lens', '3323', 'Canon'),
    { ...gear('3792C002', 'Canon RF 70-200mm f/2.8L IS USM Lens', '3323', 'Canon'),
      draftTitle: 'Canon RF 70-200mm f/2.8L IS USM Z Lens', upc: '013803325164' },
    gear('1258B002', 'Canon EF 70-200mm f/4L IS II USM Lens', '3323', 'Canon'),
    gear('1258B002', 'Canon EF 70-200mm f/4L IS USM II Lens', '3323', 'Canon'),
    gear('1258B002', 'Canon EF 70-200mm f/4L USM Lens', '3323', 'Canon'),
    gear('3792C002', 'Canon EF 70-200mm f/2.8L IS USM Lens', '3323', 'Canon'),
    { ...gear('1258B002', 'Canon EF 70-200mm f/4L IS USM Lens', '3323', 'Canon'), upc: '013803325164' },
    gear('4147C002', 'Canon EOS R5 C Cinema Camera Body', '31388', 'Canon'),
    gear('4147C002', 'Canon EOS R5 Mark 2 Mirrorless Camera Body', '31388', 'Canon'),
    gear('592965', 'Sigma 28-70mm f/2.8 DG DN Contemporary for L-Mount', '3323', 'Sigma'),
    gear('ILCE-7M4', 'Sony a7 IV Camera Lens Kit', '31388', 'Sony'),
    gear('NP-FZ100', 'Sony Charger for NP-FZ100', '43440', 'Sony'),
  ])('stops conflicting evidence ($sku, $title)', input => {
    const result = prepare(input);
    expect(result.review.length).toBeGreaterThan(0);
    expect(result.modelId).toBeNull();
    expect(result.additions).toEqual({});
  });

  it('leaves unfamiliar models and unverified features alone, even if a marketing paragraph mentions them', () => {
    const result = prepare({ ...gear('UNKNOWN', 'Sony Pocket Digital Camera', '31388', 'Sony'),
      descriptionHtml: '<p>Works with Wi-Fi battery grip and optional charger.</p>' });
    expect(result.notes.length).toBeGreaterThan(0);
    expect(Object.keys(result.aspects).sort()).toEqual(['Brand', 'MPN']);
    expect(preparePhotoSpecifics(camera, null).review.length).toBeGreaterThan(0);
  });
});
