import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { writerQuarantineMiddleware } from '../../safety/writer-quarantine.js';
import { createApiKeyAuth, type ApiPrincipal } from '../middleware/auth.js';
import type { StepRunner } from '../order-import-trigger.js';
import { releasePublishLock, tryAcquirePublishLock } from '../publish-all.js';
import { listingDraftJsonErrorHandler, listingDraftJsonParser } from './listing-drafts.js';
import { createListingPublishRouter } from './listing-publish.js';

const route = '/api/listing-publish';
const armed = [
  'dist/price-inventory-admin/index.js', 'align-sweep',
  '--migration-store', '/data/migration.sqlite', '--confirm-scope', 'sha256:' + 'a'.repeat(64),
  '--field', 'quantity', '--confirm-sweep', '--belief-store', '/data/beliefs.sqlite',
  '--end-at-zero', '--relist-on-restock', '--suspected-only',
];
const session: ApiPrincipal = {
  kind: 'shopify_session', subject: '123', actorId: 'shopify-user:123',
  shopifyStoreDomain: 'usedcameragear.myshopify.com',
};
const target = {
  catalogId: 'shopify-variant:gid://shopify/ProductVariant/11111',
  sku: 'PACK-U001', offerId: '2222', listingId: '147000000001',
  status: 'UNPUBLISHED', listingStatus: 'ENDED', quantity: 1, price: '185.15',
};
const verified = {
  command: 'restock-offer', status: 'verified', sku: target.sku,
  offerId: target.offerId, listingId: '147000000002',
};
const verifiedAbsent = {
  ...verified, command: 'verify-previous-restock', status: 'verified-absent', listingId: target.listingId,
};

function harness(argv: readonly string[] | null = armed, principal: ApiPrincipal = session) {
  const runStep = vi.fn<StepRunner>().mockResolvedValue({ json: verified });
  const refreshCatalog = vi.fn(async () => undefined);
  const app = express();
  app.use('/api', createApiKeyAuth({
    production: () => true, testMode: () => false,
    sessionTokenVerifier: async token => token === 'session' ? principal : null,
  }));
  app.use('/api', writerQuarantineMiddleware);
  app.post(route, listingDraftJsonParser);
  app.use(listingDraftJsonErrorHandler);
  app.use(createListingPublishRouter({ restockArgv: argv, runStep, refreshCatalog }));
  async function request(body: unknown = target, path = route, method = 'POST', token = 'session', extra = {}) {
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, body: JSON.stringify({ restockOffer: body, ...extra }),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      });
      return { status: response.status, body: await response.json() };
    } finally {
      server.close();
    }
  }
  return { request, runStep, refreshCatalog };
}

