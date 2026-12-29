import { describe, expect, it } from 'vitest';
import { createPriceInventoryDispatchAdapter } from '../dispatch-adapter.js';

const target = {
  sku: 'CAN2470-U300', offerId: '558800112233', listingId: '147600000001',
  price: { value: '129.90', currency: 'USD' },
};
const ended = { ...target, status: 'UNPUBLISHED', listingStatus: 'ENDED' } as const;
const active = { ...target, listingId: '147600000002', quantity: 1 };
const offer = {
  sku: target.sku, offerId: target.offerId, marketplaceId: 'EBAY_US', format: 'FIXED_PRICE',
  status: ended.status, pricingSummary: { price: { value: '129.9', currency: 'USD' } },
  listing: {
    listingId: ended.listingId, listingStatus: ended.listingStatus, listingOnHold: false, soldQuantity: 1,
  },
};
const live = {
  ...offer, status: 'PUBLISHED', availableQuantity: 1,
  listing: { ...offer.listing, listingId: active.listingId, listingStatus: 'ACTIVE' },
};
const item = {
  sku: target.sku, availability: { shipToLocationAvailability: { quantity: 1 } },
};
const page = (entry: unknown) => ({ total: 1, limit: 25, offset: 0, offers: [entry] });
const failedRead = { code: 'ALIGN_DISPATCH_READ_FAILED' };

function fixture(...responses: unknown[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const adapter = createPriceInventoryDispatchAdapter({
    getAccessToken: async () => 'fixture-only',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next instanceof Response ? next : Response.json(next);
    },
  });
  return { adapter, calls };
}

