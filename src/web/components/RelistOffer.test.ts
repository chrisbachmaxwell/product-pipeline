import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiClient, SESSION_HELP } from '../hooks/useApi.js';
import { canVerifyPrevious, checkRelistStatus, pendingRelistMessage, verifyPreviousRelist } from './RelistOffer.js';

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
