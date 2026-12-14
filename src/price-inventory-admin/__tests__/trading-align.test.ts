/**
 * Contract tests for the Trading-model price/inventory alignment path.
 * Everything runs against a real on-disk migration-state store and the real
 * bounded ReviseInventoryStatus adapter; only the live workspace read and
 * the HTTP transport are faked. No network access of any kind occurs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMigrationStore,
  deriveScopeKey,
  openMigrationStoreReadOnly,
  type IntegrationScope,
} from '../../migration-store/index.js';
import { LISTING_DRAFT_SCOPE } from '../../listing-control-config.js';
import type { ListingWorkspaceDto } from '../../server/listing-workspace-reader.js';
import type { LiveListingCatalogSnapshot } from '../../server/live-listing-catalog.js';
import {
  buildReviseInventoryStatusXml,
  buildRevisePriceWithBestOfferFloorsXml,
  createTradingAlignDispatchAdapter,
  TradingAlignDispatchError,
} from '../trading-dispatch-adapter.js';
import {
  buildPriceInventoryAdminProgram,
  type PriceInventoryAdminIo,
} from '../program.js';
import { openQuantityBeliefStore } from '../quantity-beliefs.js';
import { deriveBestOfferFloors } from '../manifest.js';
import type { PriceInventoryDispatchAdapter } from '../dispatch-adapter.js';

const MIGRATION_SCOPE: IntegrationScope = {
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
};
const CATALOG_ID = 'shopify-variant:gid://shopify/ProductVariant/55396000999999';
const VARIANT_GID = 'gid://shopify/ProductVariant/55396000999999';
const PRODUCT_GID = 'gid://shopify/Product/10310708111111';
const SKU = 'NIK5018-U204';
const LISTING_ID = '146052671394';
const EVIDENCE_A = `sha256:${'a'.repeat(64)}`;
const EVIDENCE_B = `sha256:${'b'.repeat(64)}`;
const NO_START_PRICE = /<\/?StartPrice\b/iu;
const NO_QUANTITY = /<\/?Quantity\b/iu;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * A live workspace read for one legacy Trading-managed listing (no
 * Inventory item, no Offer), with the Shopify available quantity and the
 * eBay observed available quantity independently settable so quantity drift
 * can exist, land, or be absent. Prices agree so the only drift is quantity.
 */
function tradingWorkspace(options: {
  shopifyAvailable?: number;
  ebayQuantity?: number;
  soldQuantity?: number;
  shopifyPrice?: string;
  ebayPrice?: string;
  autoAccept?: string | null;
  minimum?: string | null;
} = {}): ListingWorkspaceDto {
  const shopifyAvailable = options.shopifyAvailable ?? 3;
  const ebayQuantity = options.ebayQuantity ?? 1;
  const shopifyPrice = options.shopifyPrice ?? '129.95';
  const ebayPrice = options.ebayPrice ?? '129.95';
  return {
    schemaVersion: 1,
    evidence: {
      catalogObservedAtUtc: '2026-08-19T15:59:00.000Z',
      detailObservedAtUtc: '2026-08-19T16:00:01.000Z',
      freshness: 'live', backgroundRefreshSeconds: 60,
      remoteReadPerformed: true, externalWritesPerformed: 0,
    },
    catalog: {
      id: CATALOG_ID,
      shopify: {
        productId: PRODUCT_GID, variantId: VARIANT_GID, sku: SKU, title: 'Shopify New',
        variantTitle: 'Default', productStatus: 'ACTIVE', primaryImageUrl: null,
        imageCount: 1, available: shopifyAvailable,
        price: { amount: shopifyPrice, currency: 'USD' },
      },
      ebay: {
        sku: SKU, state: 'active', listingId: LISTING_ID, offerId: null,
        url: `https://www.ebay.com/itm/${LISTING_ID}`,
        activeMatchCount: 1, inventoryItemCount: 0,
        offerCount: 0, unpublishedArtifactCount: 0,
      },
      lifecycleStatus: 'active',
      lastVerifiedAtUtc: '2026-08-19T15:59:00.000Z',
      audit: { verified: true, evidenceState: 'live_verified', unresolvedCount: 0,
        attentionReasons: [], recoverySupported: false, currentRemoteStateVerified: true },
    },
    mapping: {
      state: 'mapped', joinKey: 'exact_raw_sku',
      shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID,
      inventorySku: SKU, offerId: null, listingId: LISTING_ID,
      managementModel: 'legacy_trading',
      ownership: { listing: 'unverified', mapping: 'unverified',
        price: 'marketplace_connect', inventory: 'marketplace_connect' },
      editMode: 'read_only',
    },
    ebayDetail: {
      schemaVersion: 1,
      evidence: { source: 'ebay-trading-get-item',
        observedAtUtc: '2026-08-19T16:00:01.000Z', complete: true,
        remoteReadPerformed: true, externalWritesPerformed: 0, requestCount: 2 },
      identity: { sellerId: 'usedcameragear', marketplaceId: 'EBAY_US', mappingState: 'mapped',
        shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID, sku: SKU,
        listingId: LISTING_ID,
        publicListingUrl: `https://www.ebay.com/itm/${LISTING_ID}`, offerId: null },
      actual: {
        lifecycle: { status: 'ACTIVE', active: true, format: 'FIXED_PRICE', duration: 'GTC',
          startAtUtc: null, endAtUtc: null },
        content: { title: 'eBay Trading Old',
          descriptionHtml: '<p>Legacy &amp; loved</p>',
          imageUrls: ['https://i.ebayimg.com/images/g/xyz/s-l1600.jpg'] },
        category: { primary: { id: '78997', name: 'Lenses' }, secondary: null, storeCategories: [] },
        condition: { id: '3000', name: 'Used', description: 'Excellent', descriptors: [] },
        aspects: { Mount: ['Nikon F'], Brand: ['Nikon'] },
        identifiers: { brand: 'Nikon', mpn: null, upc: [], ean: [], isbn: [], epid: null },
        commerce: { price: { value: ebayPrice, currency: 'USD' },
          totalQuantity: ebayQuantity + (options.soldQuantity ?? 0),
          soldQuantity: options.soldQuantity ?? 0, availableQuantity: ebayQuantity,
          availableQuantityBasis: options.soldQuantity === undefined ? 'reported' : 'total_minus_sold',
          bestOfferEnabled: options.autoAccept != null || options.minimum != null,
          bestOfferAutoAcceptPrice: options.autoAccept == null ? null
            : { value: options.autoAccept, currency: 'USD' },
          bestOfferMinimumPrice: options.minimum == null ? null
            : { value: options.minimum, currency: 'USD' } },
        policies: { fulfillmentPolicyId: '6055555000', paymentPolicyId: '6066666000',
          returnPolicyId: '6077777000', paymentMethods: [], shippingType: null,
          domesticServices: [], internationalServices: [], returnsAccepted: true,
          returnPeriod: null, returnShippingCostPayer: null },
        location: { publicLocation: 'Utah', countryCode: 'US' },
      },
      management: { model: 'legacy_trading', controlApi: 'trading', joinKey: 'exact_raw_sku',
        exactBindings: { seller: true, listing: true, sku: true, inventoryItem: false,
          offer: false, offerToListing: false }, lifecycleAligned: true,
        inventoryItem: null, offer: null },
    },
  };
}

