import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppProvider } from '@shopify/polaris';
import { ApiError, apiClient, SESSION_HELP } from '../hooks/useApi.js';
import {
  canVerifyPrevious, checkRelistStatus, pendingRelistMessage, relistPriceQuote, RelistReview, submitRelist, verifyPreviousRelist,
} from './RelistOffer.js';

afterEach(() => vi.unstubAllGlobals());

describe('reviewing an unchanged offer after a relist refusal', () => {
  it('permits a new review only after a successful read and never repeats the publish', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        error: 'No relist was sent. Review both prices.', code: 'RESTOCK_PRICE_CHANGED',
      }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ current: true }));
    vi.stubGlobal('window', { location: { origin: 'https://pipeline.example' } });
    vi.stubGlobal('fetch', send);
    const error = await apiClient.post('/listing-publish', { restockOffer: {} }, { retrySession: false })
      .catch(reason => reason);
    expect(error).toMatchObject({
      status: 409, code: 'RESTOCK_PRICE_CHANGED',
      message: 'No relist was sent. Review both prices. (RESTOCK_PRICE_CHANGED)',
    });
    const check = async () => (await apiClient.get<{ current: boolean }>('/listing-workspace?id=1')).current;
    await expect(checkRelistStatus(error, check)).resolves.toBe('review');
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
  });

  it('keeps a refused offer blocked if the status read fails', async () => {
    const error = new ApiError('No relist was sent.', 409, 'RESTOCK_OFFER_UNVERIFIED');
    await expect(checkRelistStatus(error, async () => false)).resolves.toBe('failed');
    await expect(checkRelistStatus(error, async () => { throw new Error('offline'); })).resolves.toBe('failed');
    await expect(checkRelistStatus(error, async () => true)).resolves.toBe('review');
  });

  it.each([
    [401, 'API_AUTH_REQUIRED', 'Unauthorized'],
    [409, 'PUBLISH_BUSY', 'Another publish is running.'],
    [409, 'RESTOCK_CATALOG_UNAVAILABLE', 'Could not refresh the catalog.'],
    [409, 'RESTOCK_OFFER_TERMS', 'Review its listing settings in Seller Hub.'],
    [409, 'RESTOCK_PRICE_TERMS', 'Review the offer thresholds.'],
    [409, 'RESTOCK_PRICE_OWNERSHIP', 'Price sync is paused.'],
    [409, 'RESTOCK_PRICE_APPROVAL_CHANGED', 'Refresh Listings.'],
  ] as const)('only reopens manual review after a successful refresh of %s %s', async (status, code, message) => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: message, code }, { status }))
      .mockResolvedValueOnce(Response.json({ current: false }))
      .mockResolvedValueOnce(Response.json({ current: true }));
    vi.stubGlobal('window', { location: { origin: 'https://pipeline.example' } });
    vi.stubGlobal('fetch', send);
    const error = await apiClient.post('/listing-publish', { restockOffer: {} }, { retrySession: false })
      .catch(reason => reason);
    const check = async () => (await apiClient.get<{ current: boolean }>('/listing-workspace?id=1')).current;
    await expect(checkRelistStatus(error, check)).resolves.toBe('failed');
    await expect(checkRelistStatus(error, check)).resolves.toBe('review');
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET']);
  });

  it.each([
    ['RESTOCK_PRICE_UNCONFIRMED', 'price update'],
    ['RESTOCK_STOCK_UNCONFIRMED', 'stock update'],
    ['RESTOCK_PUBLISH_UNCONFIRMED', 'published the offer'],
    ['RESTOCK_LIVE_UNCONFIRMED', 'live listing'],
    ['PRIVATE_DETAIL', 'result is unknown'],
  ])('explains %s while keeping an uncertain write locked', async (code, description) => {
    const message = pendingRelistMessage(code);
    expect(message).toContain(description);
    expect(message).toContain('Check this SKU in Seller Hub');
    expect(message).toContain('Do not relist');
    expect(message).not.toContain(code);
    await expect(checkRelistStatus(new ApiError(message, 409, code), async () => true)).resolves.toBe('locked');
  });

  it('does not unlock an ambiguous outcome, pending response or unknown refusal on refresh', async () => {
    for (const error of [
      null, new TypeError('Network failure'), new Error('Unknown (RESTOCK_READ_FAILED)'),
      new Error(SESSION_HELP), new ApiError('Provider refused', 401, 'API_AUTH_REQUIRED'),
      new ApiError(SESSION_HELP, 401, 'API_AUTH_REQUIRED'),
      new ApiError(SESSION_HELP, 401, 'EBAY_AUTH_FAILED'), new ApiError(SESSION_HELP, 403, 'API_AUTH_REQUIRED'),
      new ApiError('Busy', 409, 'REALIGN_INTENT_IN_FLIGHT'),
      new ApiError('Unconfirmed', 409, 'RESTOCK_UNKNOWN'),
      new ApiError('Bad gateway', 502, 'RESTOCK_READ_FAILED'),
      new ApiError('No code (RESTOCK_PRICE_CHANGED)', 409),
    ]) {
      await expect(checkRelistStatus(error, async () => true)).resolves.toBe('locked');
    }
  });
});

