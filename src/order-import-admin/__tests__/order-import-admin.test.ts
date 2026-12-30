/**
 * Contract tests for the isolated order-import operator CLI. Everything runs
 * against a real on-disk production-scoped migration store; only the eBay and
 * Shopify HTTP transports are faked (the real bounded adapters run against
 * fixture responses). No network access of any kind occurs, and no test can
 * create a real Shopify order.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMigrationStore,
  deriveExternalIdentityKey,
  deriveScopeKey,
  MigrationStoreError,
  openMigrationStore,
  openMigrationStoreReadOnly,
  sha256Digest,
  type IntegrationScope,
} from '../../migration-store/index.js';
import { readIncidentLedgerSignalsReadOnly } from '../../migration-store/projection.js';
import { LISTING_DRAFT_SCOPE } from '../../listing-control-config.js';
import { PRODUCT_PIPELINE_SHOPIFY_IDENTITY } from '../../shopify/production-identity.js';
import {
  createEbayOrderReadAdapter,
  exchangeOrderImportEbayToken,
  EbayOrderReadError,
  EBAY_ORDER_TOKEN_SCOPES,
} from '../ebay-order-adapter.js';
import { createShopifyOrderAdapter } from '../shopify-order-adapter.js';
import { selectedShippingService, shipStationMethod } from '../shipping-service.js';
import { buildOrderImportAdminProgram, type OrderImportAdminIo } from '../program.js';

const MIGRATION_SCOPE: IntegrationScope = {
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
};
const SCOPE_KEY = deriveScopeKey(MIGRATION_SCOPE);
const SHOPIFY_URL = `https://${PRODUCT_PIPELINE_SHOPIFY_IDENTITY.storeDomain}`
  + `/admin/api/${PRODUCT_PIPELINE_SHOPIFY_IDENTITY.adminApiVersion}/graphql.json`;

const ORDER_ID = '11-11111-11111';
const PRE_ORDER_ID = '22-22222-22222';
const EQUAL_ORDER_ID = '33-33333-33333';
const LATER_ORDER_ID = '44-44444-44444';
const SKU = 'CAN3570-U119';
const VARIANT_GID = 'gid://shopify/ProductVariant/55396000563491';
const BOUNDARY_UTC = '2026-08-19T18:00:00.000Z';

// Fixture PII that must never reach the durable store, stdout, or stderr.
const PII_FULL_NAME = 'Fixture Buyer Name';
const PII_STREET = '123 Fixture Street';
const PII_EMAIL = 'fixture-buyer@example.com';
const PII_PHONE = '555-0100';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function digest(label: string): string {
  return sha256Digest(label);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function ebayOrderFixture(orderId: string, creationDate: string): Record<string, unknown> {
  return {
    orderId,
    creationDate,
    orderFulfillmentStatus: 'NOT_STARTED',
    orderPaymentStatus: 'PAID',
    pricingSummary: { total: { value: '129.95', currency: 'USD' } },
    lineItems: [{
      lineItemId: `li-${orderId}`,
      sku: SKU,
      title: 'Canon EF 35-70mm Lens',
      quantity: 1,
      lineItemCost: { value: '119.95', currency: 'USD' },
    }],
    buyer: { username: 'fixture_buyer' },
    fulfillmentStartInstructions: [{
      shippingStep: {
        shipTo: {
          fullName: PII_FULL_NAME,
          email: PII_EMAIL,
          primaryPhone: { phoneNumber: PII_PHONE },
          contactAddress: {
            addressLine1: PII_STREET,
            city: 'Salt Lake City',
            stateOrProvince: 'UT',
            postalCode: '84101',
            countryCode: 'US',
          },
        },
      },
    }],
  };
}

type World = {
  migrationDatabasePath: string;
  setClock: (iso: string) => void;
  ebayListOrders: Array<Record<string, unknown>>;
  ebayOrderDetails: Map<string, Record<string, unknown>>;
  ebayUrls: string[];
  shopifyScopes: string[];
  ordersByTag: Map<string, string[]>;
  ordersBySourceIdentifier: Map<string, string[]>;
  variantsBySku: Map<string, string>;
  orderCreateCalls: Array<Record<string, any>>;
  orderCreateBehavior: { mode: 'success' | 'user_errors' | 'transport_error' | 'created_not_indexed' };
  stdout: string[];
  stderr: string[];
  exitCodes: number[];
  buildProgram: () => ReturnType<typeof buildOrderImportAdminProgram>;
  run: (argv: string[]) => Promise<void>;
  lastStdout: () => Record<string, any>;
  lastStderr: () => Record<string, any>;
};

function createWorld(tickIntervalMs = 1_000): World {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'order-import-admin-'));
  fs.chmodSync(root, 0o700);
  roots.push(root);
  const migrationDatabasePath = path.join(root, 'migration-state.sqlite');
  createMigrationStore({
    databasePath: migrationDatabasePath,
    scope: MIGRATION_SCOPE,
    createdAtUtc: '2026-08-19T17:00:00.000Z',
  }).close();

  let tickMs = Date.parse('2026-08-19T18:00:00.000Z');
  const now = (): Date => new Date(tickMs += tickIntervalMs);
  const setClock = (iso: string): void => {
    tickMs = Math.max(tickMs, Date.parse(iso));
  };

  const world: World = {
    migrationDatabasePath,
    setClock,
    ebayListOrders: [],
    ebayOrderDetails: new Map(),
    ebayUrls: [],
    shopifyScopes: ['read_products', 'read_orders', 'read_inventory', 'write_orders'],
    ordersByTag: new Map(),
    ordersBySourceIdentifier: new Map(),
    variantsBySku: new Map(),
    orderCreateCalls: [],
    orderCreateBehavior: { mode: 'success' },
    stdout: [],
    stderr: [],
    exitCodes: [],
    buildProgram: () => buildOrderImportAdminProgram(),
    run: async () => undefined,
    lastStdout: () => {
      expect(world.stdout.length).toBeGreaterThan(0);
      return JSON.parse(world.stdout[world.stdout.length - 1]!) as Record<string, any>;
    },
    lastStderr: () => {
      expect(world.stderr.length).toBeGreaterThan(0);
      return JSON.parse(world.stderr[world.stderr.length - 1]!) as Record<string, any>;
    },
  };

  const ebayFetch: typeof fetch = async (input) => {
    const url = String(input);
    world.ebayUrls.push(url);
    if (url.startsWith('https://api.ebay.com/sell/fulfillment/v1/order?')) {
      return jsonResponse({ orders: world.ebayListOrders });
    }
    const single = url.match(/^https:\/\/api\.ebay\.com\/sell\/fulfillment\/v1\/order\/([^?/]+)$/);
    if (single) {
      const detail = world.ebayOrderDetails.get(decodeURIComponent(single[1]!));
      return detail ? jsonResponse(detail) : jsonResponse({ error: 'not found' }, 404);
    }
    throw new Error(`unexpected eBay URL: ${url}`);
  };

  const shopifyFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url !== SHOPIFY_URL) throw new Error(`unexpected Shopify URL: ${url}`);
    const body = JSON.parse(String(init?.body)) as {
      operationName: string;
      variables: Record<string, any>;
    };
    if (body.operationName === 'OrderImportPreflight') {
      return jsonResponse({
        data: {
          shop: {
            id: PRODUCT_PIPELINE_SHOPIFY_IDENTITY.shopGid,
            myshopifyDomain: PRODUCT_PIPELINE_SHOPIFY_IDENTITY.storeDomain,
          },
          currentAppInstallation: {
            accessScopes: world.shopifyScopes.map((handle) => ({ handle })),
          },
        },
      });
    }
    if (body.operationName === 'OrderImportOrdersByTag') {
      const match = /^tag:'(.+)'$/.exec(String(body.variables.query));
      const gids = match ? world.ordersByTag.get(match[1]!) ?? [] : [];
      return jsonResponse({ data: { orders: {
        nodes: gids.map((id) => ({ id, tags: [match![1]!], sourceIdentifier: null })),
        pageInfo: { hasNextPage: false },
      } } });
    }
    if (body.operationName === 'OrderImportOrdersBySourceIdentifier') {
      const match = /^source_identifier:(.+)$/.exec(String(body.variables.query));
      const gids = match ? world.ordersBySourceIdentifier.get(match[1]!) ?? [] : [];
      return jsonResponse({ data: { orders: {
        nodes: gids.map((id) => ({ id, tags: [], sourceIdentifier: match![1]! })),
        pageInfo: { hasNextPage: false },
      } } });
    }
    if (body.operationName === 'OrderImportVariantBySku') {
      const match = /^sku:'(.+)'$/.exec(String(body.variables.query));
      const gid = match ? world.variantsBySku.get(match[1]!) : undefined;
      return jsonResponse({
        data: {
          productVariants: { nodes: gid ? [{ id: gid, sku: match![1]! }] : [] },
        },
      });
    }
    if (body.operationName === 'OrderImportCreate') {
      world.orderCreateCalls.push(body.variables.order as Record<string, any>);
      const mode = world.orderCreateBehavior.mode;
      if (mode === 'transport_error') return jsonResponse({ error: 'boom' }, 500);
      if (mode === 'user_errors') {
        return jsonResponse({
          data: {
            orderCreate: {
              order: null,
              userErrors: [{ field: ['order'], message: 'rejected by fixture' }],
            },
          },
        });
      }
      const gid = `gid://shopify/Order/${9000 + world.orderCreateCalls.length}`;
      if (mode === 'success') {
        const tags = (body.variables.order as { tags: string[] }).tags;
        const tag = tags.find((value) => value.startsWith('eBay-'))!;
        world.ordersByTag.set(tag, [...(world.ordersByTag.get(tag) ?? []), gid]);
        const sourceIdentifier = (body.variables.order as { sourceIdentifier: string })
          .sourceIdentifier;
        world.ordersBySourceIdentifier.set(sourceIdentifier, [
          ...(world.ordersBySourceIdentifier.get(sourceIdentifier) ?? []), gid,
        ]);
      }
      return jsonResponse({ data: { orderCreate: { order: { id: gid }, userErrors: [] } } });
    }
    throw new Error(`unexpected Shopify operation: ${body.operationName}`);
  };

  const io: OrderImportAdminIo = {
    stdout: (message) => world.stdout.push(message),
    stderr: (message) => world.stderr.push(message),
    setExitCode: (code) => world.exitCodes.push(code),
  };
  world.buildProgram = () => buildOrderImportAdminProgram({
    createEbayAdapter: () => createEbayOrderReadAdapter({
      fetchImpl: ebayFetch,
      getAccessToken: async () => 'transient-ebay-test-token',
    }),
    createShopifyAdapter: () => createShopifyOrderAdapter({
      fetchImpl: shopifyFetch,
      readRetryPauseMs: 0,
      getAccessToken: async () => 'shopify-offline-test-token',
    }),
    now,
    io,
  });
  world.run = async (argv: string[]): Promise<void> => {
    await world.buildProgram().parseAsync(argv, { from: 'user' });
  };
  return world;
}

async function establishOwnership(world: World): Promise<void> {
  await world.run(['establish-ownership',
    '--migration-store', world.migrationDatabasePath,
    '--confirm-scope', SCOPE_KEY,
    '--baseline-evidence', digest('marketplace-connect-order-import-baseline'),
    '--mc-disabled-evidence', digest('marketplace-connect-order-import-disabled-proof'),
  ]);
}

async function establishWatermark(world: World, boundary = BOUNDARY_UTC): Promise<void> {
  await world.run(['establish-watermark',
    '--migration-store', world.migrationDatabasePath,
    '--confirm-scope', SCOPE_KEY,
    '--boundary', boundary,
    '--accepted-evidence', digest('accepted-watermark-packet'),
  ]);
}

function ebayOrderIdentityKey(orderId: string): string {
  return deriveExternalIdentityKey({
    platform: 'ebay',
    kind: 'order',
    bindingKey: `ebay-order:${orderId}`,
    environment: MIGRATION_SCOPE.ebayEnvironment,
    sellerId: MIGRATION_SCOPE.ebaySellerId,
    marketplaceId: MIGRATION_SCOPE.ebayMarketplaceId,
    externalId: orderId,
  });
}

function expectMigrationError(operation: () => unknown, code: MigrationStoreError['code']): void {
  let caught: unknown;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MigrationStoreError);
  expect((caught as MigrationStoreError).code).toBe(code);
}

describe('order-import operator CLI', () => {
  it('establishes the ownership chain idempotently and the watermark under the clamp', async () => {
    const world = createWorld();

    await establishOwnership(world);
    expect(world.lastStdout()).toMatchObject({
      command: 'establish-ownership',
      status: 'established',
      version: 3,
      externalWritesPerformed: 0,
    });

    // Idempotent continuation: a second run is already-established.
    await establishOwnership(world);
    expect(world.lastStdout()).toMatchObject({
      status: 'already-established',
      version: 3,
    });

    // Two-hour-old boundary violates the store's one-hour no-backfill clamp;
    // the fixed store error is surfaced verbatim.
    world.setClock('2026-08-19T20:00:00.000Z');
    await establishWatermark(world, '2026-08-19T18:00:00.000Z');
    expect(world.lastStderr()).toMatchObject({
      command: 'establish-watermark',
      status: 'denied',
      code: 'MIGRATION_STORE_INVALID_INPUT',
    });
    expect(String(world.lastStderr().storeMessage)).toMatch(/one-hour no-backfill clamp/);

    // A thirty-minute-old boundary satisfies the clamp.
    await establishWatermark(world, '2026-08-19T19:30:00.000Z');
    expect(world.lastStdout()).toMatchObject({
      command: 'establish-watermark',
      status: 'established',
      eventField: 'creationDate',
      boundaryMode: 'exclusive',
      boundaryExclusiveUtc: '2026-08-19T19:30:00.000Z',
    });

    // One watermark per scope forever.
    await establishWatermark(world, '2026-08-19T19:45:00.000Z');
    expect(world.lastStderr()).toMatchObject({ code: 'MIGRATION_STORE_CONFLICT' });
  });

  it('poll records eligible and permanently-ineligible observations and never a PII byte', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');

    world.ebayListOrders = [
      ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'),
      ebayOrderFixture(PRE_ORDER_ID, '2026-08-19T17:30:00.000Z'),
      ebayOrderFixture(EQUAL_ORDER_ID, BOUNDARY_UTC),
    ];
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);
    const polled = world.lastStdout();
    expect(polled).toMatchObject({
      command: 'poll',
      status: 'polled',
      watermarkBoundaryExclusiveUtc: BOUNDARY_UTC,
      counts: {
        fetched: 3,
        recordedEligible: 1,
        recordedPermanentlyIneligible: 2,
        skippedAlreadyObserved: 0,
      },
      externalCommerceWritesAttempted: 0,
    });
    expect(polled.eligibleOrders).toEqual([
      { orderId: ORDER_ID, creationDateUtc: '2026-08-19T18:00:30.000Z' },
    ]);
    // The poll filter starts exactly at the watermark boundary.
    expect(world.ebayUrls[0]).toContain(`filter=creationdate:%5B${BOUNDARY_UTC}..%5D`);
    expect(world.ebayUrls[0]).toContain('limit=10');

    // At-or-before-boundary orders can NEVER produce an import intent.
    const store = openMigrationStore({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      for (const deniedOrderId of [PRE_ORDER_ID, EQUAL_ORDER_ID]) {
        expectMigrationError(() => store.createIdempotencyIntent({
          action: 'import_shopify_order',
          sourceIdentityKey: ebayOrderIdentityKey(deniedOrderId),
          targetIdentityKey: null,
          desiredStateDigest: digest(`denied:${deniedOrderId}`),
          createdAtUtc: '2026-08-19T18:20:00.000Z',
          audit: {
            eventId: `intent:denied:${deniedOrderId}`,
            occurredAtUtc: '2026-08-19T18:20:00.000Z',
          },
        }), 'WATERMARK_REQUIRED');
      }
      expect(store.getCounts()).toMatchObject({
        order_observations: 3,
        order_observation_resolutions: 2,
        idempotency_intents: 0,
      });
      expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    } finally {
      store.close();
    }

    // A second poll of the same provider window skips gracefully.
    world.setClock('2026-08-19T18:21:00.000Z');
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);
    expect(world.lastStdout()).toMatchObject({
      status: 'polled',
      counts: {
        fetched: 3,
        recordedEligible: 0,
        recordedPermanentlyIneligible: 0,
        skippedAlreadyObserved: 3,
      },
    });
    expect((world.lastStdout().skipped as Array<Record<string, unknown>>)
      .every((entry) => entry.status === 'SKIPPED_ALREADY_OBSERVED')).toBe(true);

    // A new order cannot be recorded while the previous page still has an
    // unresolved eligible observation: fail closed, never silently drop.
    world.ebayListOrders.push(ebayOrderFixture(LATER_ORDER_ID, '2026-08-19T18:10:00.000Z'));
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);
    expect(world.lastStdout()).toMatchObject({
      status: 'blocked',
      code: 'POLL_PREVIOUS_PAGE_UNRESOLVED',
      pendingPreIntentOrderIds: [ORDER_ID],
    });
    expect(world.exitCodes.at(-1)).toBe(1);

    // No fixture PII anywhere: not in the durable bytes, not in the output.
    const rawBytes = fs.readFileSync(world.migrationDatabasePath).toString('utf8');
    const emitted = world.stdout.join('\n') + world.stderr.join('\n');
    for (const pii of [PII_FULL_NAME, PII_STREET, PII_EMAIL, PII_PHONE, 'fixture_buyer']) {
      expect(rawBytes).not.toContain(pii);
      expect(emitted).not.toContain(pii);
    }
  });

  it('resumes only recent open-page observations without an intent and admits five per rolling hour', async () => {
    const world = createWorld(1);
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:10:00.000Z');
    const ids = Array.from({ length: 7 }, (_, i) => `19-15430-7770${i}`);
    for (const id of [...ids].reverse()) {
      const order = ebayOrderFixture(id, `2026-08-19T18:03:0${ids.indexOf(id)}.000Z`);
      world.ebayListOrders.push(order);
      world.ebayOrderDetails.set(id, order);
    }
    world.variantsBySku.set(SKU, VARIANT_GID);
    const poll = () => world.run(['poll', '--migration-store', world.migrationDatabasePath, '--max-orders', '10']);
    const attempt = (id: string) => world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', id, '--confirm-lightspeed']);
    await poll();
    for (let i = 0; i < 5; i++) {
      world.setClock(`2026-08-19T18:${12 + i}:00.000Z`);
      await attempt(ids[i]!);
      expect(world.lastStdout().providerDispatchReported).toBe(true);
      if (i === 0) {
        await attempt(ids[1]!);
        expect(world.lastStderr().code).toBe('MIGRATION_STORE_ORDER_RATE_LIMITED');
        expect(world.orderCreateCalls).toHaveLength(1);
      }
    }
    await attempt(ids[5]!);
    expect(world.lastStderr().code).toBe('MIGRATION_STORE_ORDER_RATE_LIMITED');
    expect(world.orderCreateCalls).toHaveLength(5);
    const signal = readIncidentLedgerSignalsReadOnly({
      databasePath: world.migrationDatabasePath, sinceUtc: BOUNDARY_UTC,
    })?.oldestUnresolvedOrder;
    expect(signal).toMatchObject({
      orderId: ids[5], sourceCreatedMs: Date.parse('2026-08-19T18:03:05.000Z'),
      fifthLatestIntentMs: expect.any(Number),
    });
    await poll();
    expect(world.lastStdout().pendingPreIntentOrderIds).toEqual(ids.slice(5));
    world.setClock('2026-08-19T19:13:00.000Z');
    await attempt(ids[5]!);
    expect(world.orderCreateCalls).toHaveLength(6);
    world.setClock('2026-08-20T18:04:00.000Z');
    await poll();
    expect(world.lastStdout().pendingPreIntentOrderIds).toEqual([]);
  });

  it.each([
    { cost: '14.95', discount: undefined, expected: '14.95', amount: '74.90' },
    { cost: '14.95', discount: '-4.96', expected: '9.99', amount: '69.94' },
    { cost: '14.95', discount: '-14.95', expected: null, amount: '59.95' },
    { cost: '0.0', discount: undefined, expected: null, amount: '59.95' },
    { cost: undefined, discount: undefined, expected: '14.95', amount: '194.80' },
  ])('imports one net shipping line from fresh order data ($cost, $discount)', async ({
    cost, discount, expected, amount,
  }) => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    const order = ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z');
    const usd = (value: string) => ({ value, currency: 'USD' });
    world.ebayListOrders = [order];
    const line = {
      lineItemId: 'fixture-line', sku: SKU, title: 'Camera', quantity: 1,
      lineItemCost: usd('59.95'), deliveryCost: { shippingCost: usd('14.95') },
    };
    const lines = cost === undefined ? [
      { ...line, quantity: 2, lineItemCost: usd('119.90'), deliveryCost: { shippingCost: usd('10.00') } },
      { ...line, lineItemId: 'second-line', deliveryCost: {
        shippingCost: usd('5.95'), discountAmount: usd('1.00'),
      } },
    ] : [line];
    world.ebayOrderDetails.set(ORDER_ID, {
      ...order,
      pricingSummary: {
        total: usd(cost === undefined ? '194.80' : '80.99'),
        deliveryCost: cost === undefined ? undefined : usd(cost),
        deliveryDiscount: discount === undefined ? undefined : usd(discount),
      },
      lineItems: lines,
    });
    world.variantsBySku.set(SKU, VARIANT_GID);
    await world.run(['poll', '--migration-store', world.migrationDatabasePath, '--max-orders', '10']);
    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.orderCreateCalls).toHaveLength(1);
    const input = world.orderCreateCalls[0]!;
    expect(input.lineItems).toMatchObject(lines.map(({ quantity }) => ({
      quantity, priceSet: { shopMoney: { amount: '59.95' } },
    })));
    expect(input.shippingLines).toEqual(expected === null ? undefined : [{
      title: 'eBay shipping', priceSet: { shopMoney: { amount: expected, currencyCode: 'USD' } },
    }]);
    expect(input.transactions).toEqual([{
      gateway: 'ebay', kind: 'SALE', status: 'SUCCESS',
      amountSet: { shopMoney: { amount, currencyCode: 'USD' } },
    }]);
    expect(input.financialStatus).toBeUndefined();
  });

  async function importWithPricing(overrides: Record<string, unknown>) {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    const order = ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z');
    world.ebayListOrders = [order];
    world.ebayOrderDetails.set(ORDER_ID, { ...order, ...overrides });
    world.variantsBySku.set(SKU, VARIANT_GID);
    await world.run(['poll', '--migration-store', world.migrationDatabasePath, '--max-orders', '10']);
    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    return world;
  }

  const usdMoney = (value: string) => ({ value, currency: 'USD' });
  const paidLine = { lineItemId: 'first', sku: SKU, title: 'Camera', quantity: 1, lineItemCost: usdMoney('119.95') };

  it.each([
    ['FedEx2Day', 'FEDEX', 'FedEx 2Day'],
    ['UPS2ndDay', 'UPS', 'UPS 2nd Day Air'],
    ['2ND_DAY_AIR', 'UPS', 'UPS 2nd Day Air'],
    ['USPSPriority', 'USPS', 'USPS Priority Mail'],
    ['USPSGroundAdvantage', undefined, 'USPS Ground Advantage'],
    ['ShippingMethodStandard', undefined, 'Standard Shipping'],
    ['ExpeditedShipping', undefined, 'Expedited Shipping'],
    ['2_DAY', undefined, '2-Day Shipping'],
  ])('recognizes eBay service %s without inferring a speed', (shippingServiceCode, shippingCarrierCode, expected) => {
    expect(selectedShippingService([{ shippingStep: { shippingServiceCode, shippingCarrierCode } }])).toBe(expected);
  });

  it.each([
    ['2ND_DAY_AIR', 'UPS', '2 Day Air'],
    ['UPS2DayAirAM', 'UPS', '2 Day Air'],
    ['FedEx2DayAM', 'FEDEX', '2 Day Air'],
    ['2_DAY', undefined, '2 Day Air'],
    ['TwoDayShipping', undefined, '2 Day Air'],
    ['2 Day Air', undefined, '2 Day Air'],
    ['UPS 3 Day Select', undefined, '3 Day Ground'],
    ['3RD_DAY', 'UPS', '3 Day Ground'],
    ['FedExExpressSaver', 'FEDEX', '3 Day Ground'],
    ['ThreeDayShipping', undefined, '3 Day Ground'],
    ['3 Day Ground', undefined, '3 Day Ground'],
    ['UPSNextDay', 'UPS', 'next day air'],
    ['NEXT_DAY_AIR_SAVER', 'UPS', 'next day air'],
    ['UPSNextDayAirEarlyAM', 'UPS', 'next day air'],
    ['FedExPriorityOvernight', 'FEDEX', 'next day air'],
    ['STANDARD_OVERNIGHT', 'FEDEX', 'next day air'],
    ['ShippingMethodOvernight', undefined, 'next day air'],
    ['OneDayShipping', undefined, 'next day air'],
    ['next day air', undefined, 'next day air'],
    ['UPS_GROUND', 'UPS', '3 Day Ground'],
    ['Ground', 'UPS', '3 Day Ground'],
    ['UPSGround', 'FEDEX', null],
    ['Ground', undefined, null],
    ['ShippingMethodStandard', undefined, null],
    ['USPSGroundAdvantage', 'USPS', null],
    ['FedExGround', 'FEDEX', null],
    ['USPSPriorityMailExpress', 'USPS', null],
    ['FedExInternationalPriority', 'FEDEX', null],
    ['ExpeditedShipping', 'UPS', null],
    ['UPSNextDayAir', 'USPS', null],
    ['future-2-day', undefined, null],
  ] as const)('routes only known service %s with carrier %s', (shippingServiceCode, shippingCarrierCode, expected) => {
    const service = selectedShippingService([{ shippingStep: { shippingServiceCode, shippingCarrierCode } }]);
    expect(shipStationMethod(service)).toBe(expected);
  });

  it.each([
    ['UPS2ndDay', 'UPS 2nd Day Air', '2 Day Air'],
    ['FedEx2Day', 'FedEx 2Day', '2 Day Air'],
    ['UPSGround', 'UPS Ground', '3 Day Ground'],
    ['UPS3rdDay', 'UPS 3 Day Select', '3 Day Ground'],
    ['UPSNextDayAir', 'UPS Next Day Air', 'next day air'],
  ])('sends the exact ShipStation title and code for %s and records the net charge once', async (shippingServiceCode, original, method) => {
    const world = await importWithPricing({
      fulfillmentStartInstructions: [{
        shippingStep: { shippingServiceCode },
      }],
      pricingSummary: {
        deliveryCost: usdMoney('24.95'), deliveryDiscount: usdMoney('-5.00'), total: usdMoney('149.90'),
      },
    });
    expect(world.orderCreateCalls).toHaveLength(1);
    const input = world.orderCreateCalls[0]!;
    expect(input.shippingLines).toEqual([{
      title: method, code: method, priceSet: { shopMoney: { amount: '19.95', currencyCode: 'USD' } },
    }]);
    expect(input.transactions).toEqual([{
      gateway: 'ebay', kind: 'SALE', status: 'SUCCESS',
      amountSet: { shopMoney: { amount: '139.90', currencyCode: 'USD' } },
    }]);
    expect(input.shippingAddress).toBeUndefined();
    expect(input.customAttributes).toContainEqual({ key: 'eBay shipping service', value: original });
    expect(input.note).toBeUndefined();
    expect(world.lastStdout().status).toBe('imported-and-reconciled');
    expect(world.ebayUrls).toHaveLength(2);
    // A service change can never create a second order.
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr().code).toBe('IMPORT_ALREADY_LINKED');
    expect(world.orderCreateCalls).toHaveLength(1);
  });

  it('keeps a fully discounted shipping method visible without adding a shipping charge', async () => {
    const world = await importWithPricing({
      fulfillmentStartInstructions: [{ shippingStep: {
        shippingServiceCode: 'UPS2ndDay', shipTo: { fullName: PII_FULL_NAME },
      } }],
      pricingSummary: { deliveryCost: usdMoney('19.95'), deliveryDiscount: usdMoney('-19.95'), total: usdMoney('119.95') },
    });
    const input = world.orderCreateCalls[0]!;
    expect(input.shippingLines).toEqual([{
      title: '2 Day Air', code: '2 Day Air', priceSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
    }]);
    expect(input.customAttributes).toContainEqual({ key: 'eBay shipping service', value: 'UPS 2nd Day Air' });
    expect(input.transactions[0].amountSet.shopMoney.amount).toBe('119.95');
    expect(input.shippingAddress).toMatchObject({ lastName: 'Name' });
    expect(world.stdout.join('')).not.toContain(PII_FULL_NAME);
  });

  it('routes free UPS Ground through ShipStation without increasing the sale', async () => {
    const world = await importWithPricing({
      fulfillmentStartInstructions: [{ shippingStep: { shippingCarrierCode: 'UPS', shippingServiceCode: 'Ground' } }],
      pricingSummary: { deliveryCost: usdMoney('0.00'), total: usdMoney('119.95') },
    });
    const input = world.orderCreateCalls[0]!;
    expect(input.shippingLines).toEqual([{
      title: '3 Day Ground', code: '3 Day Ground', priceSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
    }]);
    expect(input.customAttributes).toContainEqual({ key: 'eBay shipping service', value: 'UPS Ground' });
    expect(input.transactions[0].amountSet.shopMoney.amount).toBe('119.95');
  });

  it('keeps unrelated paid and free methods unchanged', async () => {
    const fulfillmentStartInstructions = [{ shippingStep: { shippingServiceCode: 'USPSPriority' } }];
    const paid = await importWithPricing({
      fulfillmentStartInstructions,
      pricingSummary: { deliveryCost: usdMoney('9.95'), total: usdMoney('129.90') },
    });
    expect(paid.orderCreateCalls[0].shippingLines).toEqual([{
      title: 'USPS Priority Mail (eBay)', priceSet: { shopMoney: { amount: '9.95', currencyCode: 'USD' } },
    }]);
    expect(paid.orderCreateCalls[0].customAttributes).toHaveLength(2);
    const free = await importWithPricing({
      fulfillmentStartInstructions,
      pricingSummary: { deliveryCost: usdMoney('0.00'), total: usdMoney('119.95') },
    });
    expect(free.orderCreateCalls[0].shippingLines).toBeUndefined();
    expect(free.orderCreateCalls[0].customAttributes).toContainEqual({
      key: 'eBay shipping service', value: 'USPS Priority Mail',
    });
  });

  it.each(['FedExGround', 'FedEx2Day'])('keeps one neutral shipping line when UPS2ndDay conflicts with %s', async other => {
    const step = (shippingServiceCode: unknown) => ({ shippingStep: { shippingServiceCode } });
    const world = await importWithPricing({
      fulfillmentStartInstructions: [step('UPS2ndDay'), step(other)],
      pricingSummary: { deliveryCost: usdMoney('9.95'), total: usdMoney('129.90') },
    });
    expect(world.orderCreateCalls[0].shippingLines).toEqual([{
      title: 'eBay shipping', priceSet: { shopMoney: { amount: '9.95', currencyCode: 'USD' } },
    }]);
    expect(selectedShippingService([step('FedEx2Day'), step('FEDEX_2_DAY')])).toBe('FedEx 2Day');
    expect(selectedShippingService([{ shippingStep: { shippingCarrierCode: 'UPS' } }])).toBeNull();
    expect(selectedShippingService([{ shippingStep: {
      shippingCarrierCode: 'UPS', shippingServiceCode: 'FedEx2Day',
    } }])).toBeNull();
    for (const input of [undefined, null, {}, PII_EMAIL, PII_FULL_NAME, PII_PHONE, 'FedEx2Day\n', 'future-service']) {
      expect(selectedShippingService([step(input)])).toBeNull();
    }
  });

  it('books discounted merchandise and shipping exactly once with uneven unit cents', async () => {
    const world = await importWithPricing({
      lineItems: [{ ...paidLine, quantity: 3, discountedLineItemCost: usdMoney('100.00') }],
      pricingSummary: {
        priceSubtotal: usdMoney('119.95'), priceDiscount: usdMoney('-19.95'),
        deliveryCost: usdMoney('14.95'), total: usdMoney('124.00'),
      },
    });
    expect(world.orderCreateCalls).toHaveLength(1);
    expect(world.orderCreateCalls[0]).toMatchObject({
      lineItems: [
        { variantId: VARIANT_GID, quantity: 2, priceSet: { shopMoney: { amount: '33.33' } } },
        { variantId: VARIANT_GID, quantity: 1, priceSet: { shopMoney: { amount: '33.34' } } },
      ],
      transactions: [{ amountSet: { shopMoney: { amount: '114.95', currencyCode: 'USD' } } }],
    });
  });

  it.each(['PENDING', 'FAILED', 'FULLY_REFUNDED', 'PARTIALLY_REFUNDED', undefined])(
    'does not record a sale when the fresh payment status is %s', async (orderPaymentStatus) => {
      const world = await importWithPricing({ orderPaymentStatus });
      expect(world.orderCreateCalls).toHaveLength(1);
      expect(world.orderCreateCalls[0].financialStatus).toBe('PENDING');
      expect(world.orderCreateCalls[0].transactions).toBeUndefined();
    },
  );

  it.each([
    { lineItems: [] },
    { lineItems: [{ ...paidLine, lineItemCost: undefined }] },
    { lineItems: [{ ...paidLine, lineItemCost: usdMoney('0.00') }] },
    { lineItems: [{ ...paidLine, lineItemCost: usdMoney('-1.00') }] },
    { lineItems: [{ ...paidLine, lineItemCost: usdMoney('12.345') }] },
    { lineItems: [{ ...paidLine, lineItemCost: { value: '100', currency: 'EUR' } }] },
    { lineItems: [{ ...paidLine, discountedLineItemCost: usdMoney('120.00') }] },
    { pricingSummary: { total: usdMoney('115') } },
    { pricingSummary: { total: usdMoney('129.95'), priceDiscount: usdMoney('-10') } },
    { pricingSummary: { total: usdMoney('129.95'), priceSubtotal: usdMoney('130') } },
    { pricingSummary: { total: usdMoney('129.95'), adjustment: usdMoney('-3') } },
    { pricingSummary: { total: { value: '129.95', currency: 'CAD' } } },
  ])('rejects inconsistent paid amounts before an intent %#', async (overrides) => {
    const world = await importWithPricing(overrides);
    expect(world.lastStderr().code).toBe('ORDER_READ_FAILED');
    expect(world.orderCreateCalls).toHaveLength(0);
    const store = openMigrationStoreReadOnly({ databasePath: world.migrationDatabasePath, expectedScope: MIGRATION_SCOPE });
    try {
      expect(store.getCounts()).toMatchObject({ idempotency_intents: 0, execution_jobs: 0 });
    } finally {
      store.close();
    }
  });

  it.each([
    { value: '14.95', currency: 'EUR' },
    { value: '14.959', currency: 'USD' },
    { value: '-1.00', currency: 'USD' },
  ])('refuses invalid shipping before reserving a write ($value $currency)', async (deliveryCost) => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    const order = ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z');
    world.ebayListOrders = [order];
    world.ebayOrderDetails.set(ORDER_ID, { ...order, pricingSummary: { deliveryCost } });
    world.variantsBySku.set(SKU, VARIANT_GID);
    await world.run(['poll', '--migration-store', world.migrationDatabasePath, '--max-orders', '10']);
    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr().code).toBe('ORDER_READ_FAILED');
    expect(world.orderCreateCalls).toHaveLength(0);
    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath, expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getCounts()).toMatchObject({ idempotency_intents: 0, execution_jobs: 0 });
    } finally {
      store.close();
    }
  });

  it('imports exactly one order end to end and persists no PII byte', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    world.variantsBySku.set(SKU, VARIANT_GID);
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    const imported = world.lastStdout();
    expect(imported).toMatchObject({
      command: 'import',
      status: 'imported-and-reconciled',
      orderId: ORDER_ID,
      outcome: 'resolved_existing',
      providerDispatchReported: true,
      userErrorsReported: false,
      orderLinkId: `link:${ORDER_ID}`,
      externalCommerceWritesAttempted: 1,
    });
    expect(imported.shopifyOrderGid).toMatch(/^gid:\/\/shopify\/Order\//);

    // Exactly one orderCreate with the durable dedup tags and resolved line.
    expect(world.orderCreateCalls).toHaveLength(1);
    const createInput = world.orderCreateCalls[0]!;
    expect(createInput.tags).toEqual(['eBay', `eBay-${ORDER_ID}`]);
    expect(createInput.sourceIdentifier).toBe(ORDER_ID);
    expect(createInput.financialStatus).toBeUndefined();
    expect(createInput.transactions).toEqual([{
      gateway: 'ebay', kind: 'SALE', status: 'SUCCESS',
      amountSet: { shopMoney: { amount: '119.95', currencyCode: 'USD' } },
    }]);
    expect(createInput.shippingLines).toBeUndefined();
    expect(createInput.sourceName).toBe('ebay');
    // Traceability moved off the Notes field (2026-09-24): the eBay order
    // id rides sourceIdentifier + a labeled custom attribute instead.
    expect(createInput.note).toBeUndefined();
    expect(createInput.customAttributes).toEqual([
      { key: 'eBay order', value: ORDER_ID },
      { key: 'Imported by', value: 'ProductPipeline order-import-admin' },
    ]);
    expect(createInput.lineItems).toEqual([{
      variantId: VARIANT_GID,
      quantity: 1,
      // Not inherited from the variant: omitting it imported every real
      // order as "Shipping not required" (observed on the first five live
      // imports, 2026-09-09).
      requiresShipping: true,
      priceSet: { shopMoney: { amount: '119.95', currencyCode: 'USD' } },
    }]);
    // Shipping details passed through to the ONE provider call only.
    expect(createInput.shippingAddress).toMatchObject({ address1: PII_STREET });

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getJobStatus(imported.jobId as string)).toMatchObject({
        state: 'resolved_existing',
        responsibility: 'orderImport',
        attemptOutcome: 'outcome_unknown',
      });
      expect(store.getCounts()).toMatchObject({
        idempotency_intents: 1,
        action_approvals: 1,
        approval_consumptions: 1,
        execution_jobs: 1,
        intent_attempts: 1,
        attempt_resolutions: 1,
        order_links: 1,
        reconciliation_runs: 1,
      });
      expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    } finally {
      store.close();
    }

    // NO PII persisted: the raw migration-store bytes contain none of the
    // fixture buyer strings, and neither does any CLI output.
    const rawBytes = fs.readFileSync(world.migrationDatabasePath).toString('utf8');
    const emitted = world.stdout.join('\n') + world.stderr.join('\n');
    for (const pii of [PII_FULL_NAME, PII_STREET, PII_EMAIL, PII_PHONE, 'fixture_buyer']) {
      expect(rawBytes).not.toContain(pii);
      expect(emitted).not.toContain(pii);
    }

    // Replay of an imported order is denied before any provider call.
    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr()).toMatchObject({ command: 'import', code: 'IMPORT_ALREADY_LINKED' });
    expect(world.orderCreateCalls).toHaveLength(1);

    // The next poll advances the fully resolved page and records new orders.
    world.setClock('2026-08-19T18:30:00.000Z');
    world.ebayListOrders.push(ebayOrderFixture(LATER_ORDER_ID, '2026-08-19T18:12:00.000Z'));
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);
    expect(world.lastStdout()).toMatchObject({
      status: 'polled',
      counts: { recordedEligible: 1, skippedAlreadyObserved: 1 },
    });

    // The store denies any second intent for the imported order forever.
    const writable = openMigrationStore({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expectMigrationError(() => writable.createIdempotencyIntent({
        action: 'import_shopify_order',
        sourceIdentityKey: ebayOrderIdentityKey(ORDER_ID),
        targetIdentityKey: null,
        desiredStateDigest: digest('replay-must-not-create-second-intent'),
        createdAtUtc: '2026-08-19T18:40:00.000Z',
        audit: { eventId: 'intent:replay-denied', occurredAtUtc: '2026-08-19T18:40:00.000Z' },
      }), 'WATERMARK_REQUIRED');
    } finally {
      writable.close();
    }
  });

  it('links a Marketplace Connect source-identified Shopify order without any intent', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    world.variantsBySku.set(SKU, VARIANT_GID);
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);

    // Marketplace Connect (or anything else) already created this order.
    world.ordersBySourceIdentifier.set(ORDER_ID, ['gid://shopify/Order/7777']);
    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStdout()).toMatchObject({
      command: 'import',
      status: 'DEDUP_LINKED_EXISTING',
      orderId: ORDER_ID,
      linkId: `link:${ORDER_ID}`,
      shopifyOrderGid: 'gid://shopify/Order/7777',
      externalCommerceWritesAttempted: 0,
    });
    expect(world.orderCreateCalls).toHaveLength(0);

    const store = openMigrationStore({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getCounts()).toMatchObject({
        idempotency_intents: 0,
        execution_jobs: 0,
        order_links: 1,
      });
      // The schema itself denies any future intent for the linked order.
      expectMigrationError(() => store.createIdempotencyIntent({
        action: 'import_shopify_order',
        sourceIdentityKey: ebayOrderIdentityKey(ORDER_ID),
        targetIdentityKey: null,
        desiredStateDigest: digest('post-dedup-intent-denied'),
        createdAtUtc: '2026-08-19T18:20:00.000Z',
        audit: { eventId: 'intent:post-dedup', occurredAtUtc: '2026-08-19T18:20:00.000Z' },
      }), 'WATERMARK_REQUIRED');
    } finally {
      store.close();
    }

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr()).toMatchObject({ code: 'IMPORT_ALREADY_LINKED' });
  });

  it('denies conflicting source-id and tag matches before any intent or write', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);
    world.ordersBySourceIdentifier.set(ORDER_ID, ['gid://shopify/Order/7777']);
    world.ordersByTag.set(`eBay-${ORDER_ID}`, ['gid://shopify/Order/8888']);

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr()).toMatchObject({
      command: 'import', code: 'IMPORT_SHOPIFY_DUPLICATE_AMBIGUOUS',
    });
    expect(world.orderCreateCalls).toHaveLength(0);
    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getCounts()).toMatchObject({ idempotency_intents: 0, execution_jobs: 0 });
    store.close();
  });

  it('fails closed before any intent when write_orders is missing', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    world.variantsBySku.set(SKU, VARIANT_GID);
    // The current production app version is read-only.
    world.shopifyScopes = ['read_products', 'read_orders', 'read_inventory', 'read_fulfillments'];
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr()).toMatchObject({
      command: 'import',
      code: 'IMPORT_SHOPIFY_WRITE_SCOPE_MISSING',
    });
    expect(world.orderCreateCalls).toHaveLength(0);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getCounts()).toMatchObject({
        idempotency_intents: 0,
        action_approvals: 0,
        execution_jobs: 0,
        intent_attempts: 0,
      });
    } finally {
      store.close();
    }
  });

  it('denies an unresolvable SKU before any write and any intent', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    // No variant registered for the SKU.
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    expect(world.lastStderr()).toMatchObject({ command: 'import', code: 'IMPORT_SKU_UNRESOLVED' });
    expect(world.orderCreateCalls).toHaveLength(0);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getCounts()).toMatchObject({ idempotency_intents: 0, execution_jobs: 0 });
    } finally {
      store.close();
    }
  });

  it('requires the literal --confirm-lightspeed acknowledgement', async () => {
    const world = createWorld();
    // Commander enforces the required literal flag before the action runs.
    const program = world.buildProgram()
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
    for (const command of program.commands) {
      command.exitOverride();
      command.configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
    }
    await expect(program.parseAsync(
      ['import', '--migration-store', world.migrationDatabasePath, '--order-id', ORDER_ID],
      { from: 'user' },
    )).rejects.toThrowError(/confirm-lightspeed/);
    expect(world.orderCreateCalls).toHaveLength(0);
  });

  it('leaves orderCreate userErrors unresolved; only --accept-absent terminalizes', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    world.variantsBySku.set(SKU, VARIANT_GID);
    world.orderCreateBehavior.mode = 'user_errors';
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    const imported = world.lastStdout();
    expect(imported).toMatchObject({
      command: 'import',
      status: 'dispatched-unresolved',
      outcome: 'unresolved',
      providerDispatchReported: false,
      userErrorsReported: true,
      exceptionCode: 'ORDER_IMPORT_STATE_NOT_YET_OBSERVED',
    });
    expect(world.exitCodes.at(-1)).toBe(1);
    const jobId = imported.jobId as string;
    const attemptId = imported.attemptId as string;

    const readState = (): Record<string, unknown> | null => {
      const store = openMigrationStoreReadOnly({
        databasePath: world.migrationDatabasePath,
        expectedScope: MIGRATION_SCOPE,
      });
      try {
        return store.getJobStatus(jobId);
      } finally {
        store.close();
      }
    };
    expect(readState()).toMatchObject({ state: 'reconciliation_required' });

    // Reconcile without the explicit acknowledgement stays unresolved.
    await world.run(['reconcile', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--job-id', jobId, '--attempt-id', attemptId]);
    expect(world.lastStdout()).toMatchObject({
      command: 'reconcile',
      status: 'unresolved',
      outcome: 'unresolved',
      externalWritesPerformed: 0,
    });
    expect(readState()).toMatchObject({ state: 'reconciliation_required' });

    // Only the explicit operator acknowledgement records confirmed_missing.
    await world.run(['reconcile', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--job-id', jobId, '--attempt-id', attemptId,
      '--accept-absent']);
    expect(world.lastStdout()).toMatchObject({
      command: 'reconcile',
      status: 'reconciled',
      outcome: 'confirmed_missing',
    });
    expect(readState()).toMatchObject({ state: 'confirmed_missing' });

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getCounts()).toMatchObject({ order_links: 0, attempt_resolutions: 1 });
      expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    } finally {
      store.close();
    }
  });

  it('resolves a created-but-not-yet-indexed order through reconcile once it appears', async () => {
    const world = createWorld();
    await establishOwnership(world);
    await establishWatermark(world);
    world.setClock('2026-08-19T18:05:00.000Z');
    world.ebayListOrders = [ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z')];
    world.ebayOrderDetails.set(ORDER_ID, ebayOrderFixture(ORDER_ID, '2026-08-19T18:00:30.000Z'));
    world.variantsBySku.set(SKU, VARIANT_GID);
    world.orderCreateBehavior.mode = 'created_not_indexed';
    await world.run(['poll', '--migration-store', world.migrationDatabasePath,
      '--max-orders', '10']);

    await world.run(['import', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID, '--confirm-lightspeed']);
    const imported = world.lastStdout();
    expect(imported).toMatchObject({ status: 'dispatched-unresolved', outcome: 'unresolved' });

    // The created order becomes visible to the tag search later.
    world.ordersByTag.set(`eBay-${ORDER_ID}`, ['gid://shopify/Order/9001']);
    await world.run(['reconcile', '--migration-store', world.migrationDatabasePath,
      '--order-id', ORDER_ID,
      '--job-id', imported.jobId as string,
      '--attempt-id', imported.attemptId as string]);
    expect(world.lastStdout()).toMatchObject({
      command: 'reconcile',
      status: 'reconciled',
      outcome: 'resolved_existing',
      shopifyOrderGid: 'gid://shopify/Order/9001',
      orderLinkId: `link:${ORDER_ID}`,
    });

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    try {
      expect(store.getJobStatus(imported.jobId as string)).toMatchObject({
        state: 'resolved_existing',
      });
      expect(store.getCounts()).toMatchObject({ order_links: 1 });
    } finally {
      store.close();
    }
  });

  it('exchanges the transient token with exactly the fulfillment scope pair, fail closed', async () => {
    const auth = Object.freeze({
      shopifyAccessToken: 'shopify-token',
      ebayRefreshToken: 'ebay-refresh-token',
      ebayAppId: 'app-id',
      ebayCertId: 'cert-id',
    });
    const requestedScopes: string[] = [];
    const exchangeFetch = (scopeEcho: string): typeof fetch => async (input, init) => {
      expect(String(input)).toBe('https://api.ebay.com/identity/v1/oauth2/token');
      const params = new URLSearchParams(String(init?.body));
      requestedScopes.push(params.get('scope') ?? '');
      return jsonResponse({
        access_token: 'transient-user-token',
        expires_in: 7200,
        token_type: 'User Access Token',
        scope: scopeEcho,
      });
    };

    const token = await exchangeOrderImportEbayToken(
      auth,
      exchangeFetch(EBAY_ORDER_TOKEN_SCOPES.join(' ')),
    );
    expect(token).toEqual({ accessToken: 'transient-user-token', expiresIn: 7200 });
    expect(requestedScopes[0]).toBe(
      'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.fulfillment',
    );

    // A broader or different scope echo fails closed: the token is unusable.
    await expect(exchangeOrderImportEbayToken(
      auth,
      exchangeFetch(`${EBAY_ORDER_TOKEN_SCOPES.join(' ')} https://api.ebay.com/oauth/api_scope/sell.inventory`),
    )).rejects.toMatchObject({ code: 'ORDER_READ_AUTHORITY_UNAVAILABLE' });
    let caught: unknown;
    try {
      await exchangeOrderImportEbayToken(auth, exchangeFetch('https://api.ebay.com/oauth/api_scope'));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EbayOrderReadError);
  });

  it('keeps the CLI free of server-mount, legacy-order, and out-of-adapter fetch usage', () => {
    const sourceRoot = path.dirname(new URL('..', import.meta.url).pathname);
    const read = (relative: string): string =>
      fs.readFileSync(path.join(sourceRoot, relative), 'utf8');
    const program = read('order-import-admin/program.ts');
    const entry = read('order-import-admin/index.ts');
    const storeReader = read('order-import-admin/store-reader.ts');
    const ebayAdapter = read('order-import-admin/ebay-order-adapter.ts');
    const shopifyAdapter = read('order-import-admin/shopify-order-adapter.ts');
    const serverIndex = read('server/index.ts');

    // The server never mounts or imports the order-import slice.
    expect(serverIndex).not.toMatch(/order-import-admin/);

    // The slice never touches the legacy order/sync writers or token manager.
    const sliceSources = [program, entry, storeReader, ebayAdapter, shopifyAdapter].join('\n');
    expect(sliceSources).not.toMatch(
      /from ['"][^'"]*(?:\/sync\/|order-sync|order-safety|product-sync|inventory-sync|price-sync|sync-helper|shopify\/orders\.js|token-manager)[^'"]*['"]/,
    );

    // fetch is used only inside the two bounded adapter files.
    expect(program).not.toMatch(/fetch\s*\(/);
    expect(entry).not.toMatch(/fetch\s*\(/);
    expect(storeReader).not.toMatch(/fetch\s*\(/);

    // The store reader is strictly query-only: no write statement exists.
    expect(storeReader).not.toMatch(/INSERT|UPDATE|DELETE|REPLACE|CREATE TABLE/i);
  });
});

// L77 regression (incident #150): the slash admission shipped in PR #140
// without an adapter-level test, so reverting SAFE_SKU would silently
// re-freeze the strictly-ordered poll. Pins every SHOPIFY_TARGET_INVALID deny
// site on the import path against the real L77 SKU and the #150 order id,
// plus the two properties that make the relaxed grammar injection-safe.
describe('Shopify order adapter target grammar (L77 / #150)', () => {
  const L77_SKU = 'ILCE7RM4/B-U695';
  const INCIDENT_ORDER_ID = '90-00000-00077';
  const L77_VARIANT_GID = 'gid://shopify/ProductVariant/55396000000695';

  function fakeShopify(echoSku: (requested: string) => string | null) {
    const queries: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) !== SHOPIFY_URL) throw new Error(`unexpected URL: ${String(input)}`);
      const body = JSON.parse(String(init?.body)) as {
        operationName: string;
        variables: { query: string };
      };
      queries.push(body.variables.query);
      if (body.operationName === 'OrderImportVariantBySku') {
        const requested = /^sku:'(.+)'$/.exec(body.variables.query)![1]!;
        const echoed = echoSku(requested);
        return jsonResponse({ data: { productVariants: {
          nodes: echoed === null ? [] : [{ id: L77_VARIANT_GID, sku: echoed }],
        } } });
      }
      return jsonResponse({ data: { orders: { nodes: [], pageInfo: { hasNextPage: false } } } });
    };
    const adapter = createShopifyOrderAdapter({
      fetchImpl,
      getAccessToken: async () => 'shopify-offline-test-token',
    });
    return { adapter, queries };
  }

  it('binds the literal L77 slash SKU through the quoted token and exact echo', async () => {
    const { adapter, queries } = fakeShopify((requested) => requested);
    await expect(adapter.findVariantGidBySku(L77_SKU)).resolves.toBe(L77_VARIANT_GID);
    expect(queries).toEqual([`sku:'${L77_SKU}'`]);
  });

  it('admits the #150 order id at the tag and source-identifier deny sites', async () => {
    const { adapter, queries } = fakeShopify(() => null);
    await expect(adapter.findOrderGidsByTag(`eBay-${INCIDENT_ORDER_ID}`)).resolves.toEqual([]);
    await expect(adapter.findOrderGidsBySourceIdentifier(INCIDENT_ORDER_ID)).resolves.toEqual([]);
    expect(queries).toEqual([
      `tag:'eBay-${INCIDENT_ORDER_ID}'`,
      `source_identifier:${INCIDENT_ORDER_ID}`,
    ]);
  });

  it('still refuses a quote-bearing SKU before any request, and a non-exact echo never binds', async () => {
    const { adapter, queries } = fakeShopify((requested) => `${requested}-OTHER`);
    for (const hostile of [`${L77_SKU}'`, `ILCE7RM4' OR sku:'*`, `/${L77_SKU}`]) {
      await expect(adapter.findVariantGidBySku(hostile)).rejects.toMatchObject({
        code: 'SHOPIFY_SKU_INVALID',
      });
    }
    expect(queries).toEqual([]);
    await expect(adapter.findVariantGidBySku(L77_SKU)).resolves.toBeNull();
  });
});

// Incident #256 (L130): one throttled Shopify read denied the import of
// 19-15430-77787 with SHOPIFY_READ_FAILED and froze the strictly-ordered
// order pipeline. Reads retry an explicit throttle/5xx a bounded number of
// times; the orderCreate mutation never retries.
describe('Shopify order adapter transient read retry (#256)', () => {
  const STUCK_ORDER_ID = '19-15430-77787';
  const THROTTLED = { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] };
  const EMPTY_ORDERS = { data: { orders: { nodes: [], pageInfo: { hasNextPage: false } } } };

  function scripted(responses: Array<() => Response>) {
    let calls = 0;
    const operations: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) !== SHOPIFY_URL) throw new Error(`unexpected URL: ${String(input)}`);
      operations.push((JSON.parse(String(init?.body)) as { operationName: string }).operationName);
      const next = responses[Math.min(calls, responses.length - 1)]!;
      calls += 1;
      return next();
    };
    const adapter = createShopifyOrderAdapter({
      fetchImpl,
      getAccessToken: async () => 'shopify-offline-test-token',
      readRetryPauseMs: 0,
    });
    return { adapter, operations, calls: () => calls };
  }

  it('retries a THROTTLED 200 and a 429 on the dedup reads, then succeeds', async () => {
    const fake = scripted([
      () => jsonResponse(THROTTLED),
      () => jsonResponse({}, 429),
      () => jsonResponse(EMPTY_ORDERS),
    ]);
    await expect(fake.adapter.findOrderGidsByTag(`eBay-${STUCK_ORDER_ID}`)).resolves.toEqual([]);
    expect(fake.calls()).toBe(3);
  });

  it('retries a 503 on the variant lookup', async () => {
    const fake = scripted([
      () => jsonResponse({}, 503),
      () => jsonResponse({ data: { productVariants: { nodes: [] } } }),
    ]);
    await expect(fake.adapter.findVariantGidBySku('ABC-U1')).resolves.toBeNull();
    expect(fake.calls()).toBe(2);
  });

  it('fails closed after the bounded attempts, and at once on a non-throttle error', async () => {
    const throttled = scripted([() => jsonResponse(THROTTLED)]);
    await expect(throttled.adapter.findOrderGidsBySourceIdentifier(STUCK_ORDER_ID))
      .rejects.toMatchObject({ code: 'SHOPIFY_READ_FAILED' });
    expect(throttled.calls()).toBe(3);

    const mixed = scripted([() => jsonResponse({ errors: [
      { message: 'Throttled', extensions: { code: 'THROTTLED' } },
      { message: 'Field does not exist' },
    ] })]);
    await expect(mixed.adapter.findOrderGidsByTag(`eBay-${STUCK_ORDER_ID}`))
      .rejects.toMatchObject({ code: 'SHOPIFY_READ_FAILED' });
    expect(mixed.calls()).toBe(1);

    const forbidden = scripted([() => jsonResponse({}, 403)]);
    await expect(forbidden.adapter.getInstallationScopes())
      .rejects.toMatchObject({ code: 'SHOPIFY_READ_FAILED' });
    expect(forbidden.calls()).toBe(1);
  });

  it('never retries the orderCreate mutation', async () => {
    const fake = scripted([
      () => jsonResponse({}, 503),
      () => jsonResponse({ data: { orderCreate: { order: { id: 'gid://shopify/Order/1' }, userErrors: [] } } }),
    ]);
    await expect(fake.adapter.createOrder({})).rejects.toMatchObject({ code: 'SHOPIFY_WRITE_FAILED' });
    const throttledWrite = scripted([
      () => jsonResponse(THROTTLED),
      () => jsonResponse({ data: { orderCreate: { order: { id: 'gid://shopify/Order/1' }, userErrors: [] } } }),
    ]);
    await expect(throttledWrite.adapter.createOrder({})).rejects.toMatchObject({ code: 'SHOPIFY_WRITE_FAILED' });
    expect(fake.calls()).toBe(1);
    expect(throttledWrite.calls()).toBe(1);
  });
});