describe('signed-in relisting of a single restocked eBay offer', () => {
  it('mounts the strict parser after quarantine and before the relist router', () => {
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const parser = source.indexOf("app.post('/api/listing-publish', listingDraftJsonParser);");
    const quarantine = source.indexOf("app.use('/api', writerQuarantineMiddleware);");
    expect(quarantine).toBeGreaterThan(-1);
    expect(parser).toBeGreaterThan(quarantine);
    expect(source.indexOf('app.use(listingPublishRoutes);')).toBeGreaterThan(parser);
  });

  it('requires a current session bound to the exact Shopify store and actor', async () => {
    const expired = harness();
    expect((await expired.request(target, route, 'POST', 'expired')).status).toBe(401);
    expect((await expired.request(target, route, 'POST', 'expired', { verifyPrevious: true })).status).toBe(401);
    expect(expired.runStep).not.toHaveBeenCalled();
    for (const override of [
      { kind: 'operator_api_key' as const }, { kind: 'test_mode' as const },
      { shopifyStoreDomain: 'other.myshopify.com' }, { subject: null }, { actorId: 'shopify-user:456' },
    ]) {
      const h = harness(armed, { ...session, ...override });
      expect(await h.request()).toMatchObject({ status: 403 });
      expect(h.runStep).not.toHaveBeenCalled();
    }
  });

  it('quarantines all variants of the write route', async () => {
    const h = harness();
    for (const path of [route + '/', route + '?confirm=1', route + '/all', '/api/Listing-Publish', '/api/listing-%70ublish', '/api/listing-relist']) {
      expect((await h.request(target, path)).status).toBe(423);
    }
    expect((await h.request(target, route, 'PUT')).status).toBe(423);
    expect(h.runStep).not.toHaveBeenCalled();
  });

  it('rejects missing, malformed, contradictory or extra target fields before invoking the CLI', async () => {
    const h = harness();
    for (const change of [
      { catalogId: '11111' }, { sku: '--confirm-sweep' }, { offerId: undefined }, { listingId: 'abc' },
      { status: 'PUBLISHED', listingStatus: 'ENDED' }, { listingStatus: 'ACTIVE' },
      { quantity: 0 }, { quantity: 1.5 }, { price: '0' }, { price: '1.333' },
      { actorDigest: 'a'.repeat(64) }, { argv: ['--confirm-sweep'] },
    ]) {
      expect(await h.request({ ...target, ...change })).toMatchObject({ status: 400, body: { code: 'RELIST_INVALID' } });
    }
    expect(h.runStep).not.toHaveBeenCalled();
    expect(h.refreshCatalog).not.toHaveBeenCalled();
  });

  it('never combines a relist with a new draft publish', async () => {
    const h = harness();
    expect((await h.request(target, route, 'POST', 'session', {
      catalogId: target.catalogId, sku: target.sku, revisionDigest: 'sha256:' + 'c'.repeat(64),
    })).status).toBe(400);
    expect(h.runStep).not.toHaveBeenCalled();
  });

  it('requires the configured inventory restock ceremony with no preselected target', async () => {
    for (const argv of [
      null, ['dist/other/index.js', ...armed.slice(1)], [armed[0], 'dispatch', ...armed.slice(2)],
      armed.map(arg => arg === 'quantity' ? 'price' : arg),
      ...['--relist-on-restock', '--confirm-sweep', '--belief-store'].map(flag => armed.filter(arg => arg !== flag)),
      [...armed, '--'], [...armed, '--restock-target={}'],
      [...armed, '--verify-previous-restock'], [...armed, '--verify-previous-restock=true'],
      [...armed, '--approved-ebay-price-cents', '82995'], [...armed, '--approved-ebay-price-cents=82995'],
    ]) {
      const h = harness(argv);
      expect(await h.request()).toMatchObject({ status: 409, body: { code: 'RELIST_DISABLED' } });
      expect(h.runStep).not.toHaveBeenCalled();
    }
  });

  it('respects the shared publish lock without releasing another operation’s lock', async () => {
    const h = harness();
    expect(tryAcquirePublishLock()).toBe(true);
    try {
      expect(await h.request()).toMatchObject({ status: 409, body: { code: 'PUBLISH_BUSY' } });
      expect(await h.request(target, route, 'POST', 'session', { verifyPrevious: true }))
        .toMatchObject({ status: 409, body: { code: 'PUBLISH_BUSY' } });
      expect(h.runStep).not.toHaveBeenCalled();
      expect(tryAcquirePublishLock()).toBe(false);
    } finally {
      releasePublishLock();
    }
  });

  it('requires explicit verification of an unpublished target and rejects extra fields before dispatch', async () => {
    const h = harness();
    for (const extra of [
      { verifyPrevious: false }, { verifyPrevious: 1 }, { verifyPrevious: 'true' }, { verifyPrevious: null },
      { verifyPrevious: true, sku: target.sku }, { verifyPrevious: true, actorDigest: 'a'.repeat(64) },
      { verifyPrevious: true, restockOffer: undefined, catalogId: target.catalogId, sku: target.sku },
    ]) {
      expect(await h.request(target, route, 'POST', 'session', extra))
        .toMatchObject({ status: 400, body: { code: 'RELIST_INVALID' } });
    }
    const published = { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' };
    expect(await h.request(published, route, 'POST', 'session', { verifyPrevious: true }))
      .toMatchObject({ status: 400, body: { code: 'RELIST_INVALID' } });
    expect(h.runStep).not.toHaveBeenCalled();
  });

  it('verifies one matching prior attempt without initiating a relist', async () => {
    const h = harness();
    h.runStep.mockResolvedValue({ json: { ...verifiedAbsent, jobId: 'private' } });
    expect(await h.request(target, route, 'POST', 'session', { verifyPrevious: true })).toEqual({
      status: 200, body: { status: 'verified-absent', listingId: target.listingId },
    });
    const actorDigest = createHash('sha256').update(session.actorId).digest('hex');
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(h.runStep).toHaveBeenCalledWith([
      ...armed, '--restock-target', JSON.stringify({ ...target, actorDigest }), '--verify-previous-restock',
    ]);
    expect(h.refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('keeps a previous attempt blocked on any unverified or mismatched result', async () => {
    for (const json of [
      null, verified, { ...verifiedAbsent, command: 'restock-offer' }, { ...verifiedAbsent, status: 'verified' },
      { ...verifiedAbsent, sku: 'OTHER' }, { ...verifiedAbsent, offerId: '888' }, { ...verifiedAbsent, listingId: '888' },
      { status: 'denied', code: 'RESTOCK_PREVIOUS_UNVERIFIED', message: 'private' },
      { status: 'denied', code: 'RESTOCK_READ_FAILED', detail: 'private' },
      { status: 'pending', code: 'RESTOCK_WAIT_FOR_VERIFICATION' },
    ]) {
      const h = harness();
      h.runStep.mockResolvedValue({ json });
      expect(await h.request(target, route, 'POST', 'session', { verifyPrevious: true })).toEqual({
        status: 409, body: { code: 'RESTOCK_PREVIOUS_UNVERIFIED', error: expect.stringContaining('Seller Hub') },
      });
      expect(h.runStep).toHaveBeenCalledTimes(1);
    }
  });

  it('explains the wait and keeps verification failures blocked without replaying them', async () => {
    const h = harness();
    h.runStep.mockResolvedValueOnce({ json: { status: 'denied', code: 'RESTOCK_WAIT_FOR_VERIFICATION' } })
      .mockRejectedValueOnce(new Error('timeout'));
    expect(await h.request(target, route, 'POST', 'session', { verifyPrevious: true })).toEqual({
      status: 409, body: { code: 'RESTOCK_WAIT_FOR_VERIFICATION', error: expect.stringContaining('at least 10 minutes') },
    });
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(await h.request(target, route, 'POST', 'session', { verifyPrevious: true })).toEqual({
      status: 409, body: { code: 'RESTOCK_PREVIOUS_UNVERIFIED', error: expect.stringContaining('still blocked') },
    });
    expect(h.runStep).toHaveBeenCalledTimes(2);
  });

  it.each([target, { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' }])(
    'binds one $status offer and the authenticated actor to a single invocation', async body => {
      const h = harness();
      const listingId = body.status === 'PUBLISHED' ? body.listingId : verified.listingId;
      h.runStep.mockResolvedValue({ json: { ...verified, listingId } });
      expect(await h.request(body)).toEqual({ status: 200, body: { status: 'verified', listingId } });
      const actorDigest = createHash('sha256').update(session.actorId).digest('hex');
      expect(h.runStep).toHaveBeenCalledTimes(1);
      expect(h.runStep).toHaveBeenCalledWith([...armed, '--restock-target', JSON.stringify({ ...body, actorDigest })]);
      expect(h.refreshCatalog).toHaveBeenCalledTimes(1);
    },
  );

  it('requires the original listing ID after a quantity-only restock', async () => {
    const h = harness();
    const published = { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' };
    expect(await h.request(published)).toEqual({ status: 202, body: { status: 'pending', listingId: null } });
    expect(h.runStep).toHaveBeenCalledTimes(1);
  });

  it.each(['RESTOCK_PRICE_UNCONFIRMED', 'RESTOCK_STOCK_UNCONFIRMED', 'RESTOCK_PUBLISH_UNCONFIRMED', 'RESTOCK_LIVE_UNCONFIRMED'])(
    'returns only the pending stage for the matching offer (%s)', async code => {
      const h = harness();
      h.runStep.mockResolvedValue({ json: {
        ...verified, status: 'pending', listingId: null, code, message: 'private detail', jobId: 'private',
      } });
      expect(await h.request()).toEqual({ status: 202, body: { status: 'pending', listingId: null, code } });
      expect(h.runStep).toHaveBeenCalledTimes(1);
      expect(h.refreshCatalog).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps missing, stale, malformed and unknown replies pending and never replays them', async () => {
    const pending = { ...verified, status: 'pending', listingId: null, code: 'RESTOCK_STOCK_UNCONFIRMED' };
    for (const json of [
      { ...pending, command: 'align-sweep' }, { ...pending, sku: 'OTHER-U001' },
      { ...pending, offerId: '3333' }, { ...pending, listingId: '111' },
      { ...pending, code: 'RESTOCK_READ_FAILED' }, { ...pending, code: 'PRIVATE_DETAIL' },
      { ...pending, status: 'denied' },
      null, { status: 'pending' }, { status: 'denied', code: 'PRIVATE_ERROR' },
      verifiedAbsent, { status: 'denied', code: 'RESTOCK_PREVIOUS_UNVERIFIED' },
      { status: 'pending', code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 15900 },
      { status: 'denied', code: 'RESTOCK_UNKNOWN', ebayPriceCents: 15900 },
      { ...verified, command: 'align-sweep' }, { ...verified, sku: 'OLD-U001' },
      { ...verified, offerId: '3333' }, { ...verified, listingId: 'unknown' },
    ]) {
      const h = harness();
      h.runStep.mockResolvedValue({ json });
      expect(await h.request()).toEqual({ status: 202, body: { status: 'pending', listingId: null } });
      expect(h.runStep).toHaveBeenCalledTimes(1);
      expect(h.refreshCatalog).toHaveBeenCalledTimes(1);
    }
  });

  it('does not retry a timeout and releases the lock even when the refresh fails', async () => {
    const h = harness();
    h.runStep.mockRejectedValue(new Error('private timeout detail'));
    h.refreshCatalog.mockRejectedValue(new Error('refresh failed'));
    expect(await h.request()).toEqual({ status: 202, body: { status: 'pending', listingId: null } });
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(h.refreshCatalog).toHaveBeenCalledTimes(1);
    expect(tryAcquirePublishLock()).toBe(true);
    releasePublishLock();
  });

  it('returns only safe refusal messages for known pre-dispatch failures', async () => {
    for (const code of [
      'RESTOCK_TARGET_CHANGED', 'RESTOCK_OFFER_UNVERIFIED', 'REALIGN_OWNERSHIP_NOT_ESTABLISHED',
      'REALIGN_INTENT_IN_FLIGHT', 'RESTOCK_HELD',
    ]) {
      const h = harness();
      h.runStep.mockResolvedValue({ json: { status: 'denied', code, message: 'private detail' } });
      const result = await h.request();
      expect(result).toEqual({ status: 409, body: { code, error: expect.any(String) } });
      expect(JSON.stringify(result.body)).not.toContain('private detail');
      expect(h.runStep).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['RESTOCK_CATALOG_UNAVAILABLE', 'Shopify and eBay catalog'],
    ['RESTOCK_READ_FAILED', 'read the eBay offer'],
    ['RESTOCK_EBAY_AUTH', 'eBay connection'],
    ['RESTOCK_EBAY_BUSY', 'Wait a few minutes'],
    ['RESTOCK_EBAY_WARNING', 'returned a warning'],
    ['RESTOCK_OFFER_COUNT', 'exactly one eBay offer'],
    ['RESTOCK_OFFER_IDENTITY', 'matched to this SKU'],
    ['RESTOCK_OFFER_HISTORY', 'previous eBay listing ID'],
    ['RESTOCK_OFFER_STATUS', 'already live'],
    ['RESTOCK_OFFER_FORMAT', 'fixed-price offer'],
    ['RESTOCK_OFFER_TERMS', 'listing settings in Seller Hub'],
    ['RESTOCK_OFFER_HOLD', 'restrictions'],
    ['RESTOCK_PRICE_MISSING', 'valid USD price'],
    ['RESTOCK_PRICE_CHANGED', 'differs from Shopify'],
    ['RESTOCK_PRICE_OWNERSHIP', 'Price sync is paused'],
    ['RESTOCK_PRICE_TERMS', 'discount and Best Offer thresholds'],
    ['RESTOCK_PRICE_APPROVAL_CHANGED', 'start a new review'],
    ['RESTOCK_OFFER_STOCK', 'available quantity'],
  ])('explains the pre-dispatch refusal %s without exposing provider text', async (code, guidance) => {
    const h = harness();
    h.runStep.mockResolvedValue({ json: {
      status: 'denied', code, message: 'private detail', error: 'private error',
      ...(code === 'RESTOCK_PRICE_CHANGED' ? {} : { ebayPriceCents: 15900 }),
    } });
    const result = await h.request();
    expect(result).toEqual({ status: 409, body: { code, error: expect.stringContaining(guidance) } });
    expect(result.body.error).toContain('No relist was sent.');
    expect(result.body.error).not.toMatch(/private|\$/u);
    expect(h.runStep).toHaveBeenCalledTimes(1);
  });

  it('shows verified eBay cents beside the price from the approved Shopify target only', async () => {
    const h = harness();
    h.runStep.mockResolvedValue({ json: {
      status: 'denied', code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 12005,
      shopifyPrice: 'private', message: 'private detail',
    } });
    expect(await h.request({ ...target, price: '185.1' })).toEqual({
      status: 409,
      body: {
        code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 12005,
        error: 'No relist was sent. The eBay offer is $120.05 and Shopify is $185.10. Review both prices before relisting.',
      },
    });
    expect(h.runStep).toHaveBeenCalledTimes(1);
  });

  it('quotes an unpublished out-of-stock offer and only sends the old price after separate approval', async () => {
    const h = harness();
    const offer = { ...target, listingStatus: 'OUT_OF_STOCK', price: '749.95' };
    h.runStep.mockResolvedValueOnce({ json: {
      status: 'denied', code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 82995, shopifyPrice: 'private',
    } });
    expect(await h.request(offer)).toMatchObject({
      status: 409, body: {
        code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 82995, error: expect.stringContaining('$829.95 and Shopify is $749.95'),
      },
    });
    const actorDigest = createHash('sha256').update(session.actorId).digest('hex');
    const args = [...armed, '--restock-target', JSON.stringify({ ...offer, actorDigest })];
    expect(h.runStep).toHaveBeenCalledTimes(1);
    expect(h.runStep).toHaveBeenNthCalledWith(1, args);
    expect(await h.request(offer, route, 'POST', 'session', { approvedEbayPriceCents: 82995 })).toEqual({
      status: 200, body: { status: 'verified', listingId: verified.listingId },
    });
    expect(h.runStep).toHaveBeenCalledTimes(2);
    expect(h.runStep).toHaveBeenNthCalledWith(2, [...args, '--approved-ebay-price-cents', '82995']);
  });

  it('rejects malformed, equal, mixed, nested and published approvals before the CLI', async () => {
    const h = harness();
    const approval = { approvedEbayPriceCents: 82995 };
    for (const approvedEbayPriceCents of ['82995', {}, null, true, -1, 0, 1.2, 1e12, 18515]) {
      expect(await h.request(target, route, 'POST', 'session', { approvedEbayPriceCents }))
        .toMatchObject({ status: 400, body: { code: 'RELIST_INVALID' } });
    }
    for (const extra of [
      { ...approval, verifyPrevious: true }, { ...approval, price: '1' }, { ...approval, actorDigest: 'a'.repeat(64) },
      { ...approval, restockOffer: undefined, catalogId: target.catalogId, sku: target.sku },
    ]) {
      expect(await h.request(target, route, 'POST', 'session', extra)).toMatchObject({ status: 400 });
    }
    const published = { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' };
    expect(await h.request(published, route, 'POST', 'session', approval)).toMatchObject({ status: 400 });
    expect(await h.request({ ...target, ...approval })).toMatchObject({ status: 400 });
    expect(await h.request(target, route, 'POST', 'expired', approval)).toMatchObject({ status: 401 });
    expect(h.runStep).not.toHaveBeenCalled();
  });

  it('never authorizes price changes on a published offer or reuses an outdated approval', async () => {
    const h = harness();
    h.runStep.mockResolvedValue({ json: {
      status: 'denied', code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents: 82995,
    } });
    const published = { ...target, status: 'PUBLISHED', listingStatus: 'OUT_OF_STOCK' };
    const initial = await h.request(published);
    expect(initial.status).toBe(409);
    expect(initial.body).not.toHaveProperty('ebayPriceCents');
    const changed = await h.request(target, route, 'POST', 'session', { approvedEbayPriceCents: 79995 });
    expect(changed).toEqual({
      status: 409, body: { code: 'RESTOCK_PRICE_APPROVAL_CHANGED', error: expect.stringContaining('start a new review') },
    });
    expect(h.runStep).toHaveBeenCalledTimes(2);
  });

  it('does not quote malformed, out-of-range or contradictory price evidence', async () => {
    for (const ebayPriceCents of [null, '12345', {}, true, 0, -1, 12.5, NaN, Infinity, 1e12, 18515]) {
      const h = harness();
      h.runStep.mockResolvedValue({ json: { status: 'denied', code: 'RESTOCK_PRICE_CHANGED', ebayPriceCents } });
      const result = await h.request();
      expect(result.status).toBe(409);
      expect(result.body).not.toHaveProperty('ebayPriceCents');
      expect(result.body.error).not.toContain('$');
      if (ebayPriceCents === 18515) expect(result.body.error).toContain('inconsistent');
      expect(h.runStep).toHaveBeenCalledTimes(1);
    }
  });
});
