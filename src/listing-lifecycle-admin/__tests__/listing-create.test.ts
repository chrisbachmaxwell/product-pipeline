/**
 * Contract tests for the isolated listing-lifecycle operator CLI's CREATE
 * dispatch. Everything runs against real on-disk listing-control and
 * migration-state stores; only the live workspace read and the provider HTTP
 * adapter are faked. No network access of any kind occurs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMigrationStore,
  deriveScopeKey,
  openMigrationStore,
  openMigrationStoreReadOnly,
  type IntegrationScope,
} from '../../migration-store/index.js';
import {
  initializeListingControlStore,
  openListingControlStoreReadOnly,
  sha256Digest,
  type ListingRevision,
} from '../../listing-control-store/index.js';
import { LISTING_DRAFT_SCOPE } from '../../listing-control-config.js';
import {
  createListingDraftService,
  parseSaveListingDraftRequest,
} from '../../server/listing-draft-service.js';
import { findUnresolvedListingCreateFromArgv } from '../../server/migration-state-reader.js';
import type { ListingWorkspaceDto } from '../../server/listing-workspace-reader.js';
import {
  applyListingCreateDescriptionTemplate,
  buildListingCreatePayloads,
  classifyCreateOutcome,
  deriveListingCreateManifest,
  ListingLifecycleManifestError,
  MAX_INVENTORY_PRODUCT_DESCRIPTION_LENGTH,
} from '../manifest.js';
import * as createManifest from '../manifest.js';
import * as draftService from '../../server/listing-draft-service.js';
import { renderListingDescription } from '../../server/listing-description-template.js';
import {
  buildListingLifecycleAdminProgram,
  type ListingLifecycleAdminDependencies,
  type ListingLifecycleAdminIo,
} from '../program.js';
import {
  ListingCreateDispatchError,
  type ListingCreateDispatchAdapter,
} from '../create-dispatch-adapter.js';

const MIGRATION_SCOPE: IntegrationScope = {
  shopifyStoreDomain: LISTING_DRAFT_SCOPE.shopifyStoreDomain,
  ebayEnvironment: LISTING_DRAFT_SCOPE.ebayEnvironment,
  ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
  ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
};
const CATALOG_ID = 'shopify-variant:gid://shopify/ProductVariant/55396000700001';
const VARIANT_GID = 'gid://shopify/ProductVariant/55396000700001';
const PRODUCT_GID = 'gid://shopify/Product/10310708200001';
const SKU = 'CAN2470-U300';
const OFFER_ID = '558800112233';
const LISTING_ID = '147600000001';
const IMAGE_URL = 'https://cdn.shopify.com/s/files/1/0001/products/canon-2470.jpg';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A fresh not-listed (unmanaged) workspace row: Shopify only, zero eBay artifacts. */
function notListedWorkspace(amount = '149.95'): ListingWorkspaceDto {
  return {
    schemaVersion: 1,
    evidence: {
      catalogObservedAtUtc: '2026-08-19T18:59:00.000Z',
      detailObservedAtUtc: null,
      freshness: 'live', backgroundRefreshSeconds: 60,
      remoteReadPerformed: false, externalWritesPerformed: 0,
    },
    catalog: {
      id: CATALOG_ID,
      shopify: {
        productId: PRODUCT_GID, variantId: VARIANT_GID, sku: SKU,
        title: 'Canon EF 24-70mm f/2.8L', variantTitle: 'Default',
        productStatus: 'ACTIVE', primaryImageUrl: null, imageCount: 1, available: 2,
        price: { amount, currency: 'USD' },
      },
      ebay: {
        sku: SKU, state: 'not_listed', listingId: null, offerId: null, url: null,
        activeMatchCount: 0, inventoryItemCount: 0,
        offerCount: 0, unpublishedArtifactCount: 0,
      },
      lifecycleStatus: 'not_listed',
      lastVerifiedAtUtc: '2026-08-19T18:59:00.000Z',
      audit: { verified: true, evidenceState: 'live_verified', unresolvedCount: 0,
        attentionReasons: [], recoverySupported: false, currentRemoteStateVerified: true },
    },
    mapping: {
      state: 'shopify_only', joinKey: 'exact_raw_sku',
      shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID,
      inventorySku: null, offerId: null, listingId: null,
      managementModel: 'none',
      ownership: { listing: 'unverified', mapping: 'unverified',
        price: 'marketplace_connect', inventory: 'marketplace_connect' },
      editMode: 'read_only',
    },
    ebayDetail: null,
  };
}

/** The same item after a successful create: a fully bound active inventory listing. */
function listedWorkspace(descriptionHtml: string | null = 'Clean plain text description'):
ListingWorkspaceDto {
  return {
    schemaVersion: 1,
    evidence: {
      catalogObservedAtUtc: '2026-08-19T19:10:00.000Z',
      detailObservedAtUtc: '2026-08-19T19:10:01.000Z',
      freshness: 'live', backgroundRefreshSeconds: 60,
      remoteReadPerformed: true, externalWritesPerformed: 0,
    },
    catalog: {
      id: CATALOG_ID,
      shopify: {
        productId: PRODUCT_GID, variantId: VARIANT_GID, sku: SKU,
        title: 'Canon EF 24-70mm f/2.8L', variantTitle: 'Default',
        productStatus: 'ACTIVE', primaryImageUrl: null, imageCount: 1, available: 2,
        price: { amount: '149.95', currency: 'USD' },
      },
      ebay: {
        sku: SKU, state: 'active', listingId: LISTING_ID, offerId: OFFER_ID,
        url: `https://www.ebay.com/itm/${LISTING_ID}`,
        activeMatchCount: 1, inventoryItemCount: 1,
        offerCount: 1, unpublishedArtifactCount: 0,
      },
      lifecycleStatus: 'active',
      lastVerifiedAtUtc: '2026-08-19T19:10:00.000Z',
      audit: { verified: true, evidenceState: 'live_verified', unresolvedCount: 0,
        attentionReasons: [], recoverySupported: false, currentRemoteStateVerified: true },
    },
    mapping: {
      state: 'mapped', joinKey: 'exact_raw_sku',
      shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID,
      inventorySku: SKU, offerId: OFFER_ID, listingId: LISTING_ID,
      managementModel: 'inventory_offer',
      ownership: { listing: 'unverified', mapping: 'unverified',
        price: 'marketplace_connect', inventory: 'marketplace_connect' },
      editMode: 'read_only',
    },
    ebayDetail: {
      schemaVersion: 1,
      evidence: { source: 'ebay-trading-get-item+ebay-inventory-detail',
        observedAtUtc: '2026-08-19T19:10:01.000Z', complete: true,
        remoteReadPerformed: true, externalWritesPerformed: 0, requestCount: 4 },
      identity: { sellerId: 'usedcameragear', marketplaceId: 'EBAY_US', mappingState: 'mapped',
        shopifyProductId: PRODUCT_GID, shopifyVariantId: VARIANT_GID, sku: SKU,
        listingId: LISTING_ID,
        publicListingUrl: `https://www.ebay.com/itm/${LISTING_ID}`, offerId: OFFER_ID },
      actual: {
        lifecycle: { status: 'ACTIVE', active: true, format: 'FIXED_PRICE', duration: 'GTC',
          startAtUtc: null, endAtUtc: null },
        content: { title: 'Canon EF 24-70mm f/2.8L',
          descriptionHtml,
          imageUrls: [IMAGE_URL] },
        category: { primary: { id: '3323', name: 'Lenses' }, secondary: null, storeCategories: [] },
        condition: { id: '3000', name: 'Used', description: 'Excellent glass', descriptors: [] },
        aspects: { Brand: ['Canon'], Type: ['Camera Lens'] },
        identifiers: { brand: 'Canon', mpn: null, upc: [], ean: [], isbn: [], epid: null },
        commerce: { price: { value: '149.95', currency: 'USD' }, totalQuantity: 2, soldQuantity: 0,
          availableQuantity: 2, availableQuantityBasis: 'reported', bestOfferEnabled: false },
        policies: { fulfillmentPolicyId: '111', paymentPolicyId: '222', returnPolicyId: '333',
          paymentMethods: [], shippingType: null, domesticServices: [], internationalServices: [],
          returnsAccepted: true, returnPeriod: null, returnShippingCostPayer: null },
        location: { publicLocation: 'Utah', countryCode: 'US' },
      },
      management: { model: 'inventory_offer', controlApi: 'inventory', joinKey: 'exact_raw_sku',
        exactBindings: { seller: true, listing: true, sku: true, inventoryItem: true,
          offer: true, offerToListing: true }, lifecycleAligned: true,
        inventoryItem: { sku: SKU, content: { title: 'Canon EF 24-70mm f/2.8L',
          descriptionHtml: null, imageUrls: [IMAGE_URL] }, condition: { id: '3000', name: 'Used',
          description: 'Excellent glass', descriptors: [] }, aspects: { Brand: ['Canon'], Type: ['Camera Lens'] },
          identifiers: { brand: 'Canon', mpn: null, upc: [], ean: [], isbn: [], epid: null },
          shipToLocationQuantity: 2 },
        offer: { offerId: OFFER_ID, sku: SKU, marketplaceId: 'EBAY_US', status: 'PUBLISHED',
          listingStatus: 'ACTIVE', listingOnHold: false, soldQuantity: 0, format: 'FIXED_PRICE',
          duration: 'GTC', descriptionHtml: null, primaryCategoryId: '3323',
          secondaryCategoryId: null, storeCategoryNames: [], price: null, availableQuantity: 2,
          quantityLimitPerBuyer: null, bestOfferEnabled: false, autoAcceptPrice: null,
          autoDeclinePrice: null, fulfillmentPolicyId: '111', paymentPolicyId: '222',
          returnPolicyId: '333', merchantLocationKey: 'warehouse-1',
          includeCatalogProductDetails: false },
      },
    },
  };
}

