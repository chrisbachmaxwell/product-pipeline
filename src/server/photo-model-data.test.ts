import { describe, expect, it } from 'vitest';
import { PHOTO_MODELS } from './photo-model-data.js';

const find = (mpn: string) => PHOTO_MODELS.find(row => row.mpns.includes(mpn))!;
const code = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/gu, '');

describe('reviewed photographic model data', () => {
  it('keeps a unique identity, manufacturer citation and valid UPC check digit for each record', () => {
    const ids = new Set<string>();
    const parts = new Set<string>();
    const codes = new Set<string>();
    for (const row of PHOTO_MODELS) {
      expect(ids.has(row.id)).toBe(false);
      ids.add(row.id);
      expect(row.mpns.length).toBeGreaterThan(0);
      expect(row.aliases.length).toBeGreaterThan(0);
      expect(row.categoryIds.length).toBeGreaterThan(0);
      expect(new URL(row.sources[0]).hostname).toBe({
        Sony: 'www.sony.jp', Nikon: 'www.nikonusa.com', Canon: 'www.usa.canon.com', Sigma: 'www.sigma-global.com',
      }[row.brand]);
      for (const source of row.sources) expect(new URL(source).protocol).toBe('https:');
      for (const mpn of row.mpns) {
        expect(parts.has(code(mpn)), mpn).toBe(false);
        parts.add(code(mpn));
      }
      for (const upc of row.upcs) {
        expect(upc).toMatch(/^\d{12}$/u);
        expect(codes.has(upc), upc).toBe(false);
        codes.add(upc);
        const sum = Array.from(upc).reduce((s, d, i) => s + Number(d) * (i % 2 ? 1 : 3), 0);
        expect(sum % 10, upc).toBe(0);
      }
    }
  });

  it('does not claim unit-specific facts even for a manufacturer kit', () => {
    for (const row of PHOTO_MODELS) {
      for (const [key, values] of Object.entries(row.aspects)) {
        expect(key).not.toMatch(/warranty|count|quantity|included|bundle|condition|price|stock|sku|serial|charger/iu);
        expect(values.every(value => value.trim() && value.length <= 65)).toBe(true);
      }
      if (row.kind === 'kit' || row.kind === 'body') {
        expect(row.aspects).not.toHaveProperty('Focal Length');
        expect(row.aspects).not.toHaveProperty('Maximum Aperture');
        expect(row.aspects).not.toHaveProperty('Optical Zoom');
      }
    }
    const body = find('ILCE-7M4');
    const kit = find('ILCE-7M4K');
    expect(body.kind).toBe('body');
    expect(kit.kind).toBe('kit');
    expect(kit.upcs).toContain('027242923584');
    expect(kit.aliases.some(name => name.includes('OSS II'))).toBe(false);
    const revisedKit = find('ILCE-7M4M');
    expect(revisedKit.upcs).toContain('027242934634');
    expect(revisedKit.aliases.every(name => name.includes('OSS II'))).toBe(true);
    expect(revisedKit.aspects).toEqual(body.aspects);
    expect(kit.aspects).toEqual(body.aspects);
    expect(find('NP-FZ100').aspects.Capacity).toEqual(['2280 mAh']);
    expect(find('NPBX1/M8').aspects.Voltage).toEqual(['3.6 V']);
    expect(find('4132C002').aspects['Chemical Composition']).toEqual(['Li-Ion']);
  });

  it('distinguishes the original RX100 V from VA, VII and the RX0 II', () => {
    const rx = find('DSCRX100M5/B');
    expect(rx.upcs).toContain('027242903371');
    expect(rx.aspects).toMatchObject({
      Series: ['Sony Cyber-shot'], 'Maximum Resolution': ['20.1 MP'], Color: ['Black'],
      'Maximum Aperture': ['f/1.8'], 'Screen Size': ['3 in'], 'Battery Type': ['Lithium-Ion'],
      'Optical Zoom': ['2.9x'], Features: expect.arrayContaining(['4K Video Recording']),
    });
    expect(find('DSC-RX100M5A').aspects.Model).not.toEqual(rx.aspects.Model);
    expect(find('DSC-RX100M7').aspects['Maximum Aperture']).toEqual(['f/2.8']);
    expect(find('DSC-RX0M2').aspects['Maximum Resolution']).toEqual(['15.3 MP']);
  });

  it('keeps the generation and mount-specific lens specs distinct', () => {
    expect(find('8014A002').aspects['Compatible Filter Size']).toEqual(['77 mm']);
    expect(find('5175B002').aspects['Compatible Filter Size']).toEqual(['82 mm']);
    expect(find('0570C002').aspects.Mount).toEqual(['Canon EF']);
    expect(find('4515C002').aspects.Mount).toEqual(['Canon RF']);
    expect(find('592965').aspects.Mount).toEqual(['Sony E']);
    expect(find('592969').aspects.Mount).toEqual(['Leica L']);
    expect(find('SEL2470GM').aspects.Model).not.toEqual(find('SEL2470GM2').aspects.Model);
  });
});