describe('price approval for an unpublished eBay offer', () => {
  const target = {
    catalogId: 'shopify-variant:gid://shopify/ProductVariant/11111',
    sku: 'CAM-U001', offerId: '2222', listingId: '147000000001',
    status: 'UNPUBLISHED', listingStatus: 'OUT_OF_STOCK', quantity: 1, price: '749.95',
  } as const;

  it('shows the exact SKU, quantity and both prices before a separate confirmation', () => {
    const onConfirm = vi.fn();
    const render = (confirmation: 'relist' | number | null) =>
      renderToStaticMarkup(createElement(AppProvider, { i18n: {} }, createElement(RelistReview, {
        target, confirmation, previouslyVerified: false, pending: false, onReview: vi.fn(), onConfirm,
      })));
    const review = render(82995);
    expect(review).toContain('CAM-U001 · 1 available · $749.95 each');
    expect(review).toContain('from $829.95 to the Shopify price of $749.95');
    expect(review).toContain('Confirm price change and relist');
    expect(review).toContain('Cancel');
    expect(render('relist')).toContain('Confirm relist');
    expect(render(null)).not.toContain('$829.95');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('sends the original eBay cents only in a separately approved POST and discards a refused approval', async () => {
    const mismatch = () => Response.json({
      code: 'RESTOCK_PRICE_CHANGED', error: 'Review both prices.', ebayPriceCents: 82995, shopifyPrice: 'private',
    }, { status: 409 });
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(mismatch()).mockResolvedValueOnce(mismatch());
    vi.stubGlobal('window', { location: { origin: 'https://pipeline.example' } });
    vi.stubGlobal('fetch', send);
    const initial = await submitRelist(target).catch(error => error);
    const quote = relistPriceQuote(target, initial);
    expect(quote).toBe(82995);
    expect(send).toHaveBeenCalledTimes(1);
    const refused = await submitRelist(target, quote!).catch(error => error);
    expect(relistPriceQuote(target, refused, quote!)).toBeNull();
    expect(send.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
      ['https://pipeline.example/api/listing-publish', 'POST', { restockOffer: target }],
      ['https://pipeline.example/api/listing-publish', 'POST', { restockOffer: target, approvedEbayPriceCents: 82995 }],
    ]);
  });

  it('offers a change only on a fresh, valid price discrepancy from an unpublished offer', () => {
    const code = 'RESTOCK_PRICE_CHANGED';
    const quote = new ApiError('Review prices.', 409, code, 82995);
    expect(relistPriceQuote({ ...target, listingStatus: 'ENDED' }, quote)).toBe(82995);
    expect(relistPriceQuote({ ...target, status: 'PUBLISHED' }, quote)).toBeNull();
    expect(relistPriceQuote(target, quote, 85995)).toBeNull();
    for (const error of [
      new Error('RESTOCK_PRICE_CHANGED $829.95'), new ApiError('$829.95', 409, code),
      new ApiError('Check listing.', 409, 'RESTOCK_PRICE_APPROVAL_CHANGED', 82995),
      new ApiError('Check listing.', 409, 'RESTOCK_PRICE_UNCONFIRMED', 82995),
      new ApiError('Check listing.', 502, code, 82995), { status: 409, code, ebayPriceCents: 82995 },
      ...[0, -1, 1e12, 1.5, NaN, 74995].map(cents => new ApiError('Review.', 409, code, cents)),
    ]) expect(relistPriceQuote(target, error)).toBeNull();
  });

  it('never retries a price approval even when the embedded Shopify session expires', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      code: 'API_AUTH_REQUIRED', error: 'Unauthorized',
    }, { status: 401 }));
    const idToken = vi.fn(async () => 'test.session.token');
    vi.stubGlobal('window', { location: { origin: 'https://pipeline.example' }, shopify: { idToken } });
    vi.stubGlobal('fetch', send);
    await expect(submitRelist(target, 82995)).rejects.toThrow(SESSION_HELP);
    expect(send).toHaveBeenCalledTimes(1);
    expect(idToken).not.toHaveBeenCalled();
  });
});

