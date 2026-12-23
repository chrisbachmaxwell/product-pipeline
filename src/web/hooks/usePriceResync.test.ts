import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppProvider, Page } from '@shopify/polaris';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from './useApi.js';
import { priceNotice, readPriceResync, startPriceResync, usePriceResync } from './usePriceResync.js';

const startedAtUtc = '2026-12-23T10:00:00Z';
const completedAtUtc = '2026-12-23T10:01:00Z';
const running = { state: 'running', startedAtUtc } as const;
const finished = {
  state: 'finished' as const, startedAtUtc, completedAtUtc,
  report: {
    checked: 3, updated: 1, unchanged: 2, failed: 0, unconfirmed: 0, remaining: 0,
    updatedSkus: ['CAM-1'], failedSkus: [], unconfirmedSkus: [],
  },
};
const origin = 'https://pipeline.example';
function stubApi() {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('window', { location: { origin }, shopify: { idToken: async () => 'session' } });
  vi.stubGlobal('fetch', send);
  return send;
}
afterEach(() => vi.unstubAllGlobals());

describe('Resync eBay prices on Home and Listings', () => {
  it('shows a disabled header action and progress when returning to a running sync', () => {
    const client = new QueryClient();
    client.setQueryData(['listing-price-sync'], running);
    function Home() {
      const { action, banner } = usePriceResync();
      expect(action.disabled).toBe(true);
      expect(action.helpText).toContain('Lightspeed');
      return createElement(Page, { title: 'Home', primaryAction: action }, banner);
    }
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(AppProvider, { i18n: {} }, createElement(Home))));
    expect(html).toContain('Resync eBay prices');
    expect(html).toContain('Syncing eBay prices');
    client.clear();
  });

  it('posts only the fixed price action and reads progress without another write', async () => {
    const send = stubApi().mockResolvedValueOnce(Response.json(running, { status: 202 }))
      .mockResolvedValueOnce(Response.json(running)).mockResolvedValueOnce(Response.json(finished));
    await expect(startPriceResync()).resolves.toEqual(running);
    await expect(readPriceResync()).resolves.toEqual(running);
    await expect(readPriceResync()).resolves.toEqual(finished);
    expect(send.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [origin + '/api/listing-publish', 'POST', '{"resyncPrices":true}'],
      [origin + '/api/listing-price-sync', 'GET', undefined],
      [origin + '/api/listing-price-sync', 'GET', undefined],
    ]);
    expect(priceNotice(running)?.lines.join(' ')).toContain('all linked active listings');
    expect(priceNotice(finished)).toMatchObject({ tone: 'success', lines: [
      expect.stringContaining('2 already matched Shopify'), '1 updated · CAM-1',
    ] });
  });

  it('does not repeat an expired session request or expose provider errors', async () => {
    const send = stubApi().mockResolvedValueOnce(Response.json({
      error: 'Unauthorized', code: 'API_AUTH_REQUIRED',
    }, { status: 401 }));
    const error = await startPriceResync().catch(reason => reason);
    expect(send).toHaveBeenCalledTimes(1);
    expect(priceNotice(undefined, error)?.lines[0]).toContain('Reopen ProductPipeline');
    expect(priceNotice(undefined, new ApiError('private payload', 429))?.lines[0]).toContain('Wait a minute');
    expect(priceNotice(undefined, new ApiError('private payload', 409))?.lines[0]).toContain('disabled');
    expect(JSON.stringify(priceNotice(finished, new Error('private payload')))).not.toContain('private payload');
  });

  it('separates verified changes, failures, pending results and items beyond the run limit', () => {
    const notice = priceNotice({ ...finished, report: {
      ...finished.report, checked: 6, remaining: 7, failed: 2, failedSkus: ['KIT-A', 'KIT-B'],
      unconfirmed: 1, unconfirmedSkus: ['KIT-C'],
    } });
    expect(notice?.tone).toBe('warning');
    expect(notice?.lines).toEqual(expect.arrayContaining([
      '1 updated · CAM-1', '2 failed · KIT-A, KIT-B', '1 unconfirmed · KIT-C',
      expect.stringContaining('7 left to check'), expect.stringContaining('Seller Hub'),
    ]));
    expect(priceNotice({ state: 'unconfirmed', startedAtUtc, completedAtUtc })?.tone).toBe('warning');
    expect(priceNotice({ state: 'disabled' })?.title).toContain('disabled');
    expect(priceNotice({ state: 'idle' })).toBeNull();
  });

  it('distinguishes an empty check from unchanged prices and refuses malformed reports', async () => {
    const unchanged = { ...finished.report, updated: 0, updatedSkus: [], checked: 2 };
    expect(priceNotice({ ...finished, report: unchanged })?.title).toContain('already match');
    expect(priceNotice({ ...finished, report: { ...unchanged, checked: 0, unchanged: 0 } })?.tone).toBe('info');
    stubApi().mockResolvedValueOnce(Response.json({ ...finished, report: { checked: 5 } }));
    await expect(readPriceResync()).rejects.toThrow('status unavailable');
  });
});
