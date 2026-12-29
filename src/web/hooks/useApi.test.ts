import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient, SessionRejected } from './useApi.js';

const origin = 'https://pipeline.example';
const publish = { sku: 'TEST', catalogId: 'fixture', revisionDigest: 'exact-saved-revision' };
const authRequired = () => Response.json({ error: 'Unauthorized', code: 'API_AUTH_REQUIRED' }, { status: 401 });

function setup() {
  const send = vi.fn<typeof fetch>();
  const idToken = vi.fn(async () => 'test.session.token');
  vi.stubGlobal('window', { location: { origin }, shopify: { idToken } });
  vi.stubGlobal('fetch', send);
  return { send, idToken };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Shopify API session recovery', () => {
  it('retries the exact rejected publish once and leaves normal App Bridge fetches alone', async () => {
    const { send, idToken } = setup();
    send.mockResolvedValueOnce(authRequired())
      .mockResolvedValueOnce(Response.json({ status: 'published' }))
      .mockResolvedValueOnce(Response.json({ status: 'done' }));
    await expect(apiClient.post('/listing-publish', publish)).resolves.toEqual({ status: 'published' });
    await apiClient.get('/listing-publish-all');
    expect(send).toHaveBeenCalledTimes(3);
    expect(idToken).toHaveBeenCalledTimes(1);
    for (const [url, options] of send.mock.calls.slice(0, 2)) {
      expect(url).toBe(origin + '/api/listing-publish');
      expect(options).toMatchObject({
        body: JSON.stringify(publish), method: 'POST', mode: 'same-origin', redirect: 'error',
      });
      expect(new Headers(options?.headers).get('Content-Type')).toBe('application/json');
    }
    const authorization = send.mock.calls.map(([, options]) => new Headers(options?.headers).get('Authorization'));
    expect(authorization).toEqual([null, 'Bearer test.session.token', null]);
  });

  it('stops on a second middleware rejection and gives a recovery action', async () => {
    const { send, idToken } = setup();
    send.mockResolvedValueOnce(authRequired()).mockResolvedValueOnce(authRequired());
    await expect(apiClient.post('/listing-publish-all', {})).rejects.toThrow('Reopen ProductPipeline');
    expect(idToken).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never repeats a one-shot relist request, even on a session rejection', async () => {
    const { send, idToken } = setup();
    send.mockResolvedValueOnce(authRequired());
    const request = apiClient.post('/listing-publish', { restockOffer: {} }, { retrySession: false });
    await expect(request).rejects.toThrow('Reopen ProductPipeline');
    await expect(request).rejects.toBeInstanceOf(SessionRejected);
    expect(send).toHaveBeenCalledTimes(1);
    expect(idToken).not.toHaveBeenCalled();
  });

  it('does not classify provider errors or redirected requests as a pre-handler rejection', async () => {
    const { send, idToken } = setup();
    const redirected = Object.defineProperty(authRequired(), 'redirected', { value: true });
    send.mockResolvedValueOnce(redirected).mockResolvedValueOnce(Response.json({
      error: 'Provider refused', code: 'API_AUTH_REQUIRED',
    }, { status: 401 }));
    for (let call = 0; call < 2; call += 1) {
      const request = apiClient.post('/listing-publish', { restockOffer: {} }, { retrySession: false });
      await expect(request).rejects.not.toBeInstanceOf(SessionRejected);
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(idToken).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'Unauthorized', 'EBAY_AUTH_FAILED'],
    [401, 'Unauthorized', undefined],
    [401, 'Provider refused', 'API_AUTH_REQUIRED'],
    [403, 'Unauthorized', 'API_AUTH_REQUIRED'],
    [422, 'Dispatch refused', 'CREATE_INTENT_ALREADY_RECORDED'],
    [500, 'Unauthorized', 'API_AUTH_REQUIRED'],
  ] as const)('never retries %s %s %s', async (status, error, code) => {
    const { send, idToken } = setup();
    send.mockResolvedValueOnce(Response.json({ error, code }, { status }));
    await expect(apiClient.post('/listing-publish', publish)).rejects.toThrow(code ?? error);
    expect(send).toHaveBeenCalledTimes(1);
    expect(idToken).not.toHaveBeenCalled();
  });

  it('does not retry when the network loses the publish response', async () => {
    const { send, idToken } = setup();
    send.mockRejectedValueOnce(new Error('Disconnected'));
    await expect(apiClient.post('/listing-publish', publish)).rejects.toThrow('Disconnected');
    expect(send).toHaveBeenCalledTimes(1);
    expect(idToken).not.toHaveBeenCalled();
  });

  it('keeps a bounded numeric price quote only for the listing publish price conflict', async () => {
    const { send } = setup();
    const code = 'RESTOCK_PRICE_CHANGED';
    for (const [endpoint, status, reason, ebayPriceCents] of [
      ['/listing-publish', 409, code, 82995],
      ['/listing-publish', 409, code, '82995'],
      ['/listing-publish', 409, code, 1e12],
      ['/listing-publish', 409, code, 829.95],
      ['/listing-publish', 409, code, 0],
      ['/listing-publish', 409, 'RESTOCK_PRICE_TERMS', 82995],
      ['/listing-publish', 502, code, 82995],
      ['/other', 409, code, 82995],
    ] as const) {
      send.mockResolvedValueOnce(Response.json({ code: reason, ebayPriceCents, error: 'Review.' }, { status }));
      const valid = status === 409 && endpoint === '/listing-publish' && reason === code && ebayPriceCents === 82995;
      await expect(apiClient.post(endpoint, { restockOffer: {} })).rejects.toMatchObject({
        ebayPriceCents: valid ? 82995 : undefined,
      });
    }
  });

  it('rejects paths outside the API without fetching or reading a token', async () => {
    const { send, idToken } = setup();
    await expect(apiClient.get('/../other')).rejects.toThrow('Invalid API path');
    expect(send).not.toHaveBeenCalled();
    expect(idToken).not.toHaveBeenCalled();
  });

  it.each(['absent', 'rejected', 'empty', 'malformed'])('stops if App Bridge is %s', async (scenario) => {
    const { send, idToken } = setup();
    send.mockResolvedValueOnce(authRequired());
    if (scenario === 'absent') vi.stubGlobal('window', { location: { origin } });
    if (scenario === 'rejected') idToken.mockRejectedValueOnce(new Error('sensitive diagnostic'));
    if (scenario === 'empty') idToken.mockResolvedValueOnce('');
    if (scenario === 'malformed') idToken.mockResolvedValueOnce('bad\r\ntoken');
    await expect(apiClient.post('/listing-publish', publish)).rejects.toThrow('Reopen ProductPipeline');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled session request without initiating another publish', async () => {
    vi.useFakeTimers();
    const { send, idToken } = setup();
    send.mockResolvedValueOnce(authRequired());
    idToken.mockReturnValueOnce(new Promise(() => {}));
    const rejected = expect(apiClient.post('/listing-publish', publish)).rejects.toThrow('Reopen ProductPipeline');
    await vi.advanceTimersByTimeAsync(5001);
    await rejected;
    expect(send).toHaveBeenCalledTimes(1);
  });
});
