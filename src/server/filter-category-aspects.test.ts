import { describe, expect, it, vi } from 'vitest';
import { filterCategoryAspects, type EbayCategorySchema } from './filter-category-aspects.js';
import {
  createEbayCategoryAspectsReader, createEbayCategorySchemaReader, parseEbayCategorySchema,
} from './ebay-category-aspects.js';

const categoryId = '31388';
const aspect = (name: string, options: string[] = [], constraints: Record<string, unknown> = {}) => ({
  localizedAspectName: name,
  aspectConstraint: {
    aspectMode: options.length ? 'SELECTION_ONLY' : 'FREE_TEXT', itemToAspectCardinality: 'SINGLE',
    aspectDataType: 'STRING', aspectRequired: false, aspectUsage: 'RECOMMENDED',
    aspectEnabledForVariations: false, ...constraints,
  },
  aspectValues: options.map(localizedValue => ({ localizedValue })),
});
const dependent = (name: string, value: string, control: string, allowed: string[]) => ({
  ...aspect(name, [value]),
  aspectValues: [{ localizedValue: value, valueConstraints: [{
    applicableForLocalizedAspectName: control, applicableForLocalizedAspectValues: allowed,
  }] }],
});
const fixture = {
  aspects: [
    dependent('Battery Type', 'Lithium-Ion', 'Series', ['Sony Cyber-shot']),
    dependent('Series', 'Sony Cyber-shot', 'Brand', ['Sony']),
    aspect('Model', [], { aspectRequired: true }),
    aspect('Brand', ['Canon', 'Sony'], { aspectRequired: true }),
    aspect('Color', ['Silver', 'Black']),
    aspect('Features', ['Bluetooth', 'Wi-Fi', 'Touch Screen'], { itemToAspectCardinality: 'MULTI' }),
    aspect('Charger Included', ['Yes', 'No'], { aspectApplicableTo: ['ITEM'], aspectMaxLength: 3 }),
    aspect('Condition Notes', [], { aspectUsage: 'OPTIONAL', aspectMaxLength: 8 }),
  ],
};
const schema = parseEbayCategorySchema(categoryId, fixture);
const run = (proposed: Record<string, string[]>, extra: Partial<Parameters<typeof filterCategoryAspects>[0]> = {}) =>
  filterCategoryAspects({ categoryId, schema, existing: {}, proposed, ...extra });

describe('eBay US category rules', () => {
  it('checks the full category including options and aspects omitted from the editor sample', async () => {
    const body = { aspects: [
      aspect('Brand', [...Array.from({ length: 31 }, (_, i) => 'Brand ' + i), 'Sony'], { aspectRequired: true }),
      ...Array.from({ length: 45 }, (_, i) => aspect('Extra ' + i)), aspect('Model'),
    ] };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(body));
    const getApplicationToken = async () => 'fixture';
    const read = createEbayCategorySchemaReader({ fetchImpl, getApplicationToken });
    const [first, second] = await Promise.all([read(categoryId), read(categoryId)]);
    expect(second).toBe(first);
    expect(await read(categoryId)).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_item_aspects_for_category?category_id=31388',
      expect.objectContaining({ method: 'GET', redirect: 'error' }));
    const editor = await createEbayCategoryAspectsReader({ fetchImpl, getApplicationToken })(categoryId);
    expect(editor.aspects).toHaveLength(40);
    expect(editor.aspects[0]!.values).toHaveLength(30);
    expect(run({ Brand: ['Sony'], Model: ['DSC-RX100M7'] }, { schema: first }).accepted)
      .toEqual({ Brand: ['Sony'], Model: ['DSC-RX100M7'] });
    await read('3323');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('never substitutes another category on read failure or accepts malformed IDs', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('mock timeout'))
      .mockResolvedValueOnce(Response.json(fixture));
    const read = createEbayCategorySchemaReader({ fetchImpl, getApplicationToken: async () => 'fixture' });
    expect((await read('31388&category_id=3323')).available).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await read('3323')).available).toBe(false);
    expect((await read(categoryId)).available).toBe(true);
    expect((await read('3323')).available).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('requires an exact nonempty category schema with unambiguous names, modes and constraints', () => {
    const badBodies = [
      { ...fixture, categoryId: '3323' }, { ...fixture, categoryTreeId: '1' }, {}, { aspects: [] },
      { aspects: [aspect('Model'), aspect('model')] },
      { aspects: [aspect('Brand', [], { aspectMode: 'SELECTION_ONLY' })] },
      { aspects: [aspect('Model', [], { itemToAspectCardinality: 'UNKNOWN' })] },
      { aspects: [aspect('Model', [], { aspectMode: 'UNKNOWN' })] },
      { aspects: [dependent('Series', 'Sony Cyber-shot', 'Brand', [])] },
      { aspects: [{ ...aspect('Model'), aspectValues: [null] }] },
    ];
    for (const body of badBodies) expect(parseEbayCategorySchema(categoryId, body).available).toBe(false);
    for (const invalid of [null, undefined, { ...schema, categoryId: '3323' }, { ...schema, available: false }]) {
      const result = run({ Brand: ['Sony'] }, { schema: invalid });
      expect(result.accepted).toEqual({});
      expect(result.review).toHaveLength(1);
    }
  });
});