describe('explicit verification of a previous relist', () => {
  const target = {
    catalogId: 'shopify-variant:gid://shopify/ProductVariant/11111',
    sku: 'PACK-U001', offerId: '2222', listingId: '147000000001',
    status: 'UNPUBLISHED', listingStatus: 'ENDED', quantity: 1, price: '185.15',
  } as const;
  const published = { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' } as const;
  const pending = { status: 'pending', listingId: null } as const;
  const conflict = new ApiError('Already attempted', 409, 'REALIGN_INTENT_IN_FLIGHT');
  const absent = { status: 'verified-absent', listingId: target.listingId };

  it('restricts verification to a pending or blocked unpublished offer', async () => {
    expect(canVerifyPrevious(target, pending, null)).toBe(true);
    expect(canVerifyPrevious(target, undefined, conflict)).toBe(true);
    expect(canVerifyPrevious(target, undefined, new ApiError('Busy', 409, 'PUBLISH_BUSY'))).toBe(false);
    expect(canVerifyPrevious(target, undefined, new ApiError('Unknown', 502, conflict.code))).toBe(false);
    expect(canVerifyPrevious(target, { status: 'verified', listingId: target.listingId }, null)).toBe(false);
    expect(canVerifyPrevious(published, pending, null)).toBe(false);
    expect(canVerifyPrevious(published, undefined, conflict)).toBe(false);
    const send = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', send);
    await expect(verifyPreviousRelist(published)).resolves.toBe('blocked');
    expect(send).not.toHaveBeenCalled();
  });

  it('requires matching verification followed by a good status read to reopen manual review', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(absent))
      .mockResolvedValueOnce(Response.json({ current: false }))
      .mockResolvedValueOnce(Response.json({ current: true }));
    vi.stubGlobal('window', { location: { origin: 'https://pipeline.example' } });
    vi.stubGlobal('fetch', send);
    const result = await verifyPreviousRelist(target);
    expect(result).toBe('absent');
    const check = async () => (await apiClient.get<{ current: boolean }>('/listing-workspace?id=1')).current;
    await expect(checkRelistStatus(conflict, check, result)).resolves.toBe('failed');
    await expect(checkRelistStatus(conflict, check, result)).resolves.toBe('review');
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET']);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe('https://pipeline.example/api/listing-publish');
    expect(JSON.parse(String(init?.body))).toEqual({ restockOffer: target, verifyPrevious: true });
  });

  it('keeps the original request locked on a wait, session error, malformed result or timeout', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: 'RESTOCK_WAIT_FOR_VERIFICATION' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: 'RESTOCK_PREVIOUS_UNVERIFIED' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: 'API_AUTH_REQUIRED', error: 'Unauthorized' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ ...absent, listingId: '11111' }))
      .mockResolvedValueOnce(Response.json({ ...absent, status: 'verified' }))
      .mockRejectedValueOnce(new Error('timeout'));
    const idToken = vi.fn(async () => 'test.session.token');
    vi.stubGlobal('window', { location: { origin: 'https://pipeline.example' }, shopify: { idToken } });
    vi.stubGlobal('fetch', send);
    for (let call = 1; call <= 6; call += 1) {
      const result = await verifyPreviousRelist(target);
      expect(result).toBe(call === 1 ? 'waiting' : 'blocked');
      await expect(checkRelistStatus(null, async () => true, result)).resolves.toBe('locked');
      expect(send).toHaveBeenCalledTimes(call);
    }
    expect(idToken).not.toHaveBeenCalled();
  });
});