/** The created-offer-but-publish-failed state: an unpublished offer artifact. */
function offerPendingWorkspace(): ListingWorkspaceDto {
  const base = notListedWorkspace();
  return {
    ...base,
    catalog: {
      ...base.catalog,
      ebay: {
        ...base.catalog.ebay,
        state: 'attention', listingId: null, offerId: OFFER_ID,
        activeMatchCount: 0, inventoryItemCount: 1,
        offerCount: 1, unpublishedArtifactCount: 1,
      },
      lifecycleStatus: 'attention',
    },
    mapping: { ...base.mapping, state: 'attention' },
  };
}

/** Inventory PUT succeeded, but no offer was returned or observed yet. */
function inventoryOnlyWorkspace(): ListingWorkspaceDto {
  const base = notListedWorkspace();
  return {
    ...base,
    catalog: {
      ...base.catalog,
      ebay: {
        ...base.catalog.ebay,
        state: 'attention', inventoryItemCount: 1,
      },
      lifecycleStatus: 'attention',
    },
    mapping: { ...base.mapping, state: 'attention' },
  };
}

type DraftValues = {
  title: string | null;
  category: string | null;
  condition: string | null;
  conditionDescription: string | null;
  description: string | null;
  images: string | null;
  itemSpecifics: string | null;
  fulfillmentPolicyId: string | null;
  paymentPolicyId: string | null;
  returnPolicyId: string | null;
  merchantLocation: string | null;
};

const DEFAULT_DRAFT: DraftValues = {
  title: null,
  category: '3323',
  condition: '3000',
  conditionDescription: 'Excellent glass',
  description: 'Clean plain text description',
  images: JSON.stringify([IMAGE_URL]),
  itemSpecifics: JSON.stringify({ Brand: ['Canon'], Type: ['Camera Lens'] }),
  fulfillmentPolicyId: '111',
  paymentPolicyId: '222',
  returnPolicyId: '333',
  merchantLocation: 'warehouse-1',
};

type RunOptions = Pick<ListingLifecycleAdminDependencies, 'now' | 'openMigration' | 'readCreatedWorkspace'>;

type World = {
  draftDatabasePath: string;
  migrationDatabasePath: string;
  revision: ListingRevision;
  setWorkspace: (dto: ListingWorkspaceDto) => void;
  adapterCalls: string[];
  itemPayloads: Array<Record<string, unknown>>;
  offerPayloads: Array<Record<string, unknown>>;
  publishCalls: string[];
  failItemPut: () => void;
  loseItemPutResponse: () => void;
  failOffer: () => void;
  failPublish: () => void;
  stdout: string[];
  stderr: string[];
  exitCodes: number[];
  run: (argv: string[], options?: RunOptions) => Promise<void>;
};

async function createWorld(draftOverrides: Partial<DraftValues> = {}, amount?: string): Promise<World> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-lifecycle-create-'));
  fs.chmodSync(root, 0o700);
  roots.push(root);

  const draftDatabasePath = path.join(root, 'listing-control.sqlite');
  initializeListingControlStore({
    databasePath: draftDatabasePath,
    scope: LISTING_DRAFT_SCOPE,
    createdAtUtc: '2026-08-19T18:00:00.000Z',
  }).close();

  let current = notListedWorkspace(amount);
  const service = createListingDraftService({
    readWorkspace: async () => current,
    databasePath: () => draftDatabasePath,
    writerInstanceReady: () => true,
  });
  const opened = await service.get(CATALOG_ID, true);
  await service.save(parseSaveListingDraftRequest({
    schemaVersion: 1, action: 'save_local_draft', catalogId: CATALOG_ID,
    expectedRevisionDigest: null,
    base: { sourceDigest: opened.base.sourceDigest, ebayDigest: opened.base.ebayDigest },
    draft: { ...DEFAULT_DRAFT, ...draftOverrides },
  }), 'shopify-user:operator');
  const draftStore = openListingControlStoreReadOnly({
    databasePath: draftDatabasePath, expectedScope: LISTING_DRAFT_SCOPE,
  });
  const revision = draftStore.getLatestRevision(VARIANT_GID);
  draftStore.close();
  if (!revision) throw new Error('revision fixture was not created');

  const migrationDatabasePath = path.join(root, 'migration-state.sqlite');
  createMigrationStore({
    databasePath: migrationDatabasePath,
    scope: MIGRATION_SCOPE,
    createdAtUtc: '2026-08-19T18:00:00.000Z',
  }).close();

  const adapterCalls: string[] = [];
  const itemPayloads: Array<Record<string, unknown>> = [];
  const offerPayloads: Array<Record<string, unknown>> = [];
  const publishCalls: string[] = [];
  let itemPutFailure: 'definite_no_effect' | 'outcome_unknown' | null = null;
  let offerFails = false;
  let publishFails = false;
  const adapter: ListingCreateDispatchAdapter = Object.freeze({
    putInventoryItem: async (_sku, payload) => {
      adapterCalls.push('putInventoryItem');
      if (itemPutFailure === 'definite_no_effect') {
        throw new ListingCreateDispatchError(
          'CREATE_DISPATCH_WRITE_FAILED',
          'definite_no_effect',
          Object.freeze({
            statusFamily: 'http_4xx',
            statusCode: 400,
            ebayErrorIds: Object.freeze([25002]),
            ebayErrorMessages: Object.freeze(['A user error has occurred']),
          }),
        );
      }
      if (itemPutFailure === 'outcome_unknown') {
        throw new Error('provider secret token=VERY_SECRET https://api.ebay.com/private raw-body');
      }
      itemPayloads.push(payload);
      current = inventoryOnlyWorkspace();
    },
    createOffer: async (payload) => {
      adapterCalls.push('createOffer');
      if (offerFails) throw new Error('offer secret token=VERY_SECRET raw-body');
      offerPayloads.push(payload);
      current = offerPendingWorkspace();
      return OFFER_ID;
    },
    publishOffer: async (offerId) => {
      adapterCalls.push('publishOffer');
      publishCalls.push(offerId);
      if (publishFails) throw new Error('publish secret token=VERY_SECRET raw-body');
      const description = offerPayloads.at(-1)?.listingDescription;
      current = listedWorkspace(typeof description === 'string' ? description : null);
      return LISTING_ID;
    },
  });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCodes: number[] = [];
  const io: ListingLifecycleAdminIo = {
    stdout: (message) => stdout.push(message),
    stderr: (message) => stderr.push(message),
    setExitCode: (code) => exitCodes.push(code),
  };
  const run = async (argv: string[], options: RunOptions = {}): Promise<void> => {
    await buildListingLifecycleAdminProgram({
      ...options,
      readWorkspace: async () => current,
      draftDatabasePath: () => draftDatabasePath,
      createCreateAdapter: () => adapter,
      io,
    }).parseAsync(argv, { from: 'user' });
  };

  return {
    draftDatabasePath,
    migrationDatabasePath,
    revision,
    setWorkspace: (dto) => { current = dto; },
    adapterCalls,
    itemPayloads,
    offerPayloads,
    publishCalls,
    failItemPut: () => { itemPutFailure = 'definite_no_effect'; },
    loseItemPutResponse: () => { itemPutFailure = 'outcome_unknown'; },
    failOffer: () => { offerFails = true; },
    failPublish: () => { publishFails = true; },
    stdout,
    stderr,
    exitCodes,
    run,
  };
}

