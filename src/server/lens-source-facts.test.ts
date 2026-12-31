import { describe, expect, it } from 'vitest';
import type { EbayCategorySchema } from './filter-category-aspects.js';
import { preparePhotoSpecifics, type PhotoInput } from './photo-specifics.js';

const options: Record<string, string[]> = {
  Mount: ['Nikon F', 'Nikon Z', 'Canon EF', 'Canon RF', 'Canon EF-S', 'Sony E', 'Fujifilm X'],
  Type: ['Telephoto', 'Macro', 'Zoom', 'Standard', 'Wide Angle'],
  'Focus Type': ['Auto', 'Manual', 'Auto & Manual'],
};
const schema: EbayCategorySchema = {
  categoryId: '3323', available: true,
  aspects: ['Brand', 'Type', 'Mount', 'Focal Length', 'Maximum Aperture', 'Focus Type'].map(name => ({
    name, cardinality: 'SINGLE', required: true, values: options[name] ?? [],
    mode: options[name] ? 'SELECTION_ONLY' : 'FREE_TEXT',
  })),
};

function lens(title: string, features: string[] = [], extra: Partial<PhotoInput> = {}): PhotoInput {
  return {
    sku: 'TEST-U001', mpn: 'TEST', brand: title.split(' ')[0]!, categoryId: '3323', title,
    upc: null, existing: {}, descriptionHtml: '<p>Autofocus works correctly. Zoom works correctly.</p>'
      + '<p><strong>Key Features</strong></p><ul>' + features.map(s => '<li>' + s + '</li>').join('') + '</ul>',
    ...extra,
  };
}