describe('restoring stock on a verified unpublished offer', () => {
  const approval = { ...ended, catalogHistoryVerified: true } as const;
  const restore = { ...approval, quantity: 1 };
  const terms = {
    ...offer, listing: undefined, availableQuantity: 0, categoryId: '3323',
    merchantLocationKey: 'primary', listingDuration: 'GTC', listingDescription: 'Original description',
    listingPolicies: {
      paymentPolicyId: '111', returnPolicyId: '222', fulfillmentPolicyId: '333',
      bestOfferTerms: { bestOfferEnabled: true }, shippingCostOverrides: [],
    },
    includeCatalogProductDetails: false, hideBuyerDetails: false, storeCategoryNames: ['/Cameras'],
    tax: { applyTax: false }, quantityLimitPerBuyer: 1,
  };
  const stocked = { ...terms, availableQuantity: 1 };
  const empty = { ...item, availability: { shipToLocationAvailability: { quantity: 0 } } };
  const success = { responses: [{ sku: target.sku, statusCode: 200 }] };
  const writeFailed = { code: 'ALIGN_DISPATCH_REJECTED' };

  it('uses SKU-only bulk update followed by a complete quantity-only offer replacement', async () => {
    const current = { ...terms, listing: offer.listing, listingDescription: 'Most recent eBay description' };
    const { adapter, calls } = fixture(
      page(terms), terms, empty, success, current, new Response(null, { status: 204 }),
    );
    await adapter.restoreUnpublishedStock(restore);
    expect(calls.map(c => [c.init.method, c.url.split('/v1/')[1]])).toEqual([
      ['GET', 'offer?sku=CAN2470-U300&limit=25&offset=0'],
      ['GET', 'offer/558800112233'],
      ['GET', 'inventory_item/CAN2470-U300'],
      ['POST', 'bulk_update_price_quantity'],
      ['GET', 'offer/558800112233'],
      ['PUT', 'offer/558800112233'],
    ]);
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({
      requests: [{ sku: target.sku, shipToLocationAvailability: { quantity: 1 } }],
    });
    expect(calls[5]!.init).toMatchObject({
      redirect: 'error', signal: expect.any(AbortSignal),
      headers: { 'Content-Language': 'en-US', 'Accept-Language': 'en-US', 'Content-Type': 'application/json' },
    });
    const { listing, status, offerId, sku, format, marketplaceId, ...editable } = current;
    expect(JSON.parse(String(calls[5]!.init.body))).toStrictEqual({ ...editable, availableQuantity: 1 });
  });

  it('uses verified catalog history for omitted listing records before and after restoration', async () => {
    const { adapter, calls } = fixture(page(terms), terms, empty, page(stocked), item);
    await adapter.verifyRestockOffer(approval);
    await adapter.verifyRestockOffer(restore);
    expect(calls.every(c => c.init.method === 'GET')).toBe(true);
    // No such substitution is allowed once the listing is published.
    const missing = fixture(page({ ...stocked, status: 'PUBLISHED' }));
    await expect(missing.adapter.verifyActiveRestock(active))
      .rejects.toMatchObject({ reason: 'RESTOCK_OFFER_HISTORY' });
  });

  it('does not rewrite aligned stock or replace a now-aligned offer', async () => {
    const cases: [unknown[], string[]][] = [
      [[page(stocked), stocked, item], []],
      [[page(stocked), stocked, empty, success], ['POST']],
      [[page(terms), terms, empty, success, stocked], ['POST']],
      [[page(terms), terms, item, {}], ['PUT']],
    ];
    for (const [responses, methods] of cases) {
      const { adapter, calls } = fixture(...responses);
      let attempts = 0;
      await adapter.restoreUnpublishedStock(restore, () => { attempts += 1; });
      expect(attempts).toBe(methods.length);
      expect(calls.map(c => c.init.method).filter(method => method !== 'GET')).toEqual(methods);
    }
  });

  it('rechecks the writer between the SKU and offer updates and respects a pause', async () => {
    const { adapter, calls } = fixture(page(terms), terms, empty, success, terms);
    const checks: number[] = [];
    await expect(adapter.restoreUnpublishedStock(restore, () => {
      checks.push(calls.length);
      if (checks.length === 2) throw new Error('paused');
    })).rejects.toThrow('paused');
    expect(checks).toEqual([3, 5]);
    expect(calls.map(c => c.init.method)).toEqual(['GET', 'GET', 'GET', 'POST', 'GET']);
  });

  it('handles an omitted offer allocation and requires positive evidence after a replacement', async () => {
    const missing = { ...terms, availableQuantity: undefined };
    const { adapter, calls } = fixture(page(missing), missing, item, {}, page(missing), missing);
    await adapter.restoreUnpublishedStock(restore);
    expect(JSON.parse(String(calls[3]!.init.body)).availableQuantity).toBe(1);
    await expect(adapter.verifyRestockOffer(restore)).rejects.toMatchObject({ reason: 'RESTOCK_OFFER_STOCK' });
  });

  it('requires a positive quantity, fresh history evidence and an unpublished target', async () => {
    const { adapter, calls } = fixture();
    for (const bad of [
      { ...restore, quantity: 0 }, { ...restore, quantity: 1.25 }, { ...restore, quantity: 2 ** 31 },
      { ...restore, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' } as const,
      { ...ended, quantity: 1 }, { ...restore, offerId: '/other' },
    ]) {
      await expect(adapter.restoreUnpublishedStock(bad)).rejects.toMatchObject({
        code: 'ALIGN_DISPATCH_TARGET_INVALID',
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('rejects contradictory or incomplete exact detail before a stock write, including at preflight', async () => {
    for (const changes of [
      { sku: 'OTHER' }, { status: 'PUBLISHED' }, { offerId: '123' }, { format: undefined },
      { categoryId: '' }, { merchantLocationKey: undefined }, { listingPolicies: { paymentPolicyId: '111' } },
      { listing: { ...offer.listing, listingId: '123' } }, { listing: { ...offer.listing, listingOnHold: true } },
      { pricingSummary: undefined }, { pricingSummary: { price: { value: '1', currency: 'USD' } } },
      { availableQuantity: -1 }, { unknownTerms: 'do not silently drop new settings' },
    ]) {
      const bad = { ...terms, ...changes };
      const { adapter, calls } = fixture(page(terms), bad, page(terms), bad);
      await expect(adapter.verifyRestockOffer(approval)).rejects.toMatchObject(failedRead);
      await expect(adapter.restoreUnpublishedStock(restore)).rejects.toMatchObject(failedRead);
      expect(calls).toHaveLength(4);
      expect(calls.every(c => c.init.method === 'GET')).toBe(true);
    }
  });

  it('stops before PUT for a partial, rejected or mismatched SKU write, or a changed offer', async () => {
    for (const response of [
      { responses: [] }, { responses: [...success.responses, ...success.responses] },
      { responses: [{ statusCode: 200, sku: 'WRONG' }] },
      { responses: [{ statusCode: 200, sku: target.sku, offerId: target.offerId }] },
      { responses: [{ statusCode: 200, sku: target.sku, errors: [{ message: 'private' }] }] },
      { responses: [{ statusCode: 400, sku: target.sku }] },
      new Response('private', { status: 207 }),
    ]) {
      const { adapter, calls } = fixture(page(terms), terms, empty, response);
      await expect(adapter.restoreUnpublishedStock(restore)).rejects.toMatchObject(writeFailed);
      expect(calls).toHaveLength(4);
    }
    const { adapter, calls } = fixture(page(terms), terms, empty, success, live);
    await expect(adapter.restoreUnpublishedStock(restore)).rejects.toMatchObject(failedRead);
    expect(calls).toHaveLength(5);
  });

  it('never retries rejected or uncertain PUTs or exposes provider data', async () => {
    for (const response of [
      new Response('private', { status: 400 }), new Response('private', { status: 200 }),
      { errors: [{ message: 'private' }] }, { warnings: [{ message: 'private' }] }, new Error('private'),
    ]) {
      const { adapter, calls } = fixture(page(terms), terms, item, response);
      await expect(adapter.restoreUnpublishedStock(restore)).rejects.toMatchObject({
        message: 'Price/inventory alignment dispatch adapter failed',
      });
      expect(calls.map(c => c.init.method)).toEqual(['GET', 'GET', 'GET', 'PUT']);
    }
  });
});

describe('approved price changes on a retained offer', () => {
  const usd = (value: string) => ({ value, currency: 'USD' });
  const approval = {
    ...ended, listingStatus: 'OUT_OF_STOCK', catalogHistoryVerified: true,
    approvedEbayPriceCents: 82995, price: usd('749.95'),
  } as const;
  const change = { ...approval, quantity: 1 };
  const best = { bestOfferEnabled: true, autoAcceptPrice: usd('724.95'), autoDeclinePrice: usd('699.95') };
  const terms = {
    availableQuantity: 1, pricingSummary: { price: usd('829.9500') },
    categoryId: '3323', merchantLocationKey: 'main', includeCatalogProductDetails: false,
    listingDescription: 'Original description', hideBuyerDetails: false,
    listingPolicies: {
      fulfillmentPolicyId: '111', paymentPolicyId: '222', returnPolicyId: '333', bestOfferTerms: best,
    },
  };
  const original = { ...offer, ...terms, listing: { ...offer.listing, listingStatus: 'OUT_OF_STOCK' } };
  const permit = () => {};

  it('preflights at zero, then changes only the approved USD price after stock returns', async () => {
    const zero = { ...original, availableQuantity: 0 };
    const { adapter, calls } = fixture(
      page(zero), zero, { ...item, availability: { shipToLocationAvailability: { quantity: 0 } } },
      page({ ...original, pricingSummary: undefined }), { ...original, listing: undefined }, item,
      new Response(null, { status: 204 }),
    );
    await adapter.verifyRestockOffer(approval);
    const checks: number[] = [];
    await adapter.updateUnpublishedPrice(change, () => { checks.push(calls.length); });
    expect(checks).toEqual([6]);
    expect(calls.map(c => c.init.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'PUT']);
    expect(calls[6]!.url).toBe('https://api.ebay.com/sell/inventory/v1/offer/' + target.offerId);
    expect(JSON.parse(String(calls[6]!.init.body))).toStrictEqual({
      ...terms, pricingSummary: { price: usd('749.95') },
    });
  });

  it('requires the exact old price on the offer and on every summary supplying it', async () => {
    for (const value of ['829.94', '749.95']) {
      const changed = { ...original, pricingSummary: { price: usd(value) } };
      for (const records of [[page(changed)], [page(original), changed]]) {
        const { adapter, calls } = fixture(...records);
        await expect(adapter.updateUnpublishedPrice(change, permit))
          .rejects.toMatchObject({ reason: 'RESTOCK_PRICE_APPROVAL_CHANGED' });
        expect(calls.every(c => c.init.method === 'GET')).toBe(true);
      }
    }
    const missing = fixture(page(original), { ...original, pricingSummary: {} });
    await expect(missing.adapter.verifyRestockOffer(approval))
      .rejects.toMatchObject({ reason: 'RESTOCK_PRICE_MISSING' });
    const ordinary = fixture(page(original));
    await expect(ordinary.adapter.verifyRestockOffer({ ...approval, approvedEbayPriceCents: undefined }))
      .rejects.toMatchObject({ reason: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 82995 });
  });

  it('never changes competing price terms or Best Offer thresholds', async () => {
    const policy = (bestOfferTerms: unknown) => ({ listingPolicies: { ...terms.listingPolicies, bestOfferTerms } });
    for (const patch of [
      policy({ ...best, autoAcceptPrice: usd('749.95') }),
      policy({ ...best, autoDeclinePrice: usd('760') }),
      policy({ ...best, autoDeclinePrice: usd('724.95') }),
      policy({ ...best, autoAcceptPrice: { value: '701.99', currency: 'CAD' } }),
      policy({ ...best, autoAcceptPrice: usd('100.001') }),
      { pricingSummary: { ...terms.pricingSummary, minimumAdvertisedPrice: usd('600') } },
      { pricingSummary: { ...terms.pricingSummary, originalRetailPrice: usd('900') } },
      { pricingSummary: { ...terms.pricingSummary, auctionStartPrice: usd('650') } },
      { pricingSummary: { ...terms.pricingSummary, discount: true } },
    ]) {
      const unsafe = { ...original, ...patch };
      const { adapter, calls } = fixture(page(unsafe), page(original), unsafe);
      await expect(adapter.verifyRestockOffer(approval)).rejects.toMatchObject({ reason: 'RESTOCK_PRICE_TERMS' });
      await expect(adapter.updateUnpublishedPrice(change, permit)).rejects.toMatchObject({ reason: 'RESTOCK_PRICE_TERMS' });
      expect(calls.every(c => c.init.method === 'GET')).toBe(true);
    }
  });

  it('rejects ambiguous, changed, held or unstocked targets before any PUT', async () => {
    for (const records of [
      [{ ...page(original), total: 2 }],
      [page(original), { ...original, offerId: '111' }],
      [page(original), { ...original, listing: { ...original.listing, listingOnHold: true } }],
      [page(original), { ...original, status: 'PUBLISHED' }],
      [page(original), { ...original, availableQuantity: undefined }],
      [page(original), { ...original, availableQuantity: 0 }],
      [page(original), original, { ...item, availability: { shipToLocationAvailability: { quantity: 0 } } }],
    ]) {
      const { adapter, calls } = fixture(...records);
      await expect(adapter.updateUnpublishedPrice(change, permit)).rejects.toMatchObject(failedRead);
      expect(calls.every(c => c.init.method === 'GET')).toBe(true);
    }
  });

  it('rejects malformed approvals and mixing price approval into a stock update', async () => {
    const { adapter, calls } = fixture();
    for (const bad of [
      { ...change, status: 'PUBLISHED' as const }, { ...change, catalogHistoryVerified: undefined },
      { ...change, approvedEbayPriceCents: 0 }, { ...change, approvedEbayPriceCents: 82995.5 },
      { ...change, quantity: 0 }, { ...change, price: usd('749.951') },
      { ...change, price: { ...change.price, currency: 'CAD' } },
    ]) {
      await expect(adapter.updateUnpublishedPrice(bad, permit)).rejects.toMatchObject({
        code: 'ALIGN_DISPATCH_TARGET_INVALID',
      });
    }
    await expect(adapter.restoreUnpublishedStock(change)).rejects.toMatchObject({
      code: 'ALIGN_DISPATCH_TARGET_INVALID',
    });
    expect(calls).toHaveLength(0);
  });

  it('stops on a paused writer or uncertain PUT without replaying the request', async () => {
    const { adapter, calls } = fixture(page(original), original, item);
    await expect(adapter.updateUnpublishedPrice(change, () => { throw new Error('paused'); })).rejects.toThrow('paused');
    expect(calls).toHaveLength(3);
    const failed = fixture(page(original), original, item, new Error('private'));
    await expect(failed.adapter.updateUnpublishedPrice(change, permit))
      .rejects.toMatchObject({ code: 'ALIGN_DISPATCH_WRITE_FAILED' });
    expect(failed.calls.map(c => c.init.method)).toEqual(['GET', 'GET', 'GET', 'PUT']);
  });
});

describe('retained inventory offer verification', () => {
  it.each([
    ['UNPUBLISHED', 'ENDED'],
    ['UNPUBLISHED', 'OUT_OF_STOCK'],
    ['PUBLISHED', 'OUT_OF_STOCK'],
  ] as const)('reads an exact %s / %s offer and checks the USD price in cents', async (status, listingStatus) => {
    const { adapter, calls } = fixture(page({ ...offer, status, listing: { ...offer.listing, listingStatus } }));
    await adapter.verifyRestockOffer({ ...target, status, listingStatus });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://api.ebay.com/sell/inventory/v1/offer?sku=CAN2470-U300&limit=25&offset=0',
      init: {
        method: 'GET', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
        headers: { 'Content-Language': 'en-US', 'Accept-Language': 'en-US' },
      },
    });
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it('rechecks the US offer for missing history, then reads only the exact ID for missing terms', async () => {
    const summary = { ...offer, pricingSummary: undefined, format: undefined };
    const { adapter, calls } = fixture(
      { ...page({ ...summary, listing: undefined }), limit: 100, size: 1 },
      page(summary),
      { ...offer, listing: undefined, pricingSummary: { price: { value: '129.9000', currency: 'USD' } } },
    );
    await adapter.verifyRestockOffer(ended);
    expect(calls.map(c => [c.init.method, c.url.split('/v1/')[1]])).toEqual([
      ['GET', 'offer?sku=CAN2470-U300&limit=25&offset=0'],
      ['GET', 'offer?sku=CAN2470-U300&marketplace_id=EBAY_US&limit=25&offset=0'],
      ['GET', 'offer/558800112233'],
    ]);
  });

  it('does not infer a previous listing if none of the live reads proves it', async () => {
    const absent = { ...offer, listing: undefined };
    const { adapter } = fixture(page(absent), page(absent), absent);
    await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject({ reason: 'RESTOCK_OFFER_HISTORY' });
  });

  it('rejects partial evidence and contradictions instead of combining different listings', async () => {
    const partial = { ...offer, pricingSummary: undefined };
    for (const [detail, reason] of [
      [{ ...offer, sku: 'OTHER' }, 'RESTOCK_OFFER_IDENTITY'],
      [{ ...offer, offerId: '333' }, 'RESTOCK_OFFER_IDENTITY'],
      [{ ...offer, listing: { ...offer.listing, listingId: '333' } }, 'RESTOCK_OFFER_HISTORY'],
      [{ ...offer, listing: { ...offer.listing, listingOnHold: true } }, 'RESTOCK_OFFER_HOLD'],
      [{ ...offer, status: 'PUBLISHED' }, 'RESTOCK_OFFER_STATUS'],
      [{ ...offer, format: 'AUCTION' }, 'RESTOCK_OFFER_FORMAT'],
      [partial, 'RESTOCK_PRICE_MISSING'],
    ] as const) {
      const { adapter, calls } = fixture(page(partial), detail);
      await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject({ reason });
      expect(calls).toHaveLength(2);
    }
    const scoped = fixture(page({ ...offer, listing: null }), page({ ...offer, offerId: '123' }));
    await expect(scoped.adapter.verifyRestockOffer(ended)).rejects.toMatchObject({ reason: 'RESTOCK_OFFER_IDENTITY' });
    expect(scoped.calls).toHaveLength(2);
  });

  it('accepts exact cents and positive page capacity without rounding or ignoring an actual difference', async () => {
    const priced = (value: string) => ({ ...page({
      ...offer, pricingSummary: { price: { value, currency: 'USD' } },
      listing: { ...offer.listing, soldQuantity: '1' },
    }), size: 1, limit: 1 });
    const { adapter, calls } = fixture(priced('129.90000000'), priced('129.90001'), priced('129.910'));
    await adapter.verifyRestockOffer(ended);
    await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject({ reason: 'RESTOCK_PRICE_MISSING' });
    await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject({
      reason: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 12991,
    });
    expect(calls).toHaveLength(3);
  });

  it('does not fall back after a refusal, ambiguous SKU, or incomplete page', async () => {
    for (const [result, reason] of [
      [new Response('private', { status: 401 }), 'RESTOCK_EBAY_AUTH'],
      [new Response('private', { status: 429 }), 'RESTOCK_EBAY_BUSY'],
      [{ ...page(offer), warnings: [{ message: 'private' }] }, 'RESTOCK_EBAY_WARNING'],
      [{ ...page(offer), total: 2 }, 'RESTOCK_OFFER_COUNT'],
      [{ ...page(offer), next: 'private' }, 'RESTOCK_OFFER_COUNT'],
    ] as const) {
      const { adapter, calls } = fixture(result, offer);
      await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject({ ...failedRead, reason });
      expect(calls).toHaveLength(1);
    }
  });

  it('rejects malformed Shopify targets and impossible lifecycle combinations before reading', async () => {
    const { adapter, calls } = fixture();
    for (const bad of [
      { ...ended, sku: 'not/a/sku' }, { ...ended, offerId: '1?2' }, { ...ended, listingId: '' },
      { ...ended, price: { value: '1.009', currency: 'USD' } },
      { ...ended, price: { value: '0', currency: 'USD' } },
      { ...ended, price: { value: '129.90', currency: 'CAD' } },
      { ...ended, status: 'PUBLISHED' as const },
    ]) {
      await expect(adapter.verifyRestockOffer(bad)).rejects.toMatchObject({ code: 'ALIGN_DISPATCH_TARGET_INVALID' });
    }
    await expect(adapter.verifyActiveRestock({ ...active, quantity: 0 }))
      .rejects.toMatchObject({ code: 'ALIGN_DISPATCH_TARGET_INVALID' });
    expect(calls).toHaveLength(0);
  });

  it('accepts only numeric zero when a published out-of-stock offer reports availability', async () => {
    const initial = { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' } as const;
    const retained = {
      ...offer, status: initial.status, listing: { ...offer.listing, listingStatus: initial.listingStatus },
    };
    const { adapter } = fixture(page({ ...retained, availableQuantity: 0 }));
    await adapter.verifyRestockOffer(initial);
    for (const availableQuantity of [1, '0', false, null, -1, 0.5]) {
      const bad = fixture(page({ ...retained, availableQuantity }));
      await expect(bad.adapter.verifyRestockOffer(initial)).rejects.toMatchObject(failedRead);
      expect(bad.calls).toHaveLength(1);
    }
  });

  it('checks the unpublished offer and SKU quantity again before allowing publication', async () => {
    const updated = { ...offer, availableQuantity: 1 };
    const check = { ...ended, quantity: 1 };
    const { adapter, calls } = fixture(page(offer), page(updated), item);
    await adapter.verifyRestockOffer(ended);
    await adapter.verifyRestockOffer(check);
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'GET', 'GET']);
    expect(calls[1]!.url).toBe(calls[0]!.url);
    expect(calls[2]!.url).toBe('https://api.ebay.com/sell/inventory/v1/inventory_item/CAN2470-U300');

    for (const quantity of [undefined, null, false, '1', 0, -1, 1.5, 2, Number.MAX_SAFE_INTEGER + 1]) {
      const badOffer = fixture(page({ ...offer, availableQuantity: quantity }), item);
      await expect(badOffer.adapter.verifyRestockOffer(check)).rejects.toMatchObject(failedRead);
      const badItem = fixture(page(updated), {
        ...item, availability: { shipToLocationAvailability: { quantity } },
      });
      await expect(badItem.adapter.verifyRestockOffer(check)).rejects.toMatchObject(failedRead);
    }
    const becameActive = fixture(page(live), item);
    await expect(becameActive.adapter.verifyRestockOffer(check)).rejects.toMatchObject(failedRead);
  });

  it('never downgrades an invalid quantity check to an initial observation', async () => {
    const { adapter, calls } = fixture();
    for (const value of [undefined, null, true, '1', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const quantity = value as number;
      await expect(adapter.verifyRestockOffer({ ...ended, quantity }))
        .rejects.toMatchObject({ code: 'ALIGN_DISPATCH_TARGET_INVALID' });
      await expect(adapter.verifyActiveRestock({ ...active, quantity }))
        .rejects.toMatchObject({ code: 'ALIGN_DISPATCH_TARGET_INVALID' });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses missing, duplicate, partial and contradictory pages without following provider links', async () => {
    for (const bad of [
      { offers: [offer] }, { ...page(offer), total: 2 }, { ...page(offer), total: '1' },
      { ...page(offer), offers: [] }, { ...page(offer), offers: [offer, offer] },
      { ...page(offer), next: 'https://example.invalid' }, { ...page(offer), prev: 'another-page' },
      { ...page(offer), offset: 1 }, { ...page(offer), limit: 0 }, { ...page(offer), errors: [{}] },
      { ...page(offer), warnings: [{}] }, { ...page(offer), size: 2 },
    ]) {
      const { adapter, calls } = fixture(bad);
      await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject(failedRead);
      expect(calls).toHaveLength(1);
    }
  });

  it('rejects drift in identity, price, format, lifecycle and holds', async () => {
    for (const change of [
      { sku: 'other' }, { offerId: '66' }, { marketplaceId: 'EBAY_GB' }, { format: 'AUCTION' },
      { status: 'PUBLISHED' }, { listing: null }, { listing: { ...offer.listing, listingId: '77' } },
      { listing: { ...offer.listing, listingStatus: 'OUT_OF_STOCK' } },
      { listing: { ...offer.listing, listingOnHold: true } },
      { listing: { ...offer.listing, listingOnHold: 'false' } },
      { listing: { ...offer.listing, soldQuantity: -1 } },
      { pricingSummary: null }, { pricingSummary: { price: { ...target.price, currency: 'CAD' } } },
      { pricingSummary: { price: { ...target.price, value: '129.91' } } },
      { pricingSummary: { price: { ...target.price, value: '129.901' } } },
    ]) {
      const { adapter } = fixture(page({ ...offer, ...change }));
      await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject(failedRead);
    }
  });

  it('reads both levels after relisting and treats availableQuantity as already net of sales', async () => {
    const { adapter, calls } = fixture(page(offer), page(live), item);
    await adapter.verifyRestockOffer(ended);
    await adapter.verifyActiveRestock(active);
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'GET', 'GET']);
    expect(calls[2]!.url).toBe('https://api.ebay.com/sell/inventory/v1/inventory_item/CAN2470-U300');
  });

  it('never confirms stale offers, missing quantities or partial item/offer updates', async () => {
    for (const change of [
      { status: 'UNPUBLISHED' }, { listing: offer.listing }, { listing: { ...live.listing, listingOnHold: true } },
      { listing: { ...live.listing, listingId: ended.listingId } },
      { listing: { ...live.listing, listingStatus: 'OUT_OF_STOCK' } },
      { availableQuantity: undefined }, { availableQuantity: '1' }, { availableQuantity: 2 },
    ]) {
      const { adapter } = fixture(page({ ...live, ...change }), item);
      await expect(adapter.verifyActiveRestock(active)).rejects.toMatchObject(failedRead);
    }
    for (const bad of [
      { ...item, sku: 'OTHER' }, { sku: target.sku },
      { ...item, availability: { shipToLocationAvailability: { quantity: 0 } } },
    ]) {
      const { adapter } = fixture(page(live), bad);
      await expect(adapter.verifyActiveRestock(active)).rejects.toMatchObject(failedRead);
    }
  });

  it('redacts transport, oversized, malformed and failed reads without retrying', async () => {
    for (const bad of [
      new Error('SECRET'), new Response('SECRET'), new Response('SECRET', { status: 404 }),
      new Response(JSON.stringify(page(offer)), { headers: { 'content-length': '3000000' } }),
      Response.json({ ...page(offer), note: 'x'.repeat(2 * 1024 * 1024) }),
    ]) {
      const { adapter, calls } = fixture(bad);
      await expect(adapter.verifyRestockOffer(ended)).rejects.toMatchObject({
        ...failedRead, message: 'Price/inventory alignment dispatch adapter failed',
      });
      expect(calls).toHaveLength(1);
    }
  });

  it('requires positive evidence that no Inventory offer exists before a scheduled Trading relist', async () => {
    for (const bad of [new Response(null, { status: 404 }), {}, { offers: [] },
      { total: 1, offers: [] }, { total: 0, offers: [], next: 'page2' },
      { total: 0, offers: [], warnings: [{}] }]) {
      await expect(fixture(bad).adapter.getOfferBySku(target.sku)).rejects.toMatchObject(failedRead);
    }
    const empty = Response.json({ errors: [{ errorId: 25713, domain: 'API_INVENTORY', category: 'Request' }] },
      { status: 404 });
    const { adapter } = fixture(empty, { total: 0, offers: [] }, { offers: [offer] });
    expect(await adapter.getOfferBySku(target.sku)).toBeNull();
    expect(await adapter.getOfferBySku(target.sku)).toBeNull();
    expect(await adapter.getOfferBySku(target.sku)).toEqual({ offerId: target.offerId, status: 'UNPUBLISHED' });
  });
});
