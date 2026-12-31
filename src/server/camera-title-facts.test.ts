import { describe, expect, it } from 'vitest';
import { cameraTitleFacts } from './camera-title-facts.js';
import type { EbayCategorySchema } from './filter-category-aspects.js';

function schema(categoryId: string, types?: string[], models?: string[]): EbayCategorySchema {
  return { available: true, categoryId, aspects: [
    { name: 'Type', mode: types ? 'SELECTION_ONLY' : 'FREE_TEXT', values: types ?? [], required: true, cardinality: 'SINGLE' },
    { name: 'Model', mode: models ? 'SELECTION_ONLY' : 'FREE_TEXT', values: models ?? [], required: true, cardinality: 'SINGLE' },
  ] };
}

describe('camera title facts outside the reviewed catalog', () => {
  it.each([
    ['Canon EOS C100 Mark II Cinema Camera Body (#389) *USED*', 'EOS C100 Mark II'],
    ['Canon EOS C200 4K Cinema Camera Body (#013) *USED*', 'EOS C200'],
  ])('keeps the Cinema EOS generation and omits resolution and unit details for %s', (title, model) => {
    expect(cameraTitleFacts(title, '11724', schema('11724'), 'Canon'))
      .toEqual({ Model: [model], Type: ['Cinema Camera'] });
    const options = schema('11724', ['Handheld', 'Professional'], ['Canon ' + model]);
    expect(cameraTitleFacts(title, '11724', options, 'Canon'))
      .toEqual({ Model: ['Canon ' + model], Type: ['Professional'] });
    expect(cameraTitleFacts(title, '31388', schema('31388', ['Professional', 'Cinema Camera']), 'Canon'))
      .toEqual({ Model: [model], Type: ['Cinema Camera'] });
  });

  it('does not choose a neighboring edition or an unsupported category type', () => {
    const title = 'Canon EOS C100 Mark II Cinema Camera Body';
    expect(cameraTitleFacts(title, '11724', schema('11724', ['Handheld'], ['Canon EOS C100']), 'Canon')).toEqual({});
    expect(cameraTitleFacts('Canon EOS C300 Cinema Camera Body', '11724', schema('11724', ['Professional']), 'Canon'))
      .toEqual({ Model: ['EOS C300'] });
  });

  it.each([
    ['Nikon D3100 DSLR w/ Nikkor 18-55mm f/3.5-5.6 DX VR Lens (#668) *USED*', 'Nikon', '31388', 'D3100', 'Digital SLR'],
    ['Canon EOS 7D Mark II Digital SLR Camera Body with EF-S 18-55mm Lens', 'Canon', '31388', 'EOS 7D Mark II', 'Digital SLR'],
    ['Nikon Z8 Mirrorless Camera Body', 'Nikon', '31388', 'Z8', 'Mirrorless Interchangeable Lens'],
    ['Nikon F3 35mm Film SLR Camera', 'Nikon', '15230', 'F3', 'SLR'],
  ])('reads just the body designation in %s', (title, maker, category, model, type) => {
    expect(cameraTitleFacts(title, category, schema(category), maker)).toEqual({ Model: [model], Type: [type] });
  });

  it.each([
    'Canon DSLR Camera (#457) *USED*',
    'Canon 4K Cinema Camera Body',
    'Canon 24MP Digital Camera',
    'Canon Camera Body with 18-55mm Lens Kit',
    'Canon EOS C100 / C200 Cinema Camera',
    'Canon EOS C100 Mark II Cinema Camera + Canon EOS C200 Cinema Camera',
    'Canon Camera Cage for EOS C100 Mark II',
    'Canon EOS C200 Cinema Camera Body Grip',
    'Canon EOS C200 Cinema Camera (C100)',
    'Canon EOS C200 DSLR Mirrorless Camera',
    'Nikon D3100 DSLR',
  ])('does not turn unrelated or conflicting evidence into a model for %s', title => {
    expect(cameraTitleFacts(title, '31388', schema('31388'), 'Canon')).not.toHaveProperty('Model');
  });

  it('requires camera category rules and brand corroboration for model extraction', () => {
    const title = 'Nikon D3100 DSLR Camera';
    expect(cameraTitleFacts(title, '3323', schema('3323'), 'Nikon')).toEqual({});
    expect(cameraTitleFacts(title, '31388', schema('11724'), 'Nikon')).toEqual({});
    expect(cameraTitleFacts(title, '31388', null, 'Nikon')).toEqual({});
    expect(cameraTitleFacts(title, '31388', schema('31388'), null)).toEqual({ Type: ['Digital SLR'] });
  });
});