function targetArguments(revisionDigest: string): string[] {
  return [
    '--catalog-id', CATALOG_ID,
    '--sku', SKU,
    '--revision-digest', revisionDigest,
  ];
}

function establishArguments(world: World): string[] {
  return ['establish-ownership',
    '--migration-store', world.migrationDatabasePath,
    '--confirm-scope', deriveScopeKey(MIGRATION_SCOPE),
    '--evidence-digest', `sha256:${'a'.repeat(64)}`,
    '--responsibility', 'listingCreate',
  ];
}

function lastJson(lines: string[]): Record<string, unknown> {
  expect(lines.length).toBeGreaterThan(0);
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
}

async function interruptedCreate() {
  const world = await createWorld();
  const target = targetArguments(world.revision.revisionDigest);
  const ledger = ['--migration-store', world.migrationDatabasePath];
  const dispatchedAt = Date.parse('2026-08-19T20:00:00.000Z');
  const after = (ms: number) => ({ now: () => new Date(dispatchedAt + ms) });
  await world.run(establishArguments(world), after(0));
  await world.run(['preflight-create', ...target]);
  const manifestDigest = lastJson(world.stdout).manifestDigest as string;
  world.loseItemPutResponse();
  await world.run(['dispatch-create', ...target, '--manifest-digest', manifestDigest, ...ledger], {
    ...after(0),
    openMigration: (input) => {
      const store = openMigrationStore(input);
      vi.spyOn(store, 'requirePostDispatchReconciliation').mockImplementationOnce(() => {
        throw new Error('interrupted before recording reconciliation_required');
      });
      return store;
    },
  });
  const open = findUnresolvedListingCreateFromArgv(ledger, SKU, true);
  if (!open) throw new Error('interrupted create attempt was not recorded');
  const { jobId, attemptId } = open;
  const snapshot = () => {
    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath, expectedScope: MIGRATION_SCOPE,
    });
    try {
      return {
        job: store.getJobStatus(jobId),
        attempt: store.getAttemptStatus(jobId, attemptId),
        counts: store.getCounts(),
        audit: store.verifyAuditChain(),
      };
    } finally {
      store.close();
    }
  };
  expect(snapshot()).toMatchObject({
    job: { state: 'dispatching' },
    attempt: { resolution: null, recordedAtUtc: after(0).now().toISOString() },
    audit: { valid: true },
  });
  const reconcile = ['reconcile', '--action', 'create', ...target, ...ledger,
    '--job-id', jobId, '--attempt-id', attemptId];
  return { world, after, ledger, reconcile, snapshot };
}

