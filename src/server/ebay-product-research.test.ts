import { describe, expect, it, vi } from 'vitest';
import { createCatalogProductReader } from './ebay-product-research.js';

const base = 'https://api.ebay.com/commerce/catalog/v1_beta';
const request = { categoryId: '31388', mpn: 'ILCE-7M4/B' };
const summary = {
  epid: '12345678901234567', brand: 'Sony', mpn: ['ILCE-7M4/B'], gtin: ['027242903371'],
  title: 'Sony Camera Body', productHref: 'https://invalid.example/ignore-me',
};
const search = { limit: 2, productSummaries: [summary] };
const aspect = { localizedName: 'Type', localizedValues: ['Mirrorless Interchangeable Lens'] };
const detail = {
  ...summary, primaryCategoryId: '31388', aspects: [aspect],
  description: '<strong>Never use this content</strong>', image: { imageUrl: 'https://invalid.example/' },
};

function reader(first: unknown = search, second: unknown = detail) {
  const getAccessToken = vi.fn(async () => 'user-token');
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    const result = String(input).includes('product_summary/search') ? first : second;
    return result instanceof Response ? result : Response.json(result);
  });
  let now = 0;
  const read = createCatalogProductReader({ fetchImpl, getAccessToken, now: () => now });
  return { read, fetchImpl, getAccessToken, advance: (ms: number) => { now += ms; } };
}