describe('verified specifics filtered by category', () => {
  it('accepts required and recommended options, exact free text and controlled values, independent of input order', () => {
    const model = {
      Series: ['Sony Cyber-shot'], 'Battery Type': ['Lithium-Ion'], Brand: ['SONY'], Model: ['DSC-RX100M7'],
      Features: ['wi-fi', 'Bluetooth', 'Unknown feature'], Unrelated: ['Unsupported'],
    };
    const result = run(model);
    expect(result.accepted).toEqual({
      Brand: ['Sony'], Model: ['DSC-RX100M7'], Series: ['Sony Cyber-shot'], 'Battery Type': ['Lithium-Ion'],
      Features: ['Wi-Fi', 'Bluetooth'],
    });
    expect(result.skipped.sort()).toEqual(['Features', 'Unrelated']);
    expect(result.review).toEqual([]);
    expect(result.missingRequired).toEqual([]);
  });

  it('resolves each dependent option before accepting multi-value fields', () => {
    const features = dependent('Features', 'Wi-Fi', 'Brand', ['Sony']);
    const rules = parseEbayCategorySchema(categoryId, { aspects: [
      { ...features, aspectConstraint: { ...features.aspectConstraint, itemToAspectCardinality: 'MULTI' },
        aspectValues: [{ localizedValue: 'Bluetooth' }, ...features.aspectValues] },
      aspect('Brand', ['Sony', 'Canon']),
    ] });
    const suggested = { Features: ['Bluetooth', 'Wi-Fi'] };
    expect(run({ ...suggested, Brand: ['Sony'] }, { schema: rules }).accepted.Features).toEqual(['Bluetooth', 'Wi-Fi']);
    expect(run({ ...suggested, Brand: ['Canon'] }, { schema: rules }).accepted.Features).toEqual(['Bluetooth']);
  });

  it('preserves the operator and custom fields verbatim, and prioritizes unit facts', () => {
    const existing = { color: ['Silver'], 'Shop notes': ['Owner tested'], Features: ['Bluetooth'] };
    const result = run({
      Color: ['Black'], Model: ['Another version'], Features: ['Wi-Fi'], 'Charger Included': ['Yes'],
    }, {
      existing, unit: { Brand: ['Sony'], Model: ['DSC-RX100M7'], 'Charger Included': ['No'] },
    });
    expect(result.accepted).toEqual({ Brand: ['Sony'], Model: ['DSC-RX100M7'], 'Charger Included': ['No'] });
    expect(existing).toEqual({ color: ['Silver'], 'Shop notes': ['Owner tested'], Features: ['Bluetooth'] });
    expect(result.review).toEqual([]);
  });

  it('never repairs an invalid operator choice, overwrites a disputed field, or guesses a controlled value', () => {
    const result = run({
      Color: ['Black'], Brand: ['Sony'], Series: ['Sony Cyber-shot'], 'Battery Type': ['Lithium-Ion'],
    }, { existing: { Brand: ['Other'], Model: ['Special body'] }, unit: { Color: ['Pink'] } });
    expect(result.review.join(' ')).toContain('Brand');
    expect(result.missingRequired).toEqual(['Brand']);
    expect(result.accepted).toEqual({});
    expect(result.skipped.sort()).toEqual(['Battery Type', 'Color', 'Series']);
  });

  it('suppresses cyclic, ambiguous, oversized and single-select multiple values', () => {
    const rules = parseEbayCategorySchema(categoryId, { aspects: [
      ...fixture.aspects, dependent('A', 'Alpha', 'B', ['Beta']), dependent('B', 'Beta', 'A', ['Alpha']),
      aspect('Type', ['DSLR', 'Dslr']), aspect('Free Multiple', [], { itemToAspectCardinality: 'MULTI' }),
    ] });
    const result = run({
      Model: ['x'.repeat(66)], 'Condition Notes': ['x'.repeat(9)], Color: ['Black', 'Silver'],
      Type: ['dslr'], A: ['Alpha'], B: ['Beta'], 'Free Multiple': Array.from({ length: 31 }, (_, i) => '' + i),
    }, { schema: rules });
    expect(result.accepted).toEqual({});
    expect(result.skipped).toHaveLength(7);
    expect(result.missingRequired).toContain('Model');
  });

  it('validates numeric/date formats and enforces the 50-field draft ceiling with required fields first', () => {
    const rules: EbayCategorySchema = parseEbayCategorySchema(categoryId, { aspects: [
      aspect('Year Manufactured', [], { aspectDataType: 'DATE', aspectFormat: 'YYYY' }),
      aspect('Screen Size', [], { aspectDataType: 'NUMBER', aspectFormat: 'double' }),
      aspect('Count', [], { aspectDataType: 'NUMBER', aspectFormat: 'int32' }),
      aspect('Model', [], { aspectRequired: true }),
    ] });
    expect(run({ 'Year Manufactured': ['2020'], 'Screen Size': ['3.2'], Count: ['2.8'] }, { schema: rules }).accepted)
      .toEqual({ 'Year Manufactured': ['2020'], 'Screen Size': ['3.2'] });
    const existing = Object.fromEntries(Array.from({ length: 49 }, (_, i) => ['Custom ' + i, ['yes']]));
    expect(run({ 'Screen Size': ['3.2'], Model: ['Sony'] }, { existing, schema: rules }).accepted)
      .toEqual({ Model: ['Sony'] });
  });
});