describe('listing-lifecycle operator CLI — create', () => {
  it('dispatches one approved create end to end with durable state and reconciliation', async () => {
    const world = await createWorld();

    await world.run(establishArguments(world));
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'established', responsibility: 'listingCreate', version: 2,
    });

    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    const preview = lastJson(world.stdout);
    expect(preview).toMatchObject({
      command: 'preflight-create',
      status: 'preview',
      manifestSchemaVersion: 3,
      proposed: expect.objectContaining({
        bestOfferEnabled: true,
        conditionId: '3000',
        conditionEnum: 'USED_EXCELLENT',
        categoryId: '3323',
        merchantLocationKey: 'warehouse-1',
        price: { amount: '149.95', currency: 'USD' },
        quantity: 2,
      }),
    });
    expect(world.exitCodes.at(-1)).toBe(2);
    const manifestDigest = preview.manifestDigest as string;
    expect(manifestDigest).toMatch(/^sha256:[a-f0-9]{64}$/);

    // Wrong manifest digest is an exact-approval mismatch: nothing dispatches.
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', `sha256:${'b'.repeat(64)}`,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_MANIFEST_DIGEST_MISMATCH' });
    expect(world.adapterCalls).toHaveLength(0);

    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch-create',
      status: 'dispatched-and-reconciled',
      specificsStatus: 'verified',
      effect: 'created_state_observed',
      resolution: 'resolved_existing',
      providerDispatchReported: true,
      offerId: OFFER_ID,
      listingId: LISTING_ID,
      manifestDigest,
      externalCommerceWritesAttempted: 3,
    });
    expect(typeof dispatched.jobId).toBe('string');
    expect(typeof dispatched.attemptId).toBe('string');
    expect(typeof dispatched.intentKey).toBe('string');

    // The bounded provider sequence: item PUT, offer POST, publish POST.
    expect(world.adapterCalls).toEqual(['putInventoryItem', 'createOffer', 'publishOffer']);
    expect(world.itemPayloads).toHaveLength(1);
    expect(world.itemPayloads[0]).toEqual({
      product: {
        title: 'Canon EF 24-70mm f/2.8L',
        imageUrls: [IMAGE_URL],
        description: 'Clean plain text description',
        aspects: { Brand: ['Canon'], Type: ['Camera Lens'] },
      },
      condition: 'USED_EXCELLENT',
      conditionDescription: 'Excellent glass',
      availability: { shipToLocationAvailability: { quantity: 2 } },
    });
    expect(world.offerPayloads).toHaveLength(1);
    expect(world.offerPayloads[0]).toEqual({
      sku: SKU,
      marketplaceId: 'EBAY_US',
      format: 'FIXED_PRICE',
      availableQuantity: 2,
      categoryId: '3323',
      listingPolicies: {
        bestOfferTerms: { bestOfferEnabled: true },
        fulfillmentPolicyId: '300881104011', paymentPolicyId: '222', returnPolicyId: '333',
      },
      pricingSummary: { price: { value: '149.95', currency: 'USD' } },
      merchantLocationKey: 'warehouse-1',
      listingDuration: 'GTC',
      includeCatalogProductDetails: false,
      listingDescription: 'Clean plain text description',
    });
    expect(world.publishCalls).toEqual([OFFER_ID]);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'resolved_existing',
      responsibility: 'listingCreate',
    });
    expect(store.getCounts()).toMatchObject({
      idempotency_intents: 1,
      action_approvals: 1,
      approval_consumptions: 1,
      execution_jobs: 1,
      intent_attempts: 1,
      attempt_resolutions: 1,
      target_effect_observations: 1,
      listing_revise_observations: 0,
      order_links: 0,
      order_watermarks: 0,
    });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();

    // Replaying after a successful create is denied by the fresh target gate:
    // the item is now listed, so there is nothing left to create.
    const callsBefore = world.adapterCalls.length;
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_TARGET_ALREADY_LISTED' });
    expect(world.adapterCalls.length).toBe(callsBefore);
  });

  it('binds the opt-in branded HTML to preflight, dispatch payloads, and reconciliation', async () => {
    const world = await createWorld();
    await world.run(establishArguments(world));

    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v2',
    ]);
    const preview = lastJson(world.stdout);
    expect(preview).toMatchObject({
      status: 'preview',
      descriptionTemplate: { templateVersion: 'ucg-branded-v2', applied: true },
    });
    const manifestDigest = preview.manifestDigest as string;

    // A templated digest cannot authorize an untemplated dispatch.
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_MANIFEST_DIGEST_MISMATCH' });
    expect(world.adapterCalls).toHaveLength(0);

    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v2',
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'dispatched-and-reconciled',
      effect: 'created_state_observed',
      descriptionTemplate: { templateVersion: 'ucg-branded-v2', applied: true },
    });
    const itemDescription = (world.itemPayloads[0]?.product as Record<string, unknown>)
      .description;
    const offerDescription = world.offerPayloads[0]?.listingDescription;
    expect(itemDescription).toBe('Clean plain text description');
    expect(offerDescription).toContain('<!-- template:ucg-branded-v2 -->');
    expect(offerDescription).not.toBe(itemDescription);
    expect(world.offerPayloads[0]?.listingPolicies).toMatchObject({
      bestOfferTerms: { bestOfferEnabled: true },
    });
  });

  it.each([
    ['99.99', '297085894011'], ['100.00', '297085894011'], ['100.01', '300881104011'],
  ])('preflights and dispatches Shopify price %s with fulfillment policy %s', async (price, fulfillmentPolicyId) => {
    const world = await createWorld({ fulfillmentPolicyId: price === '100.00' ? null : '111' }, price);
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    const preview = lastJson(world.stdout);
    expect(preview).toMatchObject({ status: 'preview', proposed: { fulfillmentPolicyId, price: { amount: price } } });
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', preview.manifestDigest as string, '--migration-store', world.migrationDatabasePath,
    ]);
    expect(world.offerPayloads).toMatchObject([{
      listingPolicies: { fulfillmentPolicyId, bestOfferTerms: { bestOfferEnabled: true } },
      pricingSummary: { price: { value: price } },
    }]);
  });

  it.each([
    ['the original draft policy', '111', '111', false],
    ['price-based fulfillment', '111', '300881104011', false],
    ['price-based fulfillment without a draft policy', null, '300881104011', false],
    ['the branded template and price-based policy', null, '300881104011', true],
  ] as const)('blocks replay and reconciles pre-Best-Offer jobs using %s', async (_, savedPolicy, fulfillmentPolicyId, branded) => {
    const world = await createWorld({ fulfillmentPolicyId: savedPolicy });
    await world.run(establishArguments(world));
    const base = deriveListingCreateManifest(world.revision);
    const current = branded ? applyListingCreateDescriptionTemplate({
      derived: base, revision: world.revision, templateVersion: 'ucg-branded-v2',
    }) : base;
    const { bestOfferEnabled, ...prior } = current.manifest.proposed;
    expect(bestOfferEnabled).toBe(true);
    const oldDigest = sha256Digest({
      ...current.manifest, schemaVersion: 2, proposed: { ...prior, fulfillmentPolicyId },
    });
    const identifiers = targetArguments(world.revision.revisionDigest);
    const target = branded ? [...identifiers, '--description-template', 'ucg-branded-v2'] : identifiers;
    const ledger = ['--migration-store', world.migrationDatabasePath];
    await world.run(['dispatch-create', ...target, '--manifest-digest', oldDigest, ...ledger]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_MANIFEST_DIGEST_MISMATCH' });
    expect(world.adapterCalls).toHaveLength(0);

    // Seed the ledger with the historical approval digest. Stop at the first
    // simulated PUT, before creating any offer with the new terms.
    const legacy = vi.spyOn(createManifest, 'deriveListingCreateManifest')
      .mockReturnValue({ ...current, manifestDigest: oldDigest });
    let dispatched: Record<string, unknown>;
    try {
      world.loseItemPutResponse();
      await world.run(['dispatch-create', ...identifiers, '--manifest-digest', oldDigest, ...ledger]);
      dispatched = lastJson(world.stdout);
      expect(dispatched.status).toBe('dispatched-unresolved');
    } finally {
      legacy.mockRestore();
    }
    await world.run(['dispatch-create', ...target, '--manifest-digest', current.manifestDigest, ...ledger]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_INTENT_ALREADY_RECORDED' });
    expect(world.adapterCalls).toEqual(['putInventoryItem']);
    world.setWorkspace(listedWorkspace(current.manifest.proposed.description));
    await world.run(['reconcile', '--action', 'create', ...target, ...ledger,
      '--job-id', dispatched.jobId as string, '--attempt-id', dispatched.attemptId as string,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({ status: 'reconciled', externalWritesPerformed: 0 });
  });

  it('re-derives the templated intent and exact HTML during recovery reconciliation', async () => {
    const world = await createWorld();
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v2',
    ]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    world.failPublish();
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v2',
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({ status: 'dispatched-unresolved' });
    const ledger = ['--migration-store', world.migrationDatabasePath];
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toMatchObject({
      jobId: dispatched.jobId, attemptId: dispatched.attemptId, evidenceDigest: manifestDigest,
      reservedAtUtc: expect.any(String),
    });
    expect(findUnresolvedListingCreateFromArgv(ledger, 'OTHER-SKU', true)).toBeNull();
    const missing = ['--migration-store', world.migrationDatabasePath + '.missing'];
    expect(() => findUnresolvedListingCreateFromArgv(missing, SKU, true)).toThrow('CREATE_LEDGER_UNAVAILABLE');
    expect(findUnresolvedListingCreateFromArgv(missing, SKU)).toBeNull();
    const exactHtml = world.offerPayloads[0]?.listingDescription as string;
    world.setWorkspace(listedWorkspace(exactHtml));

    // Omitting the template derives a different desired-state intent.
    await world.run(['reconcile',
      '--action', 'create', '--catalog-id', CATALOG_ID, '--sku', SKU,
      '--revision-digest', world.revision.revisionDigest,
      '--migration-store', world.migrationDatabasePath,
      '--job-id', dispatched.jobId as string, '--attempt-id', dispatched.attemptId as string,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_INTENT_NOT_FOUND' });

    await world.run(['reconcile',
      '--action', 'create', '--catalog-id', CATALOG_ID, '--sku', SKU,
      '--revision-digest', world.revision.revisionDigest,
      '--description-template', 'ucg-branded-v2',
      '--migration-store', world.migrationDatabasePath,
      '--job-id', dispatched.jobId as string, '--attempt-id', dispatched.attemptId as string,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'reconciled',
      effect: 'created_state_observed',
      resolution: 'resolved_existing',
      descriptionTemplate: { templateVersion: 'ucg-branded-v2', applied: true },
    });
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toBeNull();
  });

  it('blocks a new conflict at preflight and changed specifics at dispatch before writing', async () => {
    const world = await createWorld();
    const target = targetArguments(world.revision.revisionDigest);
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...target]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    const review = vi.spyOn(draftService, 'reviewCreateSpecifics')
      .mockResolvedValueOnce({ modelId: null, review: ['Different mount'], notes: [], changed: true })
      .mockResolvedValueOnce({ modelId: null, review: [], notes: [], changed: true });
    try {
      await world.run(['preflight-create', ...target]);
      expect(lastJson(world.stderr)).toMatchObject({ command: 'preflight-create', code: 'CREATE_SPECIFICS_REVIEW' });
      await world.run(['dispatch-create', ...target, '--manifest-digest', manifestDigest,
        '--migration-store', world.migrationDatabasePath]);
      expect(lastJson(world.stderr)).toMatchObject({ command: 'dispatch-create', code: 'CREATE_BASE_STALE' });
      expect(review).toHaveBeenCalledTimes(2);
      expect(world.adapterCalls).toHaveLength(0);
    } finally { review.mockRestore(); }
  });

  it('requires exact live and inventory specifics, then verifies the original receipt without another write', async () => {
    const approved = { Brand: ['Canon'], Features: ['Weather Sealed', 'Image Stabilization'], Type: ['Camera Lens'] };
    const world = await createWorld({ itemSpecifics: JSON.stringify(approved) });
    const target = targetArguments(world.revision.revisionDigest);
    const ledger = ['--migration-store', world.migrationDatabasePath];
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...target]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    const exact = listedWorkspace();
    const detail = exact.ebayDetail!;
    const saved = { ...approved, Features: [...approved.Features].reverse() };
    const item = { ...detail.management.inventoryItem!, aspects: saved };
    const observed = {
      ...exact, ebayDetail: { ...detail,
        actual: { ...detail.actual, aspects: saved },
        management: { ...detail.management, inventoryItem: item },
      },
    };

    // eBay accepted all three writes, yet GetItem omitted the multiselect.
    await world.run(['dispatch-create', ...target, '--manifest-digest', manifestDigest, ...ledger], {
      readCreatedWorkspace: async () => ({
        ...observed, ebayDetail: { ...observed.ebayDetail, actual: detail.actual },
      }),
    });
    const sent = lastJson(world.stdout);
    expect(sent).toMatchObject({
      providerDispatchReported: true, listingId: LISTING_ID, status: 'dispatched-unresolved',
      specificsStatus: 'mismatch', unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', resolution: null,
    });
    expect(world.exitCodes.at(-1)).toBe(1);
    const reconcile = ['reconcile', '--action', 'create', ...target, ...ledger,
      '--job-id', sent.jobId as string, '--attempt-id', sent.attemptId as string];
    const check = async (dto: ListingWorkspaceDto) => {
      world.setWorkspace(dto);
      await world.run([...reconcile, '--accept-absent']);
      expect(lastJson(world.stdout)).toMatchObject({
        status: 'unresolved', effect: 'unverified', resolution: null, externalWritesPerformed: 0,
      });
      expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toMatchObject({ jobId: sent.jobId });
      return lastJson(world.stdout);
    };
    // Even explicit acceptance cannot release a known publish receipt as
    // absent or as a removable unpublished artifact during propagation lag.
    for (const dto of [notListedWorkspace(), offerPendingWorkspace()]) {
      expect(await check(dto)).toMatchObject({ unresolvedCode: 'CREATE_STATE_UNVERIFIED' });
    }
    // Another listing can have the same SKU, description, and specifics.
    const another = JSON.parse(JSON.stringify(observed)
      .replaceAll(LISTING_ID, '147600000002').replaceAll(OFFER_ID, '558800112234')) as ListingWorkspaceDto;
    expect(await check(another)).toMatchObject({ unresolvedCode: 'CREATE_STATE_UNVERIFIED' });
    expect(await check({ ...observed, ebayDetail: null })).toMatchObject({
      unresolvedCode: 'CREATE_SPECIFICS_UNVERIFIED', specificsStatus: 'unverified',
    });
    // A matching GetItem alone is insufficient when the inventory item
    // contains an extra or changed value on one approved key.
    for (const Features of [['Unverified provider text'], [...approved.Features, 'Extra']]) {
      expect(await check({ ...observed, ebayDetail: { ...observed.ebayDetail, management: {
        ...observed.ebayDetail.management, inventoryItem: { ...item, aspects: { ...saved, Features } },
      } } })).toMatchObject({ unresolvedCode: 'CREATE_SPECIFICS_MISMATCH' });
    }
    expect(world.stdout.join('')).not.toContain('Unverified provider text');
    world.setWorkspace(observed);
    await world.run(reconcile);
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'reconciled', resolution: 'resolved_existing', specificsStatus: 'verified', externalWritesPerformed: 0,
    });
    expect(world.adapterCalls).toEqual(['putInventoryItem', 'createOffer', 'publishOffer']);
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toBeNull();
    const store = openMigrationStoreReadOnly({ databasePath: world.migrationDatabasePath, expectedScope: MIGRATION_SCOPE });
    try {
      expect(store.getCreateReadbackEvidence(sent.jobId as string)).not.toBe(manifestDigest);
      expect(store.getCounts()).toMatchObject({ attempt_resolutions: 1 });
      expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    } finally { store.close(); }
  });

  // Reproduce a false negative when both reads return product identifiers separately.
  it('confirms an approved Brand and MPN from the same read identifiers, never from the other read', async () => {
    const approved = { Brand: ['Canon'], MPN: ['2514A002'], Type: ['Standard'] };
    const world = await createWorld({ itemSpecifics: JSON.stringify(approved) });
    const target = targetArguments(world.revision.revisionDigest);
    const ledger = ['--migration-store', world.migrationDatabasePath];
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...target]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    const exact = listedWorkspace();
    const detail = exact.ebayDetail!;
    type Ids = { brand: string | null; mpn: string | null; upc: string[]; ean: string[]; isbn: string[]; epid: string | null };
    const ids: Ids = { brand: 'Canon', mpn: '2514A002', upc: [], ean: [], isbn: [], epid: null };
    const shape = (input: {
      listingAspects?: Record<string, string[]>; listingIds?: Ids;
      inventoryAspects?: Record<string, string[]>; inventoryIds?: Ids;
    }): ListingWorkspaceDto => ({
      ...exact, ebayDetail: { ...detail,
        actual: { ...detail.actual, aspects: input.listingAspects ?? { Type: ['Standard'] },
          identifiers: input.listingIds ?? ids },
        management: { ...detail.management, inventoryItem: { ...detail.management.inventoryItem!,
          aspects: input.inventoryAspects ?? { Type: ['Standard'] }, identifiers: input.inventoryIds ?? ids } },
      },
    });

    // A different identifier value on either read stays a mismatch and names
    // only the field, so the next incident shows exactly what eBay changed.
    await world.run(['dispatch-create', ...target, '--manifest-digest', manifestDigest, ...ledger], {
      readCreatedWorkspace: async () => shape({ inventoryIds: { ...ids, mpn: '2514A003' } }),
    });
    const sent = lastJson(world.stdout);
    expect(sent).toMatchObject({
      listingId: LISTING_ID, status: 'dispatched-unresolved', specificsStatus: 'mismatch',
      unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', specificsDifferences: [{ field: 'MPN', source: 'inventory', reason: 'different' }],
    });
    expect(world.stdout.join('')).not.toContain('2514A003');
    const reconcile = ['reconcile', '--action', 'create', ...target, ...ledger,
      '--job-id', sent.jobId as string, '--attempt-id', sent.attemptId as string];
    for (const dto of [
      // A present specific must still match, whatever the identifier says.
      shape({ listingAspects: { Brand: ['Nikon'], Type: ['Standard'] } }),
      shape({ listingAspects: { brand: ['Nikon'], Type: ['Standard'] } }),
      shape({ listingAspects: approved, listingIds: { ...ids, brand: 'Nikon' } }),
      // The Inventory brand cannot stand in for one missing from GetItem.
      shape({ listingIds: { ...ids, brand: null } }),
      shape({ listingIds: { ...ids, brand: 'canon' } }),
    ]) {
      world.setWorkspace(dto);
      await world.run([...reconcile, '--accept-absent']);
      expect(lastJson(world.stdout)).toMatchObject({
        status: 'unresolved', resolution: null, unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', specificsDifferences: [{ field: 'Brand', source: 'listing' }],
      });
    }
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toMatchObject({ jobId: sent.jobId });

    const catalog = shape({ listingAspects: { ...approved, Type: ['Standard', 'Other'] } });
    world.setWorkspace({ ...catalog, ebayDetail: { ...catalog.ebayDetail!, actual: {
      ...catalog.ebayDetail!.actual, catalogAspectNames: ['Type'],
    } } });
    await world.run(reconcile);
    expect(lastJson(world.stdout)).toMatchObject({
      unresolvedCode: 'CREATE_SPECIFICS_MISMATCH', resolution: null,
      specificsDifferences: [{ field: 'Type', source: 'listing', reason: 'catalog' }],
    });
    const changed = shape({});
    world.setWorkspace({ ...changed, ebayDetail: { ...changed.ebayDetail!, actual: {
      ...changed.ebayDetail!.actual, content: { ...detail.actual.content, descriptionHtml: 'Different listing text' },
    } } });
    await world.run(reconcile);
    expect(lastJson(world.stdout)).toMatchObject({
      unresolvedCode: 'CREATE_DESCRIPTION_MISMATCH', specificsStatus: 'verified', resolution: null,
    });
    expect(world.stdout.join('')).not.toContain('Different listing text');

    // Recheck the same original receipt without sending another write.
    world.setWorkspace(shape({}));
    await world.run(reconcile);
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'reconciled', resolution: 'resolved_existing', specificsStatus: 'verified', externalWritesPerformed: 0,
    });
    expect(lastJson(world.stdout)).not.toHaveProperty('specificsDifferences');
    expect(world.adapterCalls).toEqual(['putInventoryItem', 'createOffer', 'publishOffer']);
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toBeNull();
  });

  it('never treats a readback timeout as a failed write, successful publish or cleanup authorization', async () => {
    const world = await createWorld();
    const target = targetArguments(world.revision.revisionDigest);
    const ledger = ['--migration-store', world.migrationDatabasePath];
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...target]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    await world.run(['dispatch-create', ...target, '--manifest-digest', manifestDigest, ...ledger], {
      readCreatedWorkspace: async () => { throw new Error('private response'); },
    });
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'dispatched-unresolved', listingId: LISTING_ID, providerDispatchReported: true,
      resolution: null, specificsStatus: 'unverified', unresolvedCode: 'CREATE_STATE_UNVERIFIED',
    });
    expect(world.stdout.join('')).not.toContain('private response');
    expect(world.stderr).toEqual([]);
    expect(world.exitCodes.at(-1)).toBe(1);
    expect(world.adapterCalls).toEqual(['putInventoryItem', 'createOffer', 'publishOffer']);
  });

  it('will not use stale, inactive, cross-market or different-category specifics as live proof', async () => {
    const world = await createWorld();
    const derived = deriveListingCreateManifest(world.revision);
    const workspace = listedWorkspace();
    const detail = workspace.ebayDetail!;
    for (const ebayDetail of [
      { ...detail, evidence: { ...detail.evidence, observedAtUtc: '2020-01-01T00:00:00.000Z' } },
      { ...detail, management: { ...detail.management, lifecycleAligned: false } },
      { ...detail, management: { ...detail.management, offer: { ...detail.management.offer!, marketplaceId: 'EBAY_GB' } } },
      { ...detail, management: { ...detail.management, offer: { ...detail.management.offer!, primaryCategoryId: '123' } } },
    ]) {
      expect(classifyCreateOutcome({
        workspace: { ...workspace, ebayDetail }, sku: SKU, approval: { derived, reportedDigest: derived.manifestDigest },
      })).toMatchObject({ kind: 'unverified', specificsStatus: 'unverified' });
    }
  });

  it('fails closed for unsupported templates and requires exact raw HTML after create', async () => {
    const world = await createWorld();
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v1',
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_TEMPLATE_UNSUPPORTED' });
    expect(world.adapterCalls).toHaveLength(0);

    const derived = deriveListingCreateManifest(world.revision);
    const templated = applyListingCreateDescriptionTemplate({
      derived,
      revision: world.revision,
      templateVersion: 'ucg-branded-v2',
    });
    const exactHtml = templated.manifest.proposed.description as string;
    expect(classifyCreateOutcome({
      workspace: listedWorkspace(exactHtml.replace(/\n/gu, '\r\n')),
      sku: SKU,
      approval: { derived: templated, reportedDigest: templated.manifestDigest },
    }).kind).toBe('observed');
    expect(classifyCreateOutcome({
      workspace: listedWorkspace(`${exactHtml} `),
      sku: SKU,
      approval: { derived: templated, reportedDigest: templated.manifestDigest },
    }).kind).toBe('unverified');
  });

  it('requires a description before deriving either provider payload', async () => {
    const world = await createWorld({ description: null });
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v2',
    ]);
    expect(lastJson(world.stderr)).toMatchObject({
      status: 'denied',
      code: 'CREATE_REQUIRED_FIELD_MISSING',
      field: 'description',
    });
    expect(world.adapterCalls).toHaveLength(0);
  });

  it('requires reviewed item specifics before deriving the Inventory payload', async () => {
    const world = await createWorld({ itemSpecifics: null });
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    expect(lastJson(world.stderr)).toMatchObject({
      status: 'denied',
      code: 'CREATE_REQUIRED_FIELD_MISSING',
      field: 'item_specifics',
    });
    expect(world.adapterCalls).toHaveLength(0);
  });

  it('accepts exactly 4,000 Inventory-description characters and denies 4,001', async () => {
    const boundary = await createWorld({
      description: 'x'.repeat(MAX_INVENTORY_PRODUCT_DESCRIPTION_LENGTH),
    });
    const derived = deriveListingCreateManifest(boundary.revision);
    expect(derived.manifest.proposed.inventoryProductDescription).toHaveLength(4_000);
    const product = buildListingCreatePayloads(derived.manifest).inventoryItemPayload.product as
      Record<string, unknown>;
    expect(product.description as string).toHaveLength(4_000);

    const over = await createWorld({
      description: 'x'.repeat(MAX_INVENTORY_PRODUCT_DESCRIPTION_LENGTH + 1),
    });
    await over.run(['preflight-create', ...targetArguments(over.revision.revisionDigest)]);
    expect(lastJson(over.stderr)).toMatchObject({
      status: 'denied',
      code: 'CREATE_INVENTORY_PRODUCT_DESCRIPTION_TOO_LARGE',
      field: 'description',
    });
    expect(over.adapterCalls).toHaveLength(0);
  });

  it('keeps the branded listing HTML intact while Inventory gets the exact base text',
    async () => {
      const renderInput = {
        templateVersion: 'ucg-branded-v2' as const,
        title: 'Canon EF 24-70mm f/2.8L',
        bodyHtml: 'x',
        conditionId: '3000',
        conditionNote: 'Excellent glass',
        imageUrls: [IMAGE_URL],
        sku: SKU,
      };
      const oneCharacterLength = renderListingDescription(renderInput).length;
      // The v2 template shell is larger than v1's; the invariant under test
      // is unchanged — the full branded page ships as the offer listing
      // description while Inventory gets the exact base text.
      const targetLength = oneCharacterLength + 3_999;
      const baseDescription = 'x'.repeat(targetLength - oneCharacterLength + 1);
      const world = await createWorld({ description: baseDescription });
      const templated = applyListingCreateDescriptionTemplate({
        derived: deriveListingCreateManifest(world.revision),
        revision: world.revision,
        templateVersion: 'ucg-branded-v2',
      });
      expect(templated.manifest.proposed.description).toHaveLength(targetLength);
      expect(templated.manifest.proposed.inventoryProductDescription).toBe(baseDescription);
      const payloads = buildListingCreatePayloads(templated.manifest);
      expect((payloads.inventoryItemPayload.product as Record<string, unknown>).description)
        .toBe(baseDescription);
      expect(payloads.offerPayload.listingDescription)
        .toBe(templated.manifest.proposed.description);
    });

  it('uses manifest schema v3 so a legacy dual-description intent cannot collide', async () => {
    const world = await createWorld();
    const derived = deriveListingCreateManifest(world.revision);
    const {
      inventoryProductDescription: _descriptionRemoved,
      aspects: _aspectsRemoved,
      listingDuration: _durationRemoved,
      bestOfferEnabled: _offersRemoved,
      ...legacyProposed
    } =
      derived.manifest.proposed;
    const { descriptionPlacement: _placementRemoved, ...legacyBase } = derived.manifest;
    const legacyManifest = {
      ...legacyBase,
      schemaVersion: 1,
      proposed: legacyProposed,
    };
    expect(derived.manifest.schemaVersion).toBe(3);
    expect(sha256Digest(legacyManifest)).not.toBe(derived.manifestDigest);
  });

  it('fails closed on already-listed targets, missing ownership, and wrong targets', async () => {
    const world = await createWorld();

    // Ownership not established yet.
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_OWNERSHIP_NOT_ESTABLISHED' });
    expect(world.adapterCalls).toHaveLength(0);

    // Wrong exact target.
    await world.run(['preflight-create',
      '--catalog-id', CATALOG_ID,
      '--sku', 'WRONG-SKU',
      '--revision-digest', world.revision.revisionDigest,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_EXACT_TARGET_MISMATCH' });

    // An already-listed target can never be a create target.
    world.setWorkspace(listedWorkspace());
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_TARGET_ALREADY_LISTED' });
    expect(world.adapterCalls).toHaveLength(0);
  });

  it('prevalidates publish prerequisites locally before any provider write', async () => {
    // A merchant location key beyond eBay's 36-character bound saves fine in
    // the draft store but is exactly the kind of fact eBay's opaque 25019
    // rejection never names; the fixed prevalidation code denies it at
    // preflight AND dispatch, before the first provider call.
    const world = await createWorld({ merchantLocation: 'w'.repeat(37) });
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    expect(lastJson(world.stderr)).toMatchObject({
      status: 'denied',
      code: 'CREATE_PREVALIDATION_MERCHANT_LOCATION',
      field: 'merchant_location',
    });
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', `sha256:${'a'.repeat(64)}`,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({
      code: 'CREATE_PREVALIDATION_MERCHANT_LOCATION',
    });
    expect(world.adapterCalls).toHaveLength(0);
  });

  it('denies a create manifest missing a required policy id, naming the field', async () => {
    const world = await createWorld({ paymentPolicyId: null });
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    expect(lastJson(world.stderr)).toMatchObject({
      command: 'preflight-create',
      status: 'denied',
      code: 'CREATE_REQUIRED_FIELD_MISSING',
      field: 'payment_policy',
    });
    expect(world.exitCodes.at(-1)).toBe(1);
  });

  it('denies an unsupported numeric condition id via the fixed mapping table', async () => {
    const world = await createWorld({ condition: '2010' });
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    expect(lastJson(world.stderr)).toMatchObject({
      code: 'CREATE_CONDITION_UNSUPPORTED',
    });

    // The pure derivation denies the same way, and each fixed table entry maps.
    const badRevision: ListingRevision = {
      ...world.revision,
      fields: world.revision.fields,
    };
    expect(() => deriveListingCreateManifest(badRevision))
      .toThrow(ListingLifecycleManifestError);
    const { manifest } = deriveListingCreateManifest({
      ...world.revision,
      fields: world.revision.fields.map((field) => field.field === 'condition'
        ? { ...field, proposedValue: '7000', overrideValue: '7000' }
        : field),
    });
    expect(manifest.proposed.conditionEnum).toBe('FOR_PARTS_OR_NOT_WORKING');
    const payloads = buildListingCreatePayloads(manifest);
    expect(payloads.inventoryItemPayload.condition).toBe('FOR_PARTS_OR_NOT_WORKING');
  });

  it('serializes eBay condition 1000 as NEW and omits its optional description', async () => {
    const world = await createWorld({ condition: '1000', conditionDescription: '' });
    const { manifest } = deriveListingCreateManifest(world.revision);
    expect(manifest.proposed).toMatchObject({
      conditionId: '1000',
      conditionEnum: 'NEW',
      conditionDescription: null,
    });
    expect(buildListingCreatePayloads(manifest).inventoryItemPayload).toMatchObject({
      condition: 'NEW',
    });
    expect(buildListingCreatePayloads(manifest).inventoryItemPayload)
      .not.toHaveProperty('conditionDescription');
  });

  it('denies a create SKU above eBay\'s 50-character maximum', async () => {
    const world = await createWorld();
    expect(() => deriveListingCreateManifest({
      ...world.revision,
      identity: { ...world.revision.identity, rawSku: 'x'.repeat(51) },
    })).toThrowError(expect.objectContaining({ code: 'CREATE_IDENTITY_MISMATCH' }));
  });

  it('omits an explicitly cleared optional condition description from the create payload',
    async () => {
      const world = await createWorld({ conditionDescription: '' });
      expect(world.revision.fields.find(
        (field) => field.field === 'condition_description',
      )).toMatchObject({ proposedValue: null, proposedSource: 'omit' });
      const derived = deriveListingCreateManifest(world.revision);
      expect(derived.manifest.proposed.conditionDescription).toBeNull();
      expect(buildListingCreatePayloads(derived.manifest).inventoryItemPayload)
        .not.toHaveProperty('conditionDescription');
    });

  it('records a provider-failed create (no offer) as a durable confirmed_missing outcome and denies replay', async () => {
    const world = await createWorld();
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;

    world.failItemPut();
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch-create',
      status: 'dispatch-failed-confirmed-missing',
      providerDispatchReported: false,
      dispatchFailureStage: 'put_inventory_item',
      dispatchFailureCode: 'CREATE_DISPATCH_WRITE_FAILED',
      dispatchFailureOutcomeClass: 'definite_no_effect',
      dispatchFailureHttpStatusFamily: 'http_4xx',
      dispatchFailureHttpStatusCode: 400,
      dispatchFailureEbayErrorIds: [25002],
      offerId: null,
      listingId: null,
      effect: 'created_state_absent',
      resolution: 'confirmed_missing',
      externalCommerceWritesAttempted: 1,
    });
    const redactedOutput = JSON.stringify([...world.stdout, ...world.stderr]);
    expect(redactedOutput).not.toContain('VERY_SECRET');
    expect(redactedOutput).not.toContain('api.ebay.com/private');
    expect(redactedOutput).not.toContain('raw-body');
    expect(world.exitCodes.at(-1)).toBe(1);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'confirmed_missing',
    });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();

    // The remote state is unchanged, so a replay of the same manifest reaches
    // — and is denied by — the durable intent-uniqueness layer.
    const callsBefore = world.adapterCalls.length;
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_INTENT_ALREADY_RECORDED' });
    expect(world.adapterCalls.length).toBe(callsBefore);
  });

  it('keeps a response-lost Inventory PUT unresolved through absence and later residue',
    async () => {
      const world = await createWorld();
      await world.run(establishArguments(world));
      await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
      const manifestDigest = lastJson(world.stdout).manifestDigest as string;

      world.loseItemPutResponse();
      await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
        '--manifest-digest', manifestDigest,
        '--migration-store', world.migrationDatabasePath,
      ]);
      const dispatched = lastJson(world.stdout);
      expect(dispatched).toMatchObject({
        status: 'dispatched-unresolved',
        providerDispatchReported: false,
        dispatchFailureStage: 'put_inventory_item',
        dispatchFailureCode: 'CREATE_DISPATCH_WRITE_FAILED',
        dispatchFailureOutcomeClass: 'outcome_unknown',
        effect: 'created_state_absent',
        resolution: null,
        externalCommerceWritesAttempted: 1,
      });
      expect(dispatched).not.toHaveProperty('dispatchFailureHttpStatusFamily');
      expect(dispatched).not.toHaveProperty('dispatchFailureHttpStatusCode');
      expect(dispatched).not.toHaveProperty('dispatchFailureEbayErrorIds');
      const redactedOutput = JSON.stringify([...world.stdout, ...world.stderr]);
      expect(redactedOutput).not.toContain('VERY_SECRET');
      expect(redactedOutput).not.toContain('api.ebay.com/private');
      expect(redactedOutput).not.toContain('raw-body');

      const callsBefore = world.adapterCalls.length;
      await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
        '--manifest-digest', manifestDigest,
        '--migration-store', world.migrationDatabasePath,
      ]);
      expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_INTENT_ALREADY_RECORDED' });
      expect(world.adapterCalls).toHaveLength(callsBefore);

      world.setWorkspace(inventoryOnlyWorkspace());
      await world.run(['reconcile',
        '--action', 'create', '--catalog-id', CATALOG_ID, '--sku', SKU,
        '--revision-digest', world.revision.revisionDigest,
        '--migration-store', world.migrationDatabasePath,
        '--job-id', dispatched.jobId as string,
        '--attempt-id', dispatched.attemptId as string,
      ]);
      expect(lastJson(world.stdout)).toMatchObject({
        status: 'unresolved',
        effect: 'unverified',
        resolution: null,
        unresolvedCode: 'CREATE_STATE_UNVERIFIED',
        externalWritesPerformed: 0,
      });
      expect(world.adapterCalls).toHaveLength(callsBefore);
      const store = openMigrationStoreReadOnly({
        databasePath: world.migrationDatabasePath,
        expectedScope: MIGRATION_SCOPE,
      });
      expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
        state: 'reconciliation_required',
      });
      store.close();
    });

  it('keeps a missing create open until an explicit second verification accepts absence', async () => {
    const world = await createWorld();
    const target = [...targetArguments(world.revision.revisionDigest),
      '--description-template', 'ucg-branded-v2'];
    const ledger = ['--migration-store', world.migrationDatabasePath];
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...target]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;
    world.loseItemPutResponse();
    await world.run(['dispatch-create', ...target, '--manifest-digest', manifestDigest, ...ledger]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      status: 'dispatched-unresolved', dispatchFailureOutcomeClass: 'outcome_unknown',
      jobId: expect.any(String), attemptId: expect.any(String),
    });
    const jobId = dispatched.jobId as string;
    const attemptId = dispatched.attemptId as string;
    const reconcile = ['reconcile', '--action', 'create', ...target, ...ledger,
      '--job-id', jobId, '--attempt-id', attemptId];
    const absent = {
      command: 'reconcile', action: 'create', jobId, attemptId,
      effect: 'created_state_absent', listingId: null, offerId: null, externalWritesPerformed: 0,
    };

    await world.run(reconcile);
    const first = lastJson(world.stdout);
    expect(first).toMatchObject({
      ...absent, status: 'unresolved', resolution: null, unresolvedCode: 'CREATED_STATE_NOT_YET_OBSERVED',
    });
    expect(world.exitCodes.at(-1)).toBe(1);
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toMatchObject({
      jobId, attemptId, evidenceDigest: manifestDigest,
    });

    await world.run([...reconcile, '--accept-absent']);
    const second = lastJson(world.stdout);
    expect(second).toMatchObject({
      ...absent, status: 'reconciled', resolution: 'confirmed_missing', unresolvedCode: null,
    });
    expect(second.reconciliationRunId).not.toBe(first.reconciliationRunId);
    expect(world.adapterCalls).toEqual(['putInventoryItem']);
    expect(world.stderr).toEqual([]);
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toBeNull();
    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath, expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(jobId)).toMatchObject({ state: 'confirmed_missing' });
    expect(store.getCounts()).toMatchObject({ attempt_resolutions: 1 });
    expect(store.verifyAuditChain()).toMatchObject({ valid: true });
    store.close();
  });

  it('resumes an interrupted create only on explicit verification one hour after dispatch', async () => {
    const { world, after, ledger, reconcile, snapshot } = await interruptedCreate();
    await world.run(reconcile, after(3_600_000));
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'unresolved', effect: 'created_state_absent', externalWritesPerformed: 0,
    });
    expect(snapshot().job?.state).toBe('dispatching');

    await world.run([...reconcile, '--accept-absent'], after(3_600_000));
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'reconciled', effect: 'created_state_absent', resolution: 'confirmed_missing',
      listingId: null, offerId: null, externalWritesPerformed: 0,
    });
    expect(snapshot()).toMatchObject({
      job: { state: 'confirmed_missing' }, attempt: { resolution: 'confirmed_missing' },
      counts: { attempt_resolutions: 1 }, audit: { valid: true },
    });
    expect(findUnresolvedListingCreateFromArgv(ledger, SKU, true)).toBeNull();
    expect(world.adapterCalls).toEqual(['putInventoryItem']);
  });

  it('rejects an early, invalid-clock or mismatched interrupted check without appending evidence', async () => {
    const { world, after, reconcile, snapshot } = await interruptedCreate();
    const before = snapshot();
    const accept = [...reconcile, '--accept-absent'];
    for (const [ms, code] of [
      [3_599_999, 'CREATE_DISPATCH_TOO_RECENT'],
      [-1, 'CREATE_DISPATCH_TIME_INVALID'],
      [Number.NaN, 'CREATE_DISPATCH_TIME_INVALID'],
    ] as const) {
      await world.run(accept, after(ms));
      expect(lastJson(world.stderr)).toMatchObject({ command: 'reconcile', status: 'denied', code });
    }
    const wrong = [...accept];
    wrong[wrong.indexOf('--attempt-id') + 1] = 'listing-create-attempt:other';
    await world.run(wrong, after(3_600_000));
    expect(lastJson(world.stderr)).toMatchObject({ code: 'CREATE_ATTEMPT_MISMATCH' });
    expect(snapshot()).toEqual(before);
    expect(world.adapterCalls).toEqual(['putInventoryItem']);
  });

  it('keeps an interrupted create unresolved when the fresh capture shows residue', async () => {
    const { world, after, reconcile, snapshot } = await interruptedCreate();
    world.setWorkspace(inventoryOnlyWorkspace());
    await world.run([...reconcile, '--accept-absent'], after(3_600_000));
    expect(lastJson(world.stdout)).toMatchObject({
      status: 'unresolved', resolution: null, unresolvedCode: 'CREATE_STATE_UNVERIFIED',
      externalWritesPerformed: 0,
    });
    expect(snapshot()).toMatchObject({
      job: { state: 'reconciliation_required' }, attempt: { resolution: null },
      counts: { attempt_resolutions: 0 }, audit: { valid: true },
    });
    expect(world.adapterCalls).toEqual(['putInventoryItem']);
  });

  it('reports a redacted create-offer failure and leaves the observed Inventory residue unresolved',
    async () => {
      const world = await createWorld();
      await world.run(establishArguments(world));
      await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
      const manifestDigest = lastJson(world.stdout).manifestDigest as string;

      world.failOffer();
      await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
        '--manifest-digest', manifestDigest,
        '--migration-store', world.migrationDatabasePath,
      ]);
      expect(lastJson(world.stdout)).toMatchObject({
        status: 'dispatched-unresolved',
        providerDispatchReported: false,
        dispatchFailureStage: 'create_offer',
        dispatchFailureCode: 'CREATE_DISPATCH_WRITE_FAILED',
        dispatchFailureOutcomeClass: 'outcome_unknown',
        offerId: null,
        listingId: null,
        resolution: null,
        externalCommerceWritesAttempted: 2,
      });
      const redactedOutput = JSON.stringify([...world.stdout, ...world.stderr]);
      expect(redactedOutput).not.toContain('VERY_SECRET');
      expect(redactedOutput).not.toContain('raw-body');
    });

  it('leaves a created-offer-but-publish-failed job unresolved with the offer named in the output', async () => {
    const world = await createWorld();
    await world.run(establishArguments(world));
    await world.run(['preflight-create', ...targetArguments(world.revision.revisionDigest)]);
    const manifestDigest = lastJson(world.stdout).manifestDigest as string;

    world.failPublish();
    await world.run(['dispatch-create', ...targetArguments(world.revision.revisionDigest),
      '--manifest-digest', manifestDigest,
      '--migration-store', world.migrationDatabasePath,
    ]);
    const dispatched = lastJson(world.stdout);
    expect(dispatched).toMatchObject({
      command: 'dispatch-create',
      status: 'dispatched-unresolved',
      providerDispatchReported: false,
      dispatchFailureStage: 'publish_offer',
      dispatchFailureCode: 'CREATE_DISPATCH_WRITE_FAILED',
      dispatchFailureOutcomeClass: 'outcome_unknown',
      offerId: OFFER_ID,
      listingId: null,
      effect: 'offer_unpublished',
      resolution: null,
      unresolvedCode: 'CREATE_OFFER_UNPUBLISHED',
      externalCommerceWritesAttempted: 3,
    });
    expect(world.exitCodes.at(-1)).toBe(1);

    const store = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(store.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'reconciliation_required',
    });
    expect(store.getCounts()).toMatchObject({
      target_effect_observations: 0,
      attempt_resolutions: 0,
      reconciliation_exceptions: 1,
    });
    store.close();

    // The reconcile command reports the unpublished offer with the fixed
    // code, and --accept-absent can never resolve a state where a durable
    // remote artifact exists.
    await world.run(['reconcile',
      '--action', 'create',
      '--catalog-id', CATALOG_ID,
      '--sku', SKU,
      '--revision-digest', world.revision.revisionDigest,
      '--migration-store', world.migrationDatabasePath,
      '--job-id', dispatched.jobId as string,
      '--attempt-id', dispatched.attemptId as string,
      '--accept-absent',
    ]);
    const reconciled = lastJson(world.stdout);
    expect(reconciled).toMatchObject({
      command: 'reconcile',
      status: 'unresolved',
      effect: 'offer_unpublished',
      resolution: null,
      unresolvedCode: 'CREATE_OFFER_UNPUBLISHED',
      offerId: OFFER_ID,
      externalWritesPerformed: 0,
    });
    expect(world.exitCodes.at(-1)).toBe(1);

    // Once the operator finishes the publish out of band, a fresh reconcile
    // observes the created state and resolves the job.
    world.setWorkspace(listedWorkspace());
    await world.run(['reconcile',
      '--action', 'create',
      '--catalog-id', CATALOG_ID,
      '--sku', SKU,
      '--revision-digest', world.revision.revisionDigest,
      '--migration-store', world.migrationDatabasePath,
      '--job-id', dispatched.jobId as string,
      '--attempt-id', dispatched.attemptId as string,
    ]);
    expect(lastJson(world.stdout)).toMatchObject({
      command: 'reconcile',
      status: 'reconciled',
      effect: 'created_state_observed',
      resolution: 'resolved_existing',
      listingId: LISTING_ID,
    });
    const reopened = openMigrationStoreReadOnly({
      databasePath: world.migrationDatabasePath,
      expectedScope: MIGRATION_SCOPE,
    });
    expect(reopened.getJobStatus(dispatched.jobId as string)).toMatchObject({
      state: 'resolved_existing',
    });
    expect(reopened.verifyAuditChain()).toMatchObject({ valid: true });
    reopened.close();
  });

  it('keeps the CLI free of server-mount and legacy writer imports', () => {
    const sourceRoot = path.dirname(new URL('..', import.meta.url).pathname);
    const files = [
      'listing-lifecycle-admin/program.ts',
      'listing-lifecycle-admin/manifest.ts',
      'listing-lifecycle-admin/create-dispatch-adapter.ts',
      'listing-lifecycle-admin/end-dispatch-adapter.ts',
      'listing-lifecycle-admin/index.ts',
    ].map((file) => [file, fs.readFileSync(path.join(sourceRoot, file), 'utf8')] as const);
    const serverIndex = fs.readFileSync(path.join(sourceRoot, 'server/index.ts'), 'utf8');
    // The server never mounts or imports the dispatch slice.
    expect(serverIndex).not.toMatch(/listing-lifecycle-admin/);
    // The slice never touches legacy sync writers or order paths.
    const combined = files.map(([, source]) => source).join('\n');
    expect(combined).not.toMatch(
      /from ['"][^'"]*(?:\/sync\/|order-sync|product-sync|inventory-sync|price-sync|token-manager)[^'"]*['"]/,
    );
    // Provider writes exist only in the two bounded adapter modules.
    for (const [file, source] of files) {
      if (file.endsWith('dispatch-adapter.ts')) continue;
      expect(source, `${file} must not perform network access`).not.toMatch(/fetch\s*\(/);
    }
  });
});