describe('read-only eBay product research', () => {
  it('pins GETs to US Catalog search and exact ePID, never returning seller content or following product links', async () => {
    const { read, fetchImpl, getAccessToken } = reader();
    expect(await read(request)).toEqual({
      categoryId: '31388', title: summary.title, epid: summary.epid, brand: 'Sony',
      mpns: [request.mpn], gtins: summary.gtin, aspects: { Type: aspect.localizedValues },
    });
    expect(getAccessToken).toHaveBeenCalledOnce();
    const options = {
      method: 'GET', redirect: 'error', signal: expect.any(AbortSignal),
      headers: { Authorization: 'Bearer user-token', Accept: 'application/json', 'Accept-Language': 'en-US',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
    };
    expect(fetchImpl.mock.calls).toEqual([
      [base + '/product_summary/search?category_ids=31388&mpn=ILCE-7M4%2FB&limit=2', options],
      [base + '/product/' + summary.epid, options],
    ]);
  });

  it('accepts the same GTIN under equivalent UPC and EAN and an explicitly applicable leaf', async () => {
    const { read, fetchImpl } = reader(search, { ...detail, gtin: undefined, ean: ['0027242903371'],
      primaryCategoryId: '11724', otherApplicableCategoryIds: ['31388'] });
    expect(await read({ categoryId: '31388', gtin: '027242903371' })).toMatchObject({
      categoryId: '31388', gtins: ['0027242903371'],
    });
    expect(fetchImpl.mock.calls[0]![0]).toBe(base + '/product_summary/search?category_ids=31388&gtin=027242903371&limit=2');
  });

  it('rejects invalid identifiers before asking for a token', async () => {
    const { read, fetchImpl, getAccessToken } = reader();
    for (const invalid of [
      { categoryId: '31388' }, { ...request, gtin: summary.gtin[0] }, { ...request, categoryId: '31388&q=Sony' },
      { categoryId: '31388', gtin: '027242903372' }, { categoryId: '31388', gtin: '000000000000' },
      ...['A,B', 'A & B', 'a=b', 'a\nb', 'Does not apply', 'N/A', 'A'.repeat(66)].map(mpn => ({ ...request, mpn })),
    ]) expect(await read(invalid)).toBeNull();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects ambiguous, truncated and unexpected results before reading the detail', async () => {
    for (const invalid of [
      { total: 2 }, { limit: 1 }, { next: 'https://invalid.example' }, { offset: 1 }, { errors: [{}] },
      { productSummaries: [] }, { productSummaries: [summary, summary] },
      ...[{ epid: '1?foo' }, { epid: 1 }, { mpn: ['ILCE-7M4B'] }].map(change => ({ productSummaries: [{ ...summary, ...change }] })),
    ]) {
      const { read, fetchImpl } = reader({ ...search, ...invalid });
      expect(await read(request)).toBeNull();
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it('rejects mismatches across product identifiers, category, title, brand and ePID', async () => {
    for (const conflict of [
      { brand: 'Canon' }, { title: 'Sony Different Kit' }, { epid: '1234' }, { mpn: ['ILCE-7M4B'] },
      { primaryCategoryId: '3323' }, { primaryCategoryId: undefined }, { gtin: ['027242918511'] },
      { brand: undefined }, { title: '<b>Sony Camera Body</b>' },
    ]) expect(await reader(search, { ...detail, ...conflict }).read(request)).toBeNull();
    const noIds = { ...summary, mpn: undefined };
    expect(await reader({ ...search, productSummaries: [noIds] }, { ...detail, mpn: [] }).read(request)).toBeNull();
    const wrongCategory = { ...summary, categoryId: '3323' };
    expect(await reader({ ...search, productSummaries: [wrongCategory] }).read(request)).toBeNull();
    for (const [localizedName, value] of [['Brand', 'Canon'], ['MPN', 'ILCE-7M4'], ['UPC', '027242918511']]) {
      const aspects = [{ localizedName, localizedValues: [value] }];
      expect(await reader(search, { ...detail, aspects }).read(request)).toBeNull();
      expect(await reader({ ...search, productSummaries: [{ ...summary, aspects }] }).read(request)).toBeNull();
    }
  });

  it('accepts only bounded plain-text aspects with unique names and values', async () => {
    for (const aspects of [
      [], [aspect, { ...aspect, localizedName: 'TYPE' }], [{ ...aspect, localizedName: '__proto__' }],
      ...['<script>', 'a\nb', 'https://example.invalid', '&lt;img&gt;', 'a\u202eb', 'x'.repeat(257)]
        .map(v => [{ ...aspect, localizedValues: [v] }]),
      [{ ...aspect, localizedValues: ['Auto', 'Auto'] }], [{ ...aspect, localizedValues: [] }],
    ]) expect(await reader(search, { ...detail, aspects }).read(request)).toBeNull();
  });

  it('fails closed without a retry on non-200, unparseable, oversized, failed or unauthorized reads', async () => {
    for (const response of [
      new Response(null, { status: 204 }), new Response(null, { status: 403 }), new Response(null, { status: 429 }),
      new Response('invalid', { headers: { 'content-type': 'application/json' } }),
      Response.json(search, { headers: { 'content-length': '400000' } }),
      Response.json({ ...search, extra: 'x'.repeat(300_000) }),
    ]) {
      const { read, fetchImpl } = reader(response);
      expect(await read(request)).toBeNull();
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
    const { read, getAccessToken, fetchImpl } = reader();
    getAccessToken.mockRejectedValueOnce(new Error('private authentication detail'));
    expect(await read(request)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockRejectedValueOnce(new Error('private provider detail'));
    expect(await read({ ...request, mpn: 'OTHER' })).toBeNull();
  });

  it('shares simultaneous requests, isolates cached data from callers and expires both hits and misses', async () => {
    const { read, fetchImpl, advance } = reader();
    const [a, b] = await Promise.all([read(request), read(request)]);
    a!.aspects.Type[0] = 'Modified';
    expect(b!.aspects.Type[0]).toBe(aspect.localizedValues[0]);
    expect(await read(request)).toEqual(b);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    advance(6 * 60 * 60_000);
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await read(request)).toBeNull();
    expect(await read(request)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    advance(2 * 60_000);
    expect(await read(request)).toEqual(b);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('bounds simultaneous work and evicts old negative results', async () => {
    const { read, fetchImpl } = reader({ limit: 2, productSummaries: [] });
    const lookup = (i: number) => read({ ...request, mpn: 'PART-' + i });
    await Promise.all(Array.from({ length: 10 }, (_, i) => lookup(i)));
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for (let i = 4; i < 129; i++) await lookup(i);
    await lookup(0);
    expect(fetchImpl).toHaveBeenCalledTimes(130);
  });
});