type CapturedRequest = {
  url: string;
  headers: Record<string, string>;
  body: string;
};

type TradingWorld = {
  migrationDatabasePath: string;
  setWorkspace: (dto: ListingWorkspaceDto) => void;
  requests: CapturedRequest[];
  inventoryAdapterCalls: string[];
  setResponseAck: (ack: string) => void;
  setFlipOnSuccess: (flip: boolean) => void;
  stdout: string[];
  stderr: string[];
  exitCodes: number[];
  run: (argv: string[]) => Promise<void>;
};

function createTradingWorld(): TradingWorld {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-align-admin-'));
  fs.chmodSync(root, 0o700);
  roots.push(root);

  let current = tradingWorkspace();
  const migrationDatabasePath = path.join(root, 'migration-state.sqlite');
  createMigrationStore({
    databasePath: migrationDatabasePath,
    scope: MIGRATION_SCOPE,
    createdAtUtc: '2026-08-01T00:00:00.000Z',
  }).close();

  // The real bounded Trading adapter over a captured, network-free
  // transport. On Ack Success only the dispatched eBay field flips to the
  // Shopify source value (unless propagation delay is simulated).
  const requests: CapturedRequest[] = [];
  let responseAck = 'Success';
  let flipOnSuccess = true;
  const fakeFetch: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: String(init?.body ?? ''),
    });
    const callName = (init?.headers as Record<string, string> | undefined)
      ?.['X-EBAY-API-CALL-NAME'] ?? 'ReviseInventoryStatus';
    if (callName === 'RelistFixedPriceItem') {
      if (responseAck === 'Success' && flipOnSuccess) {
        // A successful relist puts a live listing back for the SKU.
        const shopify = current.catalog.shopify as {
          available: number; price: { amount: string };
        };
        current = tradingWorkspace({
          shopifyAvailable: shopify.available,
          ebayQuantity: shopify.available,
          shopifyPrice: shopify.price.amount,
          ebayPrice: shopify.price.amount,
        });
      }
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>'
        + '<RelistFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">'
        + `<Ack>${responseAck}</Ack><ItemID>200000000001</ItemID>`
        + '</RelistFixedPriceItemResponse>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      );
    }
    if (callName === 'EndFixedPriceItem') {
      if (responseAck === 'Success' && flipOnSuccess) {
        // Ending flips the live lifecycle, exactly what reconciliation
        // observes on the fresh detail read.
        const ended = JSON.parse(JSON.stringify(current)) as ListingWorkspaceDto;
        (ended.ebayDetail!.actual.lifecycle as {
          status: string; active: boolean;
        }).status = 'COMPLETED';
        (ended.ebayDetail!.actual.lifecycle as {
          status: string; active: boolean;
        }).active = false;
        current = ended;
      }
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>'
        + '<EndFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">'
        + `<Ack>${responseAck}</Ack>`
        + '</EndFixedPriceItemResponse>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      );
    }
    const body = String(init?.body ?? '');
    const commerce = current.ebayDetail!.actual.commerce;
    // eBay's rule 23004 (L105): a Buy It Now price at or below the listing's
    // Best Offer auto-accept or minimum price refuses the WHOLE revise.
    const sentPrice = /<StartPrice [^>]*>([0-9.]+)</u.exec(body)?.[1];
    const sentAutoAccept = /<BestOfferAutoAcceptPrice [^>]*>([0-9.]+)</u.exec(body)?.[1];
    const sentMinimum = /<MinimumBestOfferPrice [^>]*>([0-9.]+)</u.exec(body)?.[1];
    const autoAcceptAfter = sentAutoAccept ?? commerce.bestOfferAutoAcceptPrice?.value ?? null;
    const minimumAfter = sentMinimum ?? commerce.bestOfferMinimumPrice?.value ?? null;
    if (sentPrice !== undefined && [autoAcceptAfter, minimumAfter]
      .some((floor) => floor !== null && Number(floor) >= Number(sentPrice))) {
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>'
        + `<${callName}Response xmlns="urn:ebay:apis:eBLBaseComponents">`
        + '<Ack>Failure</Ack><Errors><ShortMessage>Invalid AutoAccept price.</ShortMessage>'
        + '<ErrorCode>23004</ErrorCode></Errors>'
        + `</${callName}Response>`,
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      );
    }
    if (responseAck === 'Success' && flipOnSuccess) {
      const shopify = current.catalog.shopify as {
        available: number;
        price: { amount: string };
      };
      const priceDispatch = body.includes('<StartPrice ');
      current = tradingWorkspace({
        shopifyAvailable: shopify.available,
        ebayQuantity: priceDispatch ? commerce.availableQuantity! : Number(/<Quantity>(\d+)<\/Quantity>/u.exec(body)?.[1]),
        soldQuantity: commerce.availableQuantityBasis === 'total_minus_sold' ? commerce.soldQuantity! : undefined,
        shopifyPrice: shopify.price.amount,
        ebayPrice: priceDispatch ? shopify.price.amount : commerce.price!.value,
        autoAccept: autoAcceptAfter,
        minimum: minimumAfter,
      });
    }
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + `<${callName}Response xmlns="urn:ebay:apis:eBLBaseComponents">`
      + `<Ack>${responseAck}</Ack>`
      + `</${callName}Response>`,
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    );
  };
  const tradingAdapter = createTradingAlignDispatchAdapter({
    fetchImpl: fakeFetch,
    getAccessToken: async () => 'test-iaf-token',
  });

  // The Inventory-API adapter must never be touched by a Trading dispatch.
  const inventoryAdapterCalls: string[] = [];
  const unexpected = (name: string) => async (): Promise<never> => {
    inventoryAdapterCalls.push(name);
    throw new Error('inventory adapter must not be called for a trading target');
  };
  const inventoryAdapter: PriceInventoryDispatchAdapter = Object.freeze({
    updateOfferPrice: unexpected('updateOfferPrice'),
    updateOfferQuantity: unexpected('updateOfferQuantity'),
    withdrawOffer: unexpected('withdrawOffer'),
    // Trading-model rows have no Inventory-API offer; the relist branch
    // (L83) probes and must fall through to the Trading relist.
    getOfferBySku: async () => null,
    publishOffer: unexpected('publishOffer'),
  });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCodes: number[] = [];
  const io: PriceInventoryAdminIo = {
    stdout: (message) => stdout.push(message),
    stderr: (message) => stderr.push(message),
    setExitCode: (code) => exitCodes.push(code),
  };
  const run = async (argv: string[]): Promise<void> => {
    await buildPriceInventoryAdminProgram({
      readWorkspace: async () => current,
      createAdapter: () => inventoryAdapter,
      createTradingAdapter: () => tradingAdapter,
      // One-row catalog derived from the live workspace, so align-sweep can
      // run end to end against the same captured transport as dispatch.
      getSnapshot: async () =>
        ({ rows: [current.catalog] }) as unknown as LiveListingCatalogSnapshot,
      io,
    }).parseAsync(argv, { from: 'user' });
  };

  return {
    migrationDatabasePath,
    setWorkspace: (dto) => { current = dto; },
    requests,
    inventoryAdapterCalls,
    setResponseAck: (ack) => { responseAck = ack; },
    setFlipOnSuccess: (flip) => { flipOnSuccess = flip; },
    stdout,
    stderr,
    exitCodes,
    run,
  };
}