describe('lens draft evidence for unfamiliar models', () => {
  it.each([
    ['Canon EF 50mm f/1.8 II Lens', ['DC-motor autofocus'], 'Standard', 'Canon EF', 'f/1.8'],
    ['Nikon 18-300mm f/3.5-5.6G ED AF-S DX VR Nikkor Lens', ['Maximum aperture: f/3.5-5.6'], 'Zoom', 'Nikon F', 'f/3.5'],
    ['Nikon 60mm f/2.8G ED AF-S Micro-Nikkor Lens', ['f/2.8 maximum aperture; f/32 minimum'], 'Macro', 'Nikon F', 'f/2.8'],
    ['Nikon 85mm f/1.8G AF-S Nikkor Lens', ['Nikon F mount; FX-format coverage'], 'Telephoto', 'Nikon F', 'f/1.8'],
    ['Nikon AF-S DX Nikkor 18–105mm f/3.5-5.6 G ED VR APS-C Lens', ['f/3.5–5.6 maximum aperture'], 'Zoom', 'Nikon F', 'f/3.5'],
    ['Tamron SP 200-500mm f/5-6.3 DI IF LD AF Lens for Nikon', ['Nikon F-mount autofocus zoom; full-frame coverage'], 'Zoom', 'Nikon F', 'f/5'],
    ['Sigma ART 35mm f/1.4 DG Lens for Nikon F', ['HSM ultrasonic autofocus motor'], 'Wide Angle', 'Nikon F', 'f/1.4'],
    ['Sigma ART 135mm DG Lens for Nikon F', ['Hyper Sonic Motor autofocus', 'f/1.8 maximum aperture'], 'Telephoto', 'Nikon F', 'f/1.8'],
    ['Fujifilm XF 18-55mm f/2.8-4', ['Autofocus'], 'Zoom', 'Fujifilm X', 'f/2.8'],
  ] as const)('uses supported fields for %s and preserves them on review', (title, features, type, mount, aperture) => {
    const input = lens(title, [...features]);
    const result = preparePhotoSpecifics(input, schema);
    expect(result.review).toEqual([]);
    expect(result.aspects).toMatchObject({
      Type: [type], Mount: [mount], 'Maximum Aperture': [aperture], 'Focus Type': ['Auto'],
    });
    expect(preparePhotoSpecifics({ ...input, existing: result.aspects }, schema))
      .toMatchObject({ review: [], additions: {}, aspects: result.aspects });
  });

  it('distinguishes the Nikon F edition by its verified barcode and matching title, never DX alone', () => {
    const input = lens('Sigma 30mm f/1.4 DC HSM Lens for Nikon DX', ['Autofocus'], {
      mpn: '302972', sku: '302972-U001', upc: '0085126300555',
    });
    const exact = preparePhotoSpecifics(input, schema);
    expect(exact.review).toEqual([]);
    expect(exact.aspects).toMatchObject({ Type: ['Standard'], Mount: ['Nikon F'], 'Focus Type': ['Auto'] });
    for (const change of [{ upc: null }, { upc: '085126301552' }, { title: 'Sigma Art 30mm f/1.4 DC HSM Lens for Nikon DX' },
      { title: input.title + ' Contemporary' }, { descriptionHtml: '<p>Key Features</p><li>Lens mount: Canon EF</li>' }]) {
      const result = preparePhotoSpecifics({ ...input, ...change }, schema);
      expect(result.review.length).toBeGreaterThan(0);
      expect(result.additions).toEqual({});
    }
    expect(preparePhotoSpecifics(lens('Sigma 40mm f/1.4 Lens for Nikon DX'), schema).aspects.Mount).toBeUndefined();
  });

  it('compares equivalent f-stops numerically', () => {
    const input = lens('Nikon AF-S 24–120mm f/4.0G Lens', ['Maximum aperture: f/4']);
    expect(preparePhotoSpecifics(input, schema)).toMatchObject({ review: [], aspects: { 'Maximum Aperture': ['f/4'] } });
  });

  it('rejects conflicting mounts, apertures, subjects and focus evidence before saving new facts', () => {
    const title = 'Nikon AF-S 24-70mm f/2.8 Lens';
    for (const input of [
      lens(title, ['Canon EF mount']), lens(title + ' for Nikon Z'), lens(title, ['Maximum aperture: f/4']),
      lens(title, ['Manual focus']), lens(title, [], { draftTitle: 'Nikon Z 24-70mm f/4 Lens' }),
      lens('Nikon AF-S 24-70mm f/2.8 + 85mm f/1.8 Lens'),
    ]) {
      const result = preparePhotoSpecifics(input, schema);
      expect(result.review.length).toBeGreaterThan(0);
      expect(result.additions).toEqual({});
    }
  });

  it('ignores boilerplate, optional accessories, minimum stops and text outside Key Features', () => {
    const base = lens('Canon EF 50mm Lens', ['Optional autofocus adapter', 'Minimum aperture f/22', 'No autofocus']);
    const input = { ...base, descriptionHtml: base.descriptionHtml + '<p>Product Overview</p><p>f/1.8 maximum aperture</p><p>Autofocus</p>' };
    const result = preparePhotoSpecifics(input, schema);
    expect(result.review).toEqual(['Required by eBay: Maximum Aperture, Focus Type.']);
    expect(result.aspects.Type).toEqual(['Standard']);
    expect(result.aspects['Maximum Aperture']).toBeUndefined();
    expect(result.aspects['Focus Type']).toBeUndefined();
  });

  it('respects saved operator values and does not manufacture a selection missing from the category', () => {
    const input = lens('Canon EF-S 17-55mm f/2.8 IS USM Lens', [], { existing: { Type: ['Wide Angle'] } });
    const alternate = { ...schema, aspects: schema.aspects.map(r => r.name === 'Mount' ? { ...r, values: ['Canon EF'] } : r) };
    const result = preparePhotoSpecifics(input, alternate);
    expect(result.review).toEqual(['Required by eBay: Mount.']);
    expect(result.aspects.Type).toEqual(['Wide Angle']);
    expect(result.aspects.Mount).toBeUndefined();
  });

  it.each(['Canon EF 50mm Lens Hood', 'Canon EF 50mm Lens Adapter', 'Canon DSLR Camera with EF 50mm f/1.8 Lens'])(
    'does not apply lens defaults to %s', title => {
      expect(preparePhotoSpecifics(lens(title, ['Autofocus']), schema).aspects).toEqual({ Brand: ['Canon'] });
    });
});
