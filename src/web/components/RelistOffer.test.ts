import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiClient } from '../hooks/useApi.js';
import { checkRelistStatus } from './RelistOffer.js';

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

  it('does not unlock an ambiguous outcome, pending response or unknown refusal on refresh', async () => {
    for (const error of [
      null, new TypeError('Network failure'), new Error('Unknown (RESTOCK_READ_FAILED)'),
      new ApiError('Busy', 409, 'REALIGN_INTENT_IN_FLIGHT'),
      new ApiError('Unconfirmed', 409, 'RESTOCK_UNKNOWN'),
      new ApiError('Bad gateway', 502, 'RESTOCK_READ_FAILED'),
      new ApiError('No code (RESTOCK_PRICE_CHANGED)', 409),
    ]) {
      await expect(checkRelistStatus(error, async () => true)).resolves.toBe('locked');
    }
  });
});