function targetArguments(field: string): string[] {
  return [
    '--catalog-id', CATALOG_ID,
    '--sku', SKU,
    '--listing-id', LISTING_ID,
    '--offer-id', 'none',
    '--field', field,
  ];
}

function establishArguments(responsibility: string, migrationStore: string): string[] {
  return ['establish-ownership',
    '--migration-store', migrationStore,
    '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
    '--responsibility', responsibility,
    '--baseline-evidence', EVIDENCE_A,
    '--mc-disabled-evidence', EVIDENCE_B,
  ];
}

function lastJson(lines: string[]): Record<string, unknown> {
  expect(lines.length).toBeGreaterThan(0);
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
}

describe('trading-model price/inventory alignment dispatch', () => {
  it.each([
    { before: 1, after: 3, sold: undefined },
    { before: 15, after: 12, sold: 3 },
    { before: 3, after: 0, sold: 2 },
  ])('dispatches the available quantity $after with prior sales $sold and reconciles', async ({ before, after, sold }) => {
    const world = createTradingWorld();
    world.setWorkspace(tradingWorkspace({ shopifyAvailable: after, ebayQuantity: before, soldQuantity: sold }));

    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'established', responsibility: 'inventory', version: 3,
    });

    await world.run(['plan', ...targetArguments('quantity')]);
    const preview = lastJson(world.stdout);
    expect(preview).toMatchObject({
      command: 'plan',
      status: 'preview',
      field: 'quantity',
      responsibility: 'inventory',
      drift: { before: String(before), after: String(after) },
      externalWritesPerformed: 0,
    });
    expect(world.exitCodes.at(-1)).toBe(2);
    expect(world.requests).toHaveLength(0);
    const manifestDigest = preview.manifestDigest as string;

    await world.run(['dispatch', ...targetArguments('quantity'),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch',
      status: 'dispatched-and-reconciled',
      field: 'quantity',
      responsibility: 'inventory',
      effect: 'effect_observed',
      resolution: 'resolved_existing',
      providerDispatchReported: true,
      externalCommerceWritesAttempted: 1,
    });

    // Exactly one bounded Trading POST with the exact call headers; the XML
    // carries the ItemID plus Quantity and can never carry a price element.
    expect(world.inventoryAdapterCalls).toHaveLength(0);
    expect(world.requests).toHaveLength(1);
    const request = world.requests[0]!;
    expect(request.url).toBe('https://api.ebay.com/ws/api.dll');
    expect(request.headers['X-EBAY-API-CALL-NAME']).toBe('ReviseInventoryStatus');
    expect(request.headers['X-EBAY-API-COMPATIBILITY-LEVEL']).toBe('1349');
    expect(request.headers['X-EBAY-API-SITEID']).toBe('0');
    expect(request.headers['X-EBAY-API-IAF-TOKEN']).toBe('test-iaf-token');
    expect(request.body).toContain(
      `<InventoryStatus><ItemID>${LISTING_ID}</ItemID><Quantity>${after}</Quantity></InventoryStatus>`,
    );
    expect((request.body.match(/<InventoryStatus>/g) ?? []).length).toBe(1);
    expect(request.body).not.toMatch(NO_START_PRICE);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'resolved_existing',
    });
    expect(store.getCounts()).toMatchObject({
      idempotency_intents: 1,
      execution_jobs: 1,
      intent_attempts: 1,
      attempt_resolutions: 1,
      target_effect_observations: 1,
      listing_revise_observations: 0,
    });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();

    // The alignment landed: no drift remains and no replay can plan.
    await world.run(['plan', ...targetArguments('quantity')]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'PLAN_NO_DRIFT' });
    expect(world.requests).toHaveLength(1);
  });

  it('dispatches one price alignment without quantity contamination', async () => {
    const world = createTradingWorld();
    world.setWorkspace(tradingWorkspace({
      shopifyAvailable: 3,
      ebayQuantity: 3,
      shopifyPrice: '139.95',
      ebayPrice: '129.95',
    }));

    await world.run(establishArguments('price', world.migrationDatabasePath));
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'established', responsibility: 'price', version: 3,
    });

    await world.run(['plan', ...targetArguments('price')]);
    const preview = lastJson(world.stdout);
    expect(preview).toMatchObject({
      command: 'plan',
      status: 'preview',
      field: 'price',
      responsibility: 'price',
      drift: {
        before: JSON.stringify({ amount: '129.95', currency: 'USD' }),
        after: JSON.stringify({ amount: '139.95', currency: 'USD' }),
      },
      externalWritesPerformed: 0,
    });
    expect(world.exitCodes.at(-1)).toBe(2);
    expect(world.requests).toHaveLength(0);
    const manifestDigest = preview.manifestDigest as string;

    await world.run(['dispatch', ...targetArguments('price'),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch',
      status: 'dispatched-and-reconciled',
      field: 'price',
      responsibility: 'price',
      effect: 'effect_observed',
      resolution: 'resolved_existing',
      providerDispatchReported: true,
      externalCommerceWritesAttempted: 1,
    });

    expect(world.inventoryAdapterCalls).toHaveLength(0);
    expect(world.requests).toHaveLength(1);
    const request = world.requests[0]!;
    expect(request.url).toBe('https://api.ebay.com/ws/api.dll');
    expect(request.headers['X-EBAY-API-CALL-NAME']).toBe('ReviseInventoryStatus');
    expect(request.headers['X-EBAY-API-COMPATIBILITY-LEVEL']).toBe('1349');
    expect(request.headers['X-EBAY-API-SITEID']).toBe('0');
    expect(request.headers['X-EBAY-API-IAF-TOKEN']).toBe('test-iaf-token');
    expect(request.body).toContain(
      `<InventoryStatus><ItemID>${LISTING_ID}</ItemID>`
      + '<StartPrice currencyID="USD">139.95</StartPrice></InventoryStatus>',
    );
    expect((request.body.match(/<InventoryStatus>/g) ?? []).length).toBe(1);
    expect(request.body).not.toMatch(NO_QUANTITY);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getCurrentOwnership('price')).toMatchObject({
      owner: 'product_pipeline', version: 3, singleWriterVerified: true,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'resolved_existing', responsibility: 'price',
    });
    expect(store.getCounts()).toMatchObject({
      idempotency_intents: 1,
      action_approvals: 1,
      approval_consumptions: 1,
      execution_jobs: 1,
      intent_attempts: 1,
      attempt_resolutions: 1,
      target_effect_observations: 1,
    });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();

    await world.run(['plan', ...targetArguments('price')]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'PLAN_NO_DRIFT' });
    expect(world.requests).toHaveLength(1);
  });

  it('holds an unobserved effect open and resolves it through reconcile', async () => {
    const world = createTradingWorld();
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    await world.run(['plan', ...targetArguments('quantity')]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;

    // The provider accepts the write but the read projection has not caught
    // up yet: the job must stay open — propagation delay never fabricates a
    // terminal outcome.
    world.setFlipOnSuccess(false);
    await world.run(['dispatch', ...targetArguments('quantity'),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch',
      status: 'dispatched-unresolved',
      providerDispatchReported: true,
      effect: 'effect_absent',
      resolution: null,
    });
    expect(world.exitCodes.at(-1)).toBe(1);

    const openStore = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(openStore.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'reconciliation_required',
    });
    openStore.close();

    // The effect propagates; reconcile re-verifies against the exact
    // dispatched manifest (digest-bound before/after) and resolves.
    world.setWorkspace(tradingWorkspace({ shopifyAvailable: 3, ebayQuantity: 3 }));
    await world.run(['reconcile', ...targetArguments('quantity'),
      '--manifest-digest', manifestDigest,
      '--before', '1',
      '--after', '3',
      '--migration-store', world.migrationDatabasePath,
      '--job-id', dispatched.jobId as string,
      '--attempt-id', dispatched.attemptId as string,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({
      command: 'reconcile',
      status: 'reconciled',
      effect: 'effect_observed',
      resolution: 'resolved_existing',
      externalWritesPerformed: 0,
    });

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'resolved_existing',
    });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();

    // A wrong before/after pair cannot bind to the dispatched manifest.
    await world.run(['reconcile', ...targetArguments('quantity'),
      '--manifest-digest', manifestDigest,
      '--before', '2',
      '--after', '3',
      '--migration-store', world.migrationDatabasePath,
      '--job-id', dispatched.jobId as string,
      '--attempt-id', dispatched.attemptId as string,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'REALIGN_MANIFEST_DIGEST_MISMATCH' });
  });

  it('records a provider-rejected trading dispatch as confirmed_missing', async () => {
    const world = createTradingWorld();
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    await world.run(['plan', ...targetArguments('quantity')]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;

    world.setResponseAck('Failure');
    await world.run(['dispatch', ...targetArguments('quantity'),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch',
      status: 'dispatched-unresolved',
      providerDispatchReported: false,
      effect: 'effect_absent',
      resolution: 'confirmed_missing',
      externalCommerceWritesAttempted: 1,
    });
    expect(world.exitCodes.at(-1)).toBe(1);
    expect(world.requests).toHaveLength(1);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'confirmed_missing',
    });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();

    // A provider-rejected dispatch is recorded confirmed_missing, which is
    // only ever written when the provider ITSELF reported the failure -- so
    // it is known, not assumed, that no write landed. The next sweep must
    // therefore be free to try again: this is the ordinary way a transient
    // provider error heals. Blocking it here is what stranded 9199A001 and
    // 16437396 in production, permanently, with no recovery path.
    await world.run(['dispatch', ...targetArguments('quantity'),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(world.stderr).toHaveLength(0);
    // Exactly one further provider call -- a retry, never an amplification.
    expect(world.requests).toHaveLength(2);
  });


  it('ends a Trading listing at quantity zero under --end-at-zero and resolves it', async () => {
    // Sell-out policy for this account: eBay refuses a 0-quantity revision
    // (out-of-stock option off), so the sweep ENDS the listing -- what the
    // Marketplace Connect incumbent must have done. Same intent, approval,
    // job, and reconciliation spine as a revise; only the provider call
    // differs, and the aligned effect is observed as the listing no longer
    // being live.
    const world = createTradingWorld();
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 1 }));

    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity',
      '--confirm-sweep',
      '--end-at-zero',
    ]);
    const summary = lastJson(world.stdout);
    expect(summary).toMatchObject({ status: 'swept', aligned: 1, failed: 0 });
    const result = (summary.results as Array<Record<string, unknown>>)[0]!;
    expect(result).toMatchObject({
      sku: SKU,
      dispatchMode: 'ended_at_zero',
      resolution: 'resolved_existing',
      providerDispatchReported: true,
    });
    // Exactly one provider call: an EndFixedPriceItem with the fixed
    // NotAvailable reason, and no revise elements that could mutate price
    // or quantity instead of ending.
    expect(world.requests).toHaveLength(1);
    expect(world.requests[0]!.headers['X-EBAY-API-CALL-NAME']).toBe('EndFixedPriceItem');
    expect(world.requests[0]!.body).toContain('<EndingReason>NotAvailable</EndingReason>');
    expect(world.requests[0]!.body).not.toContain('<Quantity>');
    expect(world.requests[0]!.body).not.toContain('<StartPrice');
    expect(world.exitCodes).not.toContain(1);
  });

  describe('incident #282: a listing still live while eBay already reports 0 available', () => {
    const sweepArgs = (world: TradingWorld, extra: string[]): string[] => ['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep', ...extra,
    ];

    it('ends it under --end-at-zero instead of skipping it as no drift', async () => {
      // 6895C002-U962 / 147729314492: Shopify 0, eBay detail ACTIVE with 0
      // available (out-of-stock listing). Shopify 0 == eBay 0 was counted
      // skippedNoDrift with no skip code, and the listing was never ended.
      const world = createTradingWorld();
      await world.run(establishArguments('inventory', world.migrationDatabasePath));
      world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 0 }));

      await world.run(sweepArgs(world, ['--end-at-zero']));
      const summary = lastJson(world.stdout);
      expect(summary).toMatchObject({ status: 'swept', aligned: 1, skippedNoDrift: 0, failed: 0 });
      expect((summary.results as Array<Record<string, unknown>>)[0]).toMatchObject({
        sku: SKU, dispatchMode: 'ended_at_zero', resolution: 'resolved_existing',
        providerDispatchReported: true,
      });
      expect(world.requests).toHaveLength(1);
      expect(world.requests[0]!.headers['X-EBAY-API-CALL-NAME']).toBe('EndFixedPriceItem');
      expect(world.requests[0]!.body).toContain(`<ItemID>${LISTING_ID}</ItemID>`);
      expect(world.exitCodes).not.toContain(1);

      // Once ended, the next sweep has nothing to do and writes nothing.
      await world.run(sweepArgs(world, ['--end-at-zero']));
      expect(lastJson(world.stdout)).toMatchObject({ aligned: 0, skippedNoDrift: 1, failed: 0 });
      expect(world.requests).toHaveLength(1);
    });

    it('selects it in a suspected-only run even when a 0 belief is remembered', async () => {
      // Before the fix the no-drift skip recorded belief 0 == Shopify 0, so
      // every webhook (suspected-only) sweep filtered the listing out.
      const world = createTradingWorld();
      const beliefPath = path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), 'zero-live-beliefs-')), 'beliefs.sqlite',
      );
      await world.run(establishArguments('inventory', world.migrationDatabasePath));
      const beliefs = openQuantityBeliefStore(beliefPath);
      beliefs.record({
        sku: SKU, listingId: LISTING_ID, quantity: 0,
        source: 'observed_no_drift', observedAtUtc: '2026-12-14T16:00:00.000Z',
      });
      beliefs.close();
      world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 0 }));

      await world.run(sweepArgs(world, [
        '--end-at-zero', '--suspected-only', '--belief-store', beliefPath,
      ]));
      expect(lastJson(world.stdout)).toMatchObject({
        status: 'swept', candidates: 1, aligned: 1, failed: 0,
      });
      expect(world.requests.map((request) => request.headers['X-EBAY-API-CALL-NAME']))
        .toEqual(['EndFixedPriceItem']);
    });

    it('still skips as no drift without --end-at-zero, or when eBay shows it already ended', async () => {
      const world = createTradingWorld();
      await world.run(establishArguments('inventory', world.migrationDatabasePath));
      world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 0 }));
      await world.run(sweepArgs(world, []));
      expect(lastJson(world.stdout)).toMatchObject({ aligned: 0, skippedNoDrift: 1, failed: 0 });

      // A catalog that lags the end: the fresh detail read says not active.
      const ended = JSON.parse(JSON.stringify(
        tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 0 }),
      )) as ListingWorkspaceDto;
      (ended.ebayDetail!.actual.lifecycle as { status: string; active: boolean }).status = 'COMPLETED';
      (ended.ebayDetail!.actual.lifecycle as { status: string; active: boolean }).active = false;
      world.setWorkspace(ended);
      await world.run(sweepArgs(world, ['--end-at-zero']));
      expect(lastJson(world.stdout)).toMatchObject({ aligned: 0, skippedNoDrift: 1, failed: 0 });

      // A positive Shopify quantity equal to eBay's is ordinary no drift.
      world.setWorkspace(tradingWorkspace({ shopifyAvailable: 1, ebayQuantity: 1 }));
      await world.run(sweepArgs(world, ['--end-at-zero']));
      expect(lastJson(world.stdout)).toMatchObject({ aligned: 0, skippedNoDrift: 1, failed: 0 });
      expect(world.requests).toHaveLength(0);
    });
  });

  it('withdraws an Inventory-model offer at quantity zero under --end-at-zero (L64)', async () => {
    // The 2026-09-13 oversell: end-at-zero routed inventory-model targets
    // into a quantity-0 offer update this account cannot honor, so the
    // sold-out listing stayed buyable. The Inventory-model END is a
    // withdraw; the quantity updater must NOT be called.
    const world = createTradingWorld();
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    const OFFER = '263799001011';
    const base = tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 1 });
    const workspace = JSON.parse(JSON.stringify(base)) as typeof base;
    (workspace.mapping as Record<string, unknown>).managementModel = 'inventory_offer';
    (workspace.mapping as Record<string, unknown>).offerId = OFFER;
    (workspace.catalog.ebay as Record<string, unknown>).offerId = OFFER;
    (workspace.catalog.ebay as Record<string, unknown>).offerCount = 1;
    (workspace.catalog.ebay as Record<string, unknown>).inventoryItemCount = 1;
    ((workspace.ebayDetail as Record<string, unknown>).identity as Record<string, unknown>)
      .offerId = OFFER;
    (workspace.ebayDetail as Record<string, unknown>).management = {
      model: 'inventory_offer',
      controlApi: 'inventory',
      inventoryItem: { sku: SKU },
      offer: {
        offerId: OFFER, sku: SKU, marketplaceId: 'EBAY_US',
        merchantLocationKey: 'warehouse-1',
      },
      exactBindings: {
        seller: true, listing: true, sku: true,
        inventoryItem: true, offer: true, offerToListing: true,
      },
      lifecycleAligned: true,
    };

    const inventoryCalls: string[] = [];
    const stdout: string[] = [];
    const io: PriceInventoryAdminIo = {
      stdout: (m) => stdout.push(m),
      stderr: () => undefined,
      setExitCode: () => undefined,
    };
    await buildPriceInventoryAdminProgram({
      readWorkspace: async () => workspace as never,
      getSnapshot: async () => ({
        schemaVersion: 3,
        observedAtUtc: '2026-08-19T16:00:00.000Z',
        rows: [workspace.catalog],
        summary: {},
        coverage: {},
      }) as never,
      createAdapter: () => ({
        updateOfferPrice: async () => { inventoryCalls.push('price'); },
        updateOfferQuantity: async () => { inventoryCalls.push('quantity'); },
        withdrawOffer: async (input: { offerId: string }) => {
          inventoryCalls.push('withdraw:' + input.offerId);
        },
      }) as never,
      createTradingAdapter: () => ({
        reviseInventoryStatus: async () => { inventoryCalls.push('trading'); },
        endFixedPriceItem: async () => { inventoryCalls.push('trading-end'); },
      }) as never,
      io,
    }).parseAsync(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity',
      '--confirm-sweep',
      '--end-at-zero',
    ], { from: 'user' });
    const summary = lastJson(stdout);
    expect(summary).toMatchObject({ status: 'swept', aligned: 1, failed: 0 });
    expect(inventoryCalls).toEqual(['withdraw:' + OFFER]);
  });

  it('relists an Inventory-model listing on restock via publishOffer (L83)', async () => {
    // The restock half of the L64 guard, unimplemented until 2026-09-26: an
    // offer withdrawn at sell-out survives as UNPUBLISHED, and the relist is
    // quantity-realign + publishOffer — the Trading relist must NOT fire.
    const world = createTradingWorld();
    const beliefPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'inv-relist-')), 'beliefs.sqlite',
    );
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    const OFFER = '263799001012';
    // Restocked row: stock back, no live listing, ended-marker present.
    const restocked = JSON.parse(JSON.stringify(
      tradingWorkspace({ shopifyAvailable: 3, ebayQuantity: 3 }),
    )) as ReturnType<typeof tradingWorkspace>;
    (restocked.catalog as { ebay: unknown }).ebay = {
      sku: SKU, state: 'not_listed', listingId: null, offerId: null, url: null,
      activeMatchCount: 0, inventoryItemCount: 1, offerCount: 1,
      unpublishedArtifactCount: 2,
    };
    (restocked.catalog as { lifecycleStatus: string }).lifecycleStatus = 'not_listed';
    (restocked as { ebayDetail: unknown }).ebayDetail = null;

    const beliefs = openQuantityBeliefStore(beliefPath);
    beliefs.recordEnded({
      sku: SKU, listingId: LISTING_ID, endedAtUtc: '2026-09-26T00:00:00.000Z',
    });
    beliefs.close();

    const inventoryCalls: string[] = [];
    const stdout: string[] = [];
    const io: PriceInventoryAdminIo = {
      stdout: (m) => stdout.push(m),
      stderr: () => undefined,
      setExitCode: () => undefined,
    };
    await buildPriceInventoryAdminProgram({
      readWorkspace: async () => restocked as never,
      getSnapshot: async () => ({
        schemaVersion: 3,
        observedAtUtc: '2026-08-19T16:00:00.000Z',
        rows: [restocked.catalog],
        summary: {},
        coverage: {},
      }) as never,
      createAdapter: () => ({
        updateOfferPrice: async () => { inventoryCalls.push('price'); },
        updateOfferQuantity: async (input: { quantity: number }) => {
          inventoryCalls.push('quantity:' + input.quantity);
        },
        withdrawOffer: async () => { inventoryCalls.push('withdraw'); },
        getOfferBySku: async () => ({ offerId: OFFER, status: 'UNPUBLISHED' }),
        publishOffer: async (offerId: string) => {
          inventoryCalls.push('publish:' + offerId);
          return '200000000002';
        },
      }) as never,
      createTradingAdapter: () => ({
        reviseInventoryStatus: async () => { inventoryCalls.push('trading'); },
        endFixedPriceItem: async () => { inventoryCalls.push('trading-end'); },
        relistFixedPriceItem: async () => {
          inventoryCalls.push('trading-relist');
          return '200000000009';
        },
      }) as never,
      io,
    }).parseAsync(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep',
      '--end-at-zero', '--relist-on-restock', '--belief-store', beliefPath,
    ], { from: 'user' });
    const summary = lastJson(stdout);
    expect(summary).toMatchObject({ status: 'swept', relisted: 1 });
    const relistResult = (summary.results as Array<Record<string, unknown>>)
      .find((entry) => entry.dispatchMode === 'relisted_after_restock')!;
    expect(relistResult).toMatchObject({ newListingId: '200000000002' });
    expect(inventoryCalls).toEqual(['quantity:3', 'publish:' + OFFER]);
  });

  it('refuses --end-at-zero for a price sweep', async () => {
    const world = createTradingWorld();
    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'price',
      '--confirm-sweep',
      '--end-at-zero',
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'SWEEP_END_REQUIRES_QUANTITY' });
  });

  it('ends at zero, then automatically relists when stock returns', async () => {
    // The operator's restock policy: a listing this sweep ended is relisted
    // automatically when Shopify shows stock again, carrying the live
    // Shopify quantity and price. The ended-listing marker only selects the
    // row; eBay and the post-dispatch check enforce correctness.
    const world = createTradingWorld();
    const beliefPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'relist-beliefs-')), 'beliefs.sqlite',
    );
    await world.run(establishArguments('inventory', world.migrationDatabasePath));

    // Sell out: end the listing and remember it.
    world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 1 }));
    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep',
      '--end-at-zero', '--belief-store', beliefPath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({ status: 'swept', aligned: 1 });

    // Restock: the row now has stock and NO live listing.
    const restocked = JSON.parse(JSON.stringify(
      tradingWorkspace({ shopifyAvailable: 2, ebayQuantity: 2, shopifyPrice: '119.95' }),
    )) as ListingWorkspaceDto;
    (restocked.catalog as { ebay: unknown }).ebay = {
      sku: SKU, state: 'not_listed', listingId: null, offerId: null, url: null,
      activeMatchCount: 0, inventoryItemCount: 0, offerCount: 0,
      unpublishedArtifactCount: 0,
    };
    (restocked.catalog as { lifecycleStatus: string }).lifecycleStatus = 'not_listed';
    (restocked as { ebayDetail: unknown }).ebayDetail = null;
    (restocked.mapping as { state: string; listingId: string | null }).state = 'shopify_only';
    (restocked.mapping as { listingId: string | null }).listingId = null;
    world.setWorkspace(restocked);

    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep',
      '--end-at-zero', '--relist-on-restock', '--belief-store', beliefPath,
    ]);
    const summary = lastJson(world.stdout);
    expect(summary).toMatchObject({ status: 'swept', relisted: 1, failed: 0 });
    const relistResult = (summary.results as Array<Record<string, unknown>>)
      .find((entry) => entry.dispatchMode === 'relisted_after_restock')!;
    expect(relistResult).toMatchObject({
      sku: SKU,
      status: 'relisted',
      newListingId: '200000000001',
      resolution: 'resolved_existing',
    });
    const relistRequest = world.requests.find((request) =>
      request.headers?.['X-EBAY-API-CALL-NAME'] === 'RelistFixedPriceItem'
      || request.body.includes('RelistFixedPriceItemRequest'))!;
    expect(relistRequest.body).toContain(`<ItemID>${LISTING_ID}</ItemID>`);
    expect(relistRequest.body).toContain('<Quantity>2</Quantity>');
    expect(relistRequest.body).toContain('<StartPrice currencyID="USD">119.95</StartPrice>');

    // The marker is consumed: a third sweep does not relist again.
    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep',
      '--end-at-zero', '--relist-on-restock', '--belief-store', beliefPath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({ relisted: 0 });
  });

  it('never relists a restocked product that carries the no-ebay hold tag', async () => {
    const world = createTradingWorld();
    const beliefPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'relist-beliefs-')), 'beliefs.sqlite',
    );
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 1 }));
    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep',
      '--end-at-zero', '--belief-store', beliefPath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({ status: 'swept', aligned: 1 });

    const restocked = JSON.parse(JSON.stringify(
      tradingWorkspace({ shopifyAvailable: 2, ebayQuantity: 2, shopifyPrice: '119.95' }),
    )) as ListingWorkspaceDto;
    (restocked.catalog as { ebay: unknown }).ebay = {
      sku: SKU, state: 'not_listed', listingId: null, offerId: null, url: null,
      activeMatchCount: 0, inventoryItemCount: 0, offerCount: 0,
      unpublishedArtifactCount: 0,
    };
    (restocked.catalog as { lifecycleStatus: string }).lifecycleStatus = 'not_listed';
    (restocked.catalog.shopify as { productTags?: string[] }).productTags = ['no-ebay'];
    (restocked as { ebayDetail: unknown }).ebayDetail = null;
    (restocked.mapping as { state: string; listingId: string | null }).state = 'shopify_only';
    (restocked.mapping as { listingId: string | null }).listingId = null;
    world.setWorkspace(restocked);

    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity', '--confirm-sweep',
      '--end-at-zero', '--relist-on-restock', '--belief-store', beliefPath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({ relisted: 0 });
    expect(world.requests.some((request) =>
      request.headers?.['X-EBAY-API-CALL-NAME'] === 'RelistFixedPriceItem'
      || request.body.includes('RelistFixedPriceItemRequest'))).toBe(false);
  });

  it('reports a provider-rejected sweep dispatch as FAILED with its code, never as aligned', async () => {
    // Production 2026-09-08: eight consecutive eBay rejections (Trading
    // refuses an available-quantity-0 revision unless the account's
    // out-of-stock option is on) were summarized as aligned=8 failed=0,
    // because "aligned" counted dispatch attempts. The operator was told the
    // sell-out backlog was cleared while eBay kept selling stock that was
    // gone -- the exact oversell the sweep exists to prevent.
    const world = createTradingWorld();
    await world.run(establishArguments('inventory', world.migrationDatabasePath));
    world.setWorkspace(tradingWorkspace({ shopifyAvailable: 0, ebayQuantity: 1 }));
    world.setResponseAck('Failure');

    await world.run(['align-sweep',
      '--migration-store', world.migrationDatabasePath,
      '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
      '--field', 'quantity',
      '--confirm-sweep',
    ]);
    const summary = lastJson(world.stdout);
    expect(summary).toMatchObject({
      command: 'align-sweep',
      status: 'swept-with-failures',
      aligned: 0,
      failed: 1,
    });
    expect((summary.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      sku: SKU,
      status: 'provider-rejected',
      code: 'TRADING_ALIGN_REJECTED',
    });
    // The rejection reached eBay exactly once and set exit code 1.
    expect(world.requests).toHaveLength(1);
    expect(world.exitCodes.at(-1)).toBe(1);
  });

  it('requires a numeric offer id for inventory targets and "none" for trading targets', async () => {
    const world = createTradingWorld();
    await world.run(['plan',
      '--catalog-id', CATALOG_ID,
      '--sku', SKU,
      '--listing-id', LISTING_ID,
      '--offer-id', '234942877011',
      '--field', 'quantity',
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'REALIGN_EXACT_TARGET_MISMATCH' });
    expect(world.requests).toHaveLength(0);
  });

  it('serializes exactly one InventoryStatus and never cross-contaminates fields', () => {
    const priceXml = buildReviseInventoryStatusXml({
      listingId: LISTING_ID,
      field: 'price',
      price: { value: '129.95', currency: 'USD' },
    });
    expect(priceXml).toContain(
      `<InventoryStatus><ItemID>${LISTING_ID}</ItemID>`
      + '<StartPrice currencyID="USD">129.95</StartPrice></InventoryStatus>',
    );
    expect((priceXml.match(/<InventoryStatus>/g) ?? []).length).toBe(1);
    expect(priceXml).not.toMatch(NO_QUANTITY);

    const quantityXml = buildReviseInventoryStatusXml({
      listingId: LISTING_ID,
      field: 'quantity',
      quantity: 0,
    });
    expect(quantityXml).toContain('<Quantity>0</Quantity>');
    expect(quantityXml).not.toMatch(NO_START_PRICE);

    expect(() => buildReviseInventoryStatusXml({
      listingId: 'not-an-item-id', field: 'quantity', quantity: 1,
    })).toThrow(TradingAlignDispatchError);
    expect(() => buildReviseInventoryStatusXml({
      listingId: LISTING_ID, field: 'quantity', quantity: -1,
    })).toThrow(TradingAlignDispatchError);
    expect(() => buildReviseInventoryStatusXml({
      listingId: LISTING_ID, field: 'price', price: { value: '0', currency: 'USD' },
    })).toThrow(TradingAlignDispatchError);
    expect(() => buildReviseInventoryStatusXml({
      listingId: LISTING_ID, field: 'price', price: { value: '12.345', currency: 'USD' },
    })).toThrow(TradingAlignDispatchError);
    expect(() => buildReviseInventoryStatusXml({
      listingId: LISTING_ID, field: 'price', price: { value: '12.95', currency: 'usd' },
    })).toThrow(TradingAlignDispatchError);
  });
});

