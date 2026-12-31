import { describe, expect, it } from 'vitest';
import { preparePhotoSpecifics, type PhotoInput } from './photo-specifics.js';
import type { EbayCategorySchema } from './filter-category-aspects.js';

const choices: Record<string, string[]> = {
  Type: ['Telephoto', 'Wide Angle', 'Zoom', 'Standard', 'Macro'],
  Mount: ['Nikon F', 'Nikon Z', 'Sony E', 'Mamiya 645', 'Canon EF'],
  'Focus Type': ['Auto', 'Manual', 'Auto & Manual'],
};
const schema: EbayCategorySchema = {
  categoryId: '3323', available: true,
  aspects: ['Brand', 'Mount', 'Type', 'Focus Type', 'Maximum Aperture', 'Focal Length'].map(name => ({
    name, required: true, cardinality: 'SINGLE', values: choices[name] ?? [],
    mode: choices[name] ? 'SELECTION_ONLY' : 'FREE_TEXT',
  })),
};

function lens(title: string, features: string[], label = ''): PhotoInput {
  return {
    title, sku: 'TEST-U098', variantSku: 'TEST-U098', mpn: 'TEST', upc: null,
    brand: title.split(' ')[0], categoryId: schema.categoryId, existing: {},
    descriptionHtml: '<p>Autofocus works correctly. Zoom works correctly.</p>' + label
      + '<p>Includes</p><ul><li>Lens caps</li></ul><p>Key Features</p><ul>'
      + features.map(text => '<li>' + text + '</li>').join('') + '</ul>',
  };
}

describe('lens focus, mount and range evidence', () => {
  it.each([
    ['Sony FE 85mm f/1.8 Lens', 'Double linear motor autofocus', 'Telephoto'],
    ['Sony FE 85mm f/1.4 GM II Lens', 'Dual XD linear motors for autofocus', 'Telephoto'],
    ['Sony FE 16-35mm f2.8 GM II Lens', 'Four XD linear focus motors', 'Zoom'],
    ['Tamron 28-75mm f/2.8 Di III VXD G2 Lens for Sony FE', 'VXD linear motor autofocus drive', 'Zoom'],
  ])('recognizes the focus drive for %s and preserves it on review', (title, drive, type) => {
    const input = lens(title, [drive]);
    const result = preparePhotoSpecifics(input, schema);
    expect(result).toMatchObject({
      review: [], aspects: { Type: [type], 'Focus Type': ['Auto'], Mount: ['Sony E'] },
    });
    expect(preparePhotoSpecifics({ ...input, existing: result.aspects }, schema))
      .toMatchObject({ review: [], additions: {} });
  });

  it('uses the explicit Mamiya lens mount label and manual focus from specifications', () => {
    const input = lens('Mamiya Sekor 150mm f/4 Lens for M645', ['Manual focus'], '<p>Lens Mount: Mamiya 645</p>');
    expect(preparePhotoSpecifics(input, schema)).toMatchObject({
      review: [], aspects: { Type: ['Telephoto'], Mount: ['Mamiya 645'], 'Focus Type': ['Manual'] },
    });
    expect(preparePhotoSpecifics(lens('Mamiya Sekor 210mm f/4 Lens for M645',
      ['Mamiya M645 mount', 'Manual focus']), schema).aspects.Mount).toEqual(['Mamiya 645']);
  });

  it('separates the 645 angle of view from the 55mm lens focus mechanism', () => {
    const input = lens('Mamiya Sekor 55mm f/2.8 Lens for 645', ['Mamiya 645 mount', '55mm focal length']);
    expect(preparePhotoSpecifics(input, schema)).toMatchObject({
      review: ['Required by eBay: Focus Type.'], aspects: { Type: ['Wide Angle'], Mount: ['Mamiya 645'] },
    });
  });

  it('limits the photographed manual Sekor C edition to its exact unit and matching specifications', () => {
    const title = 'Mamiya Sekor 55mm f/2.8 Lens for 645 (#915) *USED*';
    const sku = 'MAM64555-U915';
    const photo = 'https://cdn.shopify.com/example/files/MAM64555-U915-006-2f1a9a980d65.png?v=1798745300';
    const rows = ['Mamiya 645 mount', '55mm focal length', 'f/2.8 maximum aperture'];
    const input = {
      ...lens(title, rows), sku, variantSku: sku, mpn: 'MAM64555', imageUrls: [photo],
      descriptionHtml: '<p>' + title + '</p><p>Lens Mount: Mamiya 645</p><p>Key Features</p>'
        + '<ul>' + rows.map(row => '<li>' + row + '</li>').join('') + '</ul>',
    };
    const result = preparePhotoSpecifics(input, schema);
    expect(result).toMatchObject({ review: [], aspects: { 'Focus Type': ['Manual'], Type: ['Wide Angle'] } });
    expect(preparePhotoSpecifics({ ...input, existing: result.aspects }, schema).review).toEqual([]);
    for (const change of [
      { variantSku: 'MAM64555-U914', sku: 'MAM64555-U914' }, { brand: 'Other' },
      { title: title.replace('#915', '#916') }, { mpn: 'OTHER' }, { draftTitle: title + ' AF' },
      { upc: '012345678905' }, { descriptionHtml: input.descriptionHtml.replace('55mm focal length', 'Unknown') },
      { existing: { Model: ['AF 55mm'] } },
      { imageUrls: [] }, { imageUrls: [photo.replace('-006-', '-001-')] },
      { imageUrls: [photo.replace('cdn.shopify.com', 'example.com')] },
      { imageUrls: [photo + '1'] },
    ]) {
      expect(preparePhotoSpecifics({ ...input, ...change }, schema).aspects['Focus Type']).toBeUndefined();
    }
    const auto = input.descriptionHtml.replace('</ul>', '<li>Autofocus</li></ul>');
    expect(preparePhotoSpecifics({ ...input, descriptionHtml: auto }, schema).additions).toEqual({});
  });

  it.each([
    ['A031E', '4960371004747', 'Tamron 28-200mm f/3.8-5.6 XR DI Lens for Canon EF', 'Canon EF', 'Auto'],
    ['AFA011N-700', '725211011033', 'Tamron SP 150-600mm f/5-6.3 Di VC USD Lens for Nikon', 'Nikon F', 'Auto & Manual'],
    ['258101', '085126258542', 'Sigma 105mm f/2.8 EX DG Macro Lens for Canon EF', 'Canon EF', 'Auto & Manual'],
  ])('requires a corroborated edition for %s', (mpn, upc, title, mount, focus) => {
    const sku = mpn + '-U098';
    const input = { ...lens(title + ' (#098) *USED*', []), mpn, upc, sku, variantSku: sku };
    const result = preparePhotoSpecifics(input, schema);
    expect(result).toMatchObject({ review: [], aspects: { Mount: [mount], 'Focus Type': [focus] } });
    expect(preparePhotoSpecifics({ ...input, existing: result.aspects }, schema)).toMatchObject({
      review: [], additions: {},
    });
    for (const change of [
      { brand: 'Other' }, { draftTitle: title + ' II' }, { mpn: 'OTHER' }, { upc: null },
      { variantSku: 'DIFFERENT' }, { existing: { Mount: ['Sony E'] } },
      { descriptionHtml: '<p>Lens Mount: Sony E</p>' },
      { descriptionHtml: '<p>Key Features</p><ul><li>Manual focus</li></ul>' },
    ]) {
      expect(preparePhotoSpecifics({ ...input, ...change }, schema).review.length).toBeGreaterThan(0);
    }
  });

  it('corroborates the reviewed Sony GM II optical range with units in the feature list', () => {
    const input = { ...lens('Sony FE 24-70 f/2.8 GM II Lens (#339) *USED*',
      ['24–70mm standard zoom range', 'Constant f/2.8 maximum aperture', 'Four XD linear motors for autofocus']),
      sku: 'SEL2470GM2-U339', mpn: 'SEL2470GM2', variantSku: 'SEL2470GM2-U339', upc: '027242923775' };
    expect(preparePhotoSpecifics(input, schema)).toMatchObject({
      review: [], aspects: { Type: ['Zoom'], Mount: ['Sony E'], 'Focal Length': ['24-70mm'] },
    });
    const other = input.descriptionHtml!.replace('24–70mm', '24–105mm');
    expect(preparePhotoSpecifics({ ...input, descriptionHtml: other }, schema).additions).toEqual({});
  });

  it('distinguishes the Nikon Micro lens by life-size reproduction', () => {
    const input = lens('Nikon AF-S 85mm f/3.5G ED Micro Lens', ['1:1 life-size maximum magnification']);
    expect(preparePhotoSpecifics(input, schema).aspects.Type).toEqual(['Macro']);
  });

  it('uses Tamron USD as focus evidence without guessing a mount from Nikon alone', () => {
    const input = lens('Tamron SP 150-600mm f/5-6.3 Di VC USD Lens for Nikon', ['150–600mm focal range']);
    expect(preparePhotoSpecifics(input, schema)).toMatchObject({
      review: ['Required by eBay: Mount.'], aspects: { 'Focus Type': ['Auto'] },
    });
  });

  it('rejects contradictions and ignores accessories, condition claims and unrelated motor text', () => {
    for (const row of ['Constant f/4 maximum aperture', '24–70mm standard zoom range', 'Manual focus']) {
      const result = preparePhotoSpecifics(lens('Sony FE 16-35mm f/2.8 GM II Lens',
        ['Four XD linear focus motors', row]), schema);
      expect(result.additions).toEqual({});
      expect(result.review.join(' ')).toContain('conflicting');
    }
    expect(preparePhotoSpecifics(lens('Sony FE 85mm f/1.8 Lens', ['Double linear motor autofocus'],
      '<p>Lens Mount: Nikon F</p>'), schema).additions).toEqual({});
    const unknown = lens('Example 85mm f/1.4 Lens',
      ['Four XD linear focus motors', 'Optional linear motor autofocus adapter'],
      '<p>Includes</p><li>Lens Mount: Nikon F</li>');
    expect(preparePhotoSpecifics(unknown, schema).review).toEqual(['Required by eBay: Mount, Focus Type.']);
  });
});