describe('price alignment below a Best Offer floor (L105, incident #200)', () => {
  // Production shape: AFF050S-700-U029 / 147436215816 — eBay refused every
  // price sweep with 23004 "The Best Offer Auto Accept Price must be less
  // than the Buy It Now price" because the auto-accept sat at 159.95.
  it('lowers the colliding floors in the same single revise and reconciles', async () => {
    const world = createTradingWorld();
    world.setWorkspace(tradingWorkspace({
      shopifyAvailable: 1, ebayQuantity: 1,
      shopifyPrice: '159.95', ebayPrice: '179.95',
      autoAccept: '159.95', minimum: '150.00',
    }));
    await world.run(establishArguments('price', world.migrationDatabasePath));

    await world.run(['plan', ...targetArguments('price')]);
    const preview = lastJson(world.stdout);
    // The floors are part of the approved manifest (and its digest), so the
    // operator ceremony covers every value written.
    expect(preview.manifest).toMatchObject({
      bestOfferFloors: {
        autoAccept: { value: '142.17', currency: 'USD' },
        minimum: { value: '133.32', currency: 'USD' },
      },
    });

    await world.run(['dispatch', ...targetArguments('price'),
      '--manifest-digest', preview.manifestDigest as string,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'dispatched-and-reconciled', effect: 'effect_observed',
    });
    expect(world.requests).toHaveLength(1);
    const request = world.requests[0]!;
    expect(request.headers['X-EBAY-API-CALL-NAME']).toBe('ReviseFixedPriceItem');
    expect(request.body).toContain(
      `<Item><ItemID>${LISTING_ID}</ItemID>`
      + '<StartPrice currencyID="USD">159.95</StartPrice>'
      + '<ListingDetails><BestOfferAutoAcceptPrice currencyID="USD">142.17</BestOfferAutoAcceptPrice>'
      + '<MinimumBestOfferPrice currencyID="USD">133.32</MinimumBestOfferPrice></ListingDetails>'
      + '</Item>',
    );
    expect(request.body).not.toMatch(NO_QUANTITY);

    await world.run(['plan', ...targetArguments('price')]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'PLAN_NO_DRIFT' });
  });

  it('keeps the plain ReviseInventoryStatus (and the old digest shape) when no floor collides', async () => {
    const world = createTradingWorld();
    world.setWorkspace(tradingWorkspace({
      shopifyAvailable: 1, ebayQuantity: 1,
      shopifyPrice: '199.95', ebayPrice: '179.95', autoAccept: '159.95', minimum: '150.00',
    }));
    await world.run(establishArguments('price', world.migrationDatabasePath));
    await world.run(['plan', ...targetArguments('price')]);
    const preview = lastJson(world.stdout);
    expect(preview.manifest).not.toHaveProperty('bestOfferFloors');
    await world.run(['dispatch', ...targetArguments('price'),
      '--manifest-digest', preview.manifestDigest as string,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({ status: 'dispatched-and-reconciled' });
    expect(world.requests.map((r) => r.headers['X-EBAY-API-CALL-NAME']))
      .toEqual(['ReviseInventoryStatus']);
  });

  it('derives floors strictly below the new price, keeping the seller ratio', () => {
    const usd = (value: string) => ({ value, currency: 'USD' });
    // Only the minimum collides: auto-accept is untouched (still written so
    // the pair stays consistent), minimum keeps its ratio to the old price.
    expect(deriveBestOfferFloors({
      oldPrice: usd('200.00'), newPrice: usd('100.00'),
      autoAccept: null, minimum: usd('120.00'),
    })).toEqual({ autoAccept: null, minimum: usd('60.00') });
    // No old price to scale from: one cent below the limit.
    expect(deriveBestOfferFloors({
      oldPrice: null, newPrice: usd('100.00'), autoAccept: usd('100.00'), minimum: null,
    })).toEqual({ autoAccept: usd('99.99'), minimum: null });
    // Nothing collides: nothing extra is written.
    expect(deriveBestOfferFloors({
      oldPrice: usd('200.00'), newPrice: usd('150.00'),
      autoAccept: usd('140.00'), minimum: usd('100.00'),
    })).toBeNull();
    // A currency it cannot reason about fails closed (eBay keeps refusing loudly).
    expect(deriveBestOfferFloors({
      oldPrice: usd('200.00'), newPrice: usd('100.00'),
      autoAccept: { value: '150.00', currency: 'CAD' }, minimum: null,
    })).toBeNull();
  });

  it('refuses a floors revise that would still violate eBay 23004', () => {
    const price = { value: '100.00', currency: 'USD' };
    expect(() => buildRevisePriceWithBestOfferFloorsXml({
      listingId: LISTING_ID, price,
      floors: { autoAccept: { value: '100.00', currency: 'USD' }, minimum: null },
    })).toThrow(TradingAlignDispatchError);
    expect(() => buildRevisePriceWithBestOfferFloorsXml({
      listingId: LISTING_ID, price,
      floors: { autoAccept: { value: '90.00', currency: 'USD' },
        minimum: { value: '90.00', currency: 'USD' } },
    })).toThrow(TradingAlignDispatchError);
    expect(() => buildRevisePriceWithBestOfferFloorsXml({
      listingId: LISTING_ID, price, floors: { autoAccept: null, minimum: null },
    })).toThrow(TradingAlignDispatchError);
  });
});
