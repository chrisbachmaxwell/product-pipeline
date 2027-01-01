import { reviewNewListing, type DraftResearch, type SchemaReader, type SpecificsSummary } from './photo-specifics-review.js';
import { randomUUID } from 'node:crypto';
import { isAllowlistedListingHtml, sanitizeListingHtml } from '../shared/listing-html.js';
import { deriveCameraAspects, deriveLensAspects } from './camera-aspect-derivation.js';
import {
  ListingControlStoreError,
  deriveListingBaseDigests,
  openListingControlStore,
  openListingControlStoreReadOnly,
  sha256Digest,
  type Digest,
  type ListingFieldInput,
  type ListingFieldName,
  type ListingIdentity,
  type ListingRevision,
} from '../listing-control-store/index.js';
import {
  LISTING_DRAFT_SCOPE,
  LISTING_DRAFT_SINGLE_WRITER_ACK,
} from '../listing-control-config.js';
import {
  ListingWorkspaceReaderError,
  readListingWorkspace,
  type ListingWorkspaceDto,
} from './listing-workspace-reader.js';

/**
 * Derived structurally from the workspace DTO rather than imported from the
 * reader module. This file is guarded against importing any provider-facing
 * module by name (see the boundary test below); the DTO is already an allowed
 * import and carries the same shape, so the default values stay typed without
 * coupling the draft service to a credential-touching module.
 */
type ShopifyProductContent = NonNullable<ListingWorkspaceDto['shopifyContent']>;

export { LISTING_DRAFT_SCOPE } from '../listing-control-config.js';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CATALOG_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/;
const PROHIBITED = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}\b/i,
  /\bshpat_[A-Za-z0-9_-]{16,}\b/i,
  /(?:v\^|v%5e)1\.1(?:#|%23)[^\s"']{8,}(?:t\^|t%5e)/i,
  /\b(?:access|refresh|identity)[_-]?token\s*[:=]/i,
  /\b(?:api[_-]?key|client[_-]?secret|authorization|set-cookie)\s*[:=]/i,
] as const;
const IMAGE_HOSTS = new Set([
  'cdn.shopify.com',
  'i.ebayimg.com',
  'thumbs.ebaystatic.com',
  'secureir.ebaystatic.com',
  'i.ebaystatic.com',
]);
const SHOPIFY_IMAGE_QUERY_KEYS = new Set(['v', 'width', 'height', 'crop', 'format']);

export type ListingDraftField = Readonly<{
  shopify: string | null;
  ebay: string | null;
  draft: string | null;
  editable: boolean;
}>;

export type ListingDraftDto = Readonly<{
  specificsReview?: SpecificsSummary;
  schemaVersion: 1;
  mode: 'local_draft_only';
  catalogId: string;
  identity: ListingIdentity;
  base: Readonly<{
    catalogObservedAtUtc: string;
    detailObservedAtUtc: string | null;
    sourceDigest: Digest;
    ebayDigest: Digest;
  }>;
  revision: null | Readonly<{
    revisionId: string;
    revisionNumber: number;
    revisionDigest: Digest;
    state: 'draft';
    createdAtUtc: string;
  }>;
  sections: Readonly<{
    listing: Readonly<{
      title: ListingDraftField;
      category: ListingDraftField;
      condition: ListingDraftField;
      conditionDescription: ListingDraftField;
      price: ListingDraftField;
      quantity: ListingDraftField;
    }>;
    content: Readonly<{
      description: ListingDraftField;
      images: ListingDraftField;
      itemSpecifics: ListingDraftField;
      identifiers: ListingDraftField;
    }>;
    delivery: Readonly<{
      fulfillmentPolicyId: ListingDraftField;
      paymentPolicyId: ListingDraftField;
      returnPolicyId: ListingDraftField;
      merchantLocation: ListingDraftField;
    }>;
  }>;
  capabilities: Readonly<{
    saveDraft: boolean;
    previewChanges: boolean;
    apply: false;
    publish: false;
  }>;
  externalWritesPerformed: 0;
}>;

export type SaveListingDraftRequest = Readonly<{
  schemaVersion: 1;
  action: 'save_local_draft';
  catalogId: string;
  expectedRevisionDigest: Digest | null;
  base: Readonly<{ sourceDigest: Digest; ebayDigest: Digest }>;
  draft: Readonly<{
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
  }>;
}>;

export type ListingDraftFailureCode =
  | 'LISTING_DRAFT_INVALID'
  | 'LISTING_DRAFT_FORBIDDEN'
  | 'LISTING_DRAFT_NOT_FOUND'
  | 'LISTING_DRAFT_STALE'
  | 'LISTING_DRAFT_UNAVAILABLE';

/**
 * Why a draft was unavailable, for server-side callers and logs only (the
 * HTTP route still answers with the code alone). One code covered every
 * cause, so a Publish-All run that skipped seven items with
 * LISTING_DRAFT_UNAVAILABLE (incident #213) could not say whether the
 * catalog read, the item's eligibility, or the local store refused it.
 */
export type ListingDraftUnavailableDetail =
  | 'draft_ineligible'
  | 'store_path_missing'
  | 'writer_not_ready'
  | `workspace_${string}`
  | `store_${string}`
  | 'unexpected';

export class ListingDraftServiceError extends Error {
  constructor(
    readonly code: ListingDraftFailureCode,
    readonly detail: ListingDraftUnavailableDetail | null = null,
  ) {
    super('Listing draft operation failed');
    this.name = 'ListingDraftServiceError';
  }
}

const invalid = (): never => { throw new ListingDraftServiceError('LISTING_DRAFT_INVALID'); };
const unavailable = (detail: ListingDraftUnavailableDetail = 'draft_ineligible'): never => {
  throw new ListingDraftServiceError('LISTING_DRAFT_UNAVAILABLE', detail);
};

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  return JSON.stringify(actual) === JSON.stringify([...keys].sort());
}

function boundedNullable(value: unknown, maximum: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > maximum
    || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value)
    || PROHIBITED.some((pattern) => pattern.test(value))) return invalid();
  return value;
}

function exactOverrideText(value: unknown, maximum: number): string | null {
  const checked = boundedNullable(value, maximum);
  if (checked !== null && (checked.length === 0 || checked.trim() !== checked)) return invalid();
  return checked;
}

function exactOptionalConditionDescription(value: unknown): string | null {
  // Empty is a narrow wire sentinel for explicit omission. `null` retains its
  // established meaning: inherit the current observed/source value.
  if (value === '') return '';
  return exactOverrideText(value, 1_000);
}

function exactNumericId(value: unknown): string | null {
  const checked = exactOverrideText(value, 32);
  if (checked !== null && !/^[1-9][0-9]{0,31}$/.test(checked)) return invalid();
  return checked;
}

function exactSafeIdentifier(value: unknown): string | null {
  const checked = exactOverrideText(value, 128);
  if (checked !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(checked)) return invalid();
  return checked;
}

function canonicalImages(value: unknown): string | null {
  const checked = boundedNullable(value, 48_000);
  if (checked === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(checked); } catch { return invalid(); }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 24) return invalid();
  const urls = parsed.map((entry) => {
    if (typeof entry !== 'string' || entry.length > 2_048) return invalid();
    let url: URL;
    try { url = new URL(entry); } catch { return invalid(); }
    const host = url.hostname.toLowerCase();
    const keys = [...url.searchParams.keys()];
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== ''
      || url.hash !== '' || !IMAGE_HOSTS.has(host)
      || (host === 'cdn.shopify.com'
        ? keys.some((key) => !SHOPIFY_IMAGE_QUERY_KEYS.has(key)
          || url.searchParams.getAll(key).length !== 1
          || !/^[A-Za-z0-9._-]{1,64}$/.test(url.searchParams.get(key) ?? ''))
        : keys.length !== 0)) {
      return invalid();
    }
    return url.toString();
  });
  if (new Set(urls).size !== urls.length) return invalid();
  return JSON.stringify(urls);
}

function canonicalItemSpecifics(value: unknown): string | null {
  const checked = boundedNullable(value, 20_000);
  if (checked === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(checked); } catch { return invalid(); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid();
  const record = parsed as Record<string, unknown>;
  const names = Object.keys(record);
  if (names.length === 0 || names.length > 50) return invalid();
  const canonicalNames = new Set<string>();
  const canonical: Record<string, string[]> = {};
  for (const name of names.sort()) {
    const values = record[name];
    const foldedName = name.toLocaleLowerCase('en-US');
    if (name.length === 0 || name.length > 65 || name.trim() !== name
      || canonicalNames.has(foldedName) || !Array.isArray(values)
      || values.length === 0 || values.length > 30) return invalid();
    canonicalNames.add(foldedName);
    const seenValues = new Set<string>();
    canonical[name] = values.map((entry) => {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > 65
        || entry.trim() !== entry || seenValues.has(entry)) return invalid();
      seenValues.add(entry);
      return entry;
    });
  }
  return JSON.stringify(canonical);
}

/** Strict browser contract. Unknown/provider/identity/provenance keys fail closed. */
export function parseSaveListingDraftRequest(value: unknown): SaveListingDraftRequest {
  let serialized = '';
  try { serialized = JSON.stringify(value); } catch { return invalid(); }
  if (serialized.length > 65_536 || PROHIBITED.some((pattern) => pattern.test(serialized))) {
    return invalid();
  }
  if (!exactKeys(value, [
    'schemaVersion', 'action', 'catalogId', 'expectedRevisionDigest', 'base', 'draft',
  ]) || value.schemaVersion !== 1 || value.action !== 'save_local_draft'
    || typeof value.catalogId !== 'string' || !CATALOG_ID.test(value.catalogId)
    || (value.expectedRevisionDigest !== null
      && (typeof value.expectedRevisionDigest !== 'string' || !DIGEST.test(value.expectedRevisionDigest)))
    || !exactKeys(value.base, ['sourceDigest', 'ebayDigest'])
    || typeof value.base.sourceDigest !== 'string' || !DIGEST.test(value.base.sourceDigest)
    || typeof value.base.ebayDigest !== 'string' || !DIGEST.test(value.base.ebayDigest)
    || !exactKeys(value.draft, [
      'title', 'category', 'condition', 'conditionDescription', 'description', 'images',
      'itemSpecifics', 'fulfillmentPolicyId', 'paymentPolicyId', 'returnPolicyId',
      'merchantLocation',
    ])) return invalid();
  const draft = value.draft;
  return Object.freeze({
    schemaVersion: 1 as const,
    action: 'save_local_draft' as const,
    catalogId: value.catalogId,
    expectedRevisionDigest: value.expectedRevisionDigest as Digest | null,
    base: Object.freeze({
      sourceDigest: value.base.sourceDigest as Digest,
      ebayDigest: value.base.ebayDigest as Digest,
    }),
    draft: Object.freeze({
      title: exactOverrideText(draft.title, 80),
      category: exactNumericId(draft.category),
      condition: exactNumericId(draft.condition),
      conditionDescription: exactOptionalConditionDescription(draft.conditionDescription),
      description: (() => {
        const description = exactOverrideText(draft.description, 20_000);
        if (description !== null && !isAllowlistedListingHtml(description)) return invalid();
        return description;
      })(),
      images: canonicalImages(draft.images),
      itemSpecifics: canonicalItemSpecifics(draft.itemSpecifics),
      fulfillmentPolicyId: exactNumericId(draft.fulfillmentPolicyId),
      paymentPolicyId: exactNumericId(draft.paymentPolicyId),
      returnPolicyId: exactNumericId(draft.returnPolicyId),
      merchantLocation: exactSafeIdentifier(draft.merchantLocation),
    }),
  });
}

function json(value: unknown): string { return JSON.stringify(value); }
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || typeof value === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value !== 'object') return invalid();
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
  ).join(',')}}`;
}
/**
 * eBay item specifics sourced from Shopify: Brand from the vendor, MPN from
 * the SKU. Returns null when neither is trustworthy so the field stays
 * visibly empty for the operator rather than shipping a wrong aspect.
 * Deliberately omits Model — see the note at the source values.
 */
function shopifyAspects(
  content: ShopifyProductContent | null | undefined,
  title?: string | null,
): string | null {
  // Title-derived lens aspects (Focal Length, Type, Focus Type, Maximum
  // Aperture, Mount) fill eBay's REQUIRED item specifics for lens
  // categories; Brand/MPN from Shopify always win on key collision. All of
  // this is the SOURCE layer — the operator's editor override replaces the
  // whole set.
  const aspects: Record<string, string[]> = {
    ...deriveCameraAspects(title),
    ...deriveLensAspects(title),
  };
  if (!content && Object.keys(aspects).length === 0) return null;
  if (content?.brand != null) aspects.Brand = [content.brand];
  if (content?.mpn != null) aspects.MPN = [content.mpn];
  return Object.keys(aspects).length === 0 ? null : canonicalJson(aspects);
}

/**
 * Product identifiers sourced from Shopify. `upc` is a list because eBay
 * accepts several; the barcode yields at most one, already normalized to a
 * 12/13-digit GTIN so the same product is not seen as two.
 */
function shopifyIdentifiers(content: ShopifyProductContent | null | undefined): string | null {
  if (!content) return null;
  if (content.brand === null && content.mpn === null && content.upc === null) return null;
  return canonicalJson({
    brand: content.brand,
    mpn: content.mpn,
    upc: content.upc === null ? [] : [content.upc],
    ean: [],
    isbn: [],
    epid: null,
  });
}

function htmlToPlainText(value: string | null): string | null {
  if (value === null) return null;
  const withoutActiveContent = value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
    .replace(/<!--([\s\S]*?)-->/gu, ' ')
    .replace(/<[^>]*>/gu, ' ');
  const decoded = withoutActiveContent
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d{1,7});/g, (_match, digits: string) => {
      const point = Number(digits);
      return Number.isSafeInteger(point) && point >= 32 && point <= 0x10ffff
        ? String.fromCodePoint(point) : ' ';
    })
    .replace(/\s+/gu, ' ').trim();
  return decoded.length === 0 ? null : decoded;
}
/**
 * Shopify's rich description, converted to the shared attribute-free
 * allowlist so buyers keep the merchant's headings, bold text, and bullet
 * lists (Marketplace Connect preserved these; flattening them was a real
 * regression buyers could see). Falls back to the plain-text flattening when
 * sanitization cannot produce allowlisted markup.
 */
function richDescription(value: string | null): string | null {
  if (value === null) return null;
  const sanitized = sanitizeListingHtml(value).trim();
  if (sanitized.length > 0) return sanitized;
  // Flattening decodes entities, so re-escape: the field's consumers treat
  // it as HTML and the allowlist rejects stray tag-like text otherwise.
  const flat = htmlToPlainText(value);
  if (flat === null) return null;
  return flat.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function money(value: { value?: string; amount?: string; currency: string } | null): string | null {
  if (!value) return null;
  return json({ amount: value.value ?? value.amount, currency: value.currency });
}
function quantity(value: number | null): string | null {
  return Number.isSafeInteger(value) && value! >= 0 ? String(value) : null;
}
/**
 * The Shopify SOURCE quantity: what can still be sold. Shopify's available
 * goes negative when an item is oversold (a second sale, a POS or draft-order
 * sale past zero); eBay has no negative quantity, and the sellable amount is
 * zero. Serializing -1 as null made the alignment plan deny
 * PLAN_SOURCE_VALUE_INVALID, so the --end-at-zero sweep skipped exactly the
 * sold listing the watchdog was paging about (incident #176, L98). Unknown
 * (null) stock stays null and still fails closed.
 */
function sourceQuantity(value: number | null): string | null {
  return Number.isSafeInteger(value) ? quantity(Math.max(0, value!)) : null;
}

type Values = Record<ListingFieldName, string | null>;
type Basis = Readonly<{
  workspace: ListingWorkspaceDto;
  identity: ListingIdentity;
  source: Values;
  observed: Values;
  sourceDigest: Digest;
  ebayDigest: Digest;
  ebayObservedAtUtc: string;
}>;

function eligibleBasis(workspace: ListingWorkspaceDto): Basis {
  const row = workspace.catalog;
  const shopify = row.shopify;
  if (!shopify) return unavailable();
  const active = row.lifecycleStatus === 'active' && workspace.mapping.state === 'mapped';
  // Incident #259 (L133): the catalog keeps a sold-out row with exactly one
  // live listing 'active' even when leftover Inventory data sits beside it,
  // so the --end-at-zero sweep can end that listing. Only the artifact COUNT
  // checks relax for it; every exact binding (seller, listing, SKU, offer,
  // inventory item, lifecycle) below is still required, and a row with stock
  // (or uncounted stock) keeps the strict shape.
  const soldOutLiveListing = active && shopify.available !== null && shopify.available <= 0
    && row.ebay.activeMatchCount === 1;
  const notListed = row.lifecycleStatus === 'not_listed'
    && workspace.mapping.state === 'shopify_only';
  if (workspace.schemaVersion !== 1 || workspace.evidence.freshness !== 'live'
    || workspace.evidence.externalWritesPerformed !== 0
    || !/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/.test(shopify.productId)
    || !/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]*$/.test(shopify.variantId)
    || !/^[\x20-\x7e]{1,128}$/.test(shopify.sku) || shopify.sku.trim() !== shopify.sku
    || shopify.sku !== row.ebay.sku || shopify.sku.length > 128
    || row.audit.verified !== true || row.audit.evidenceState !== 'live_verified'
    || row.audit.currentRemoteStateVerified !== true || row.audit.unresolvedCount !== 0
    || row.audit.attentionReasons.length !== 0 || (!active && !notListed)
    || (active && !workspace.ebayDetail) || (notListed && workspace.ebayDetail !== null)
    || (notListed && (row.ebay.listingId !== null || row.ebay.offerId !== null
      || row.ebay.activeMatchCount !== 0 || row.ebay.inventoryItemCount !== 0
      || row.ebay.offerCount !== 0 || row.ebay.unpublishedArtifactCount !== 0))) unavailable();

  const detail = workspace.ebayDetail;
  if (detail && (detail.identity.sellerId !== LISTING_DRAFT_SCOPE.ebaySellerId
    || detail.identity.marketplaceId !== LISTING_DRAFT_SCOPE.ebayMarketplaceId
    || detail.identity.shopifyProductId !== shopify.productId
    || detail.identity.shopifyVariantId !== shopify.variantId
    || detail.identity.sku !== shopify.sku
    || detail.identity.listingId !== row.ebay.listingId
    || detail.identity.offerId !== row.ebay.offerId
    || !detail.management.exactBindings.seller || !detail.management.exactBindings.listing
    || !detail.management.exactBindings.sku || !detail.management.lifecycleAligned)) unavailable();

  const managementModel: ListingIdentity['managementModel'] = workspace.mapping.managementModel === 'inventory_offer'
    ? 'inventory_api'
    : workspace.mapping.managementModel === 'legacy_trading' ? 'trading_api' : 'unmanaged';
  if (active && (row.ebay.activeMatchCount !== 1
    || (row.ebay.unpublishedArtifactCount !== 0 && !soldOutLiveListing))) {
    unavailable();
  }
  if (managementModel === 'inventory_api' && (!detail
    || workspace.mapping.inventorySku !== shopify.sku
    || (!soldOutLiveListing && (row.ebay.inventoryItemCount !== 1 || row.ebay.offerCount !== 1))
    || detail.management.model !== 'inventory_offer'
    || detail.management.controlApi !== 'inventory'
    || !detail.management.exactBindings.inventoryItem || !detail.management.exactBindings.offer
    || !detail.management.exactBindings.offerToListing
    || detail.management.inventoryItem?.sku !== shopify.sku
    || detail.management.offer?.sku !== shopify.sku
    || detail.management.offer.offerId !== row.ebay.offerId
    || detail.management.offer.marketplaceId !== LISTING_DRAFT_SCOPE.ebayMarketplaceId)) unavailable();
  if (managementModel === 'trading_api' && (!detail
    || (!soldOutLiveListing && (row.ebay.inventoryItemCount !== 0 || row.ebay.offerCount !== 0))
    || row.ebay.offerId !== null || detail.management.model !== 'legacy_trading'
    || detail.management.controlApi !== 'trading'
    || detail.management.inventoryItem !== null || detail.management.offer !== null
    || detail.management.exactBindings.inventoryItem || detail.management.exactBindings.offer
    || detail.management.exactBindings.offerToListing)) unavailable();
  const identity: ListingIdentity = Object.freeze({
    shopifyProductGid: shopify.productId,
    shopifyVariantGid: shopify.variantId,
    rawSku: shopify.sku,
    ebaySellerId: LISTING_DRAFT_SCOPE.ebaySellerId,
    ebayMarketplaceId: LISTING_DRAFT_SCOPE.ebayMarketplaceId,
    managementModel,
    ebayInventorySku: managementModel === 'inventory_api' ? shopify.sku : null,
    ebayOfferId: row.ebay.offerId,
    ebayListingId: row.ebay.listingId,
  });

  const actual = detail?.actual;
  const defaults = workspace.listingDefaults ?? null;
  const source: Values = {
    title: shopify.title,
    // Automatic defaults (best-effort): category from eBay's suggestion for
    // the title, condition from the store's condition-… tag, description
    // text from the store's published grading chart. SOURCE layer only — an
    // operator override on any listing still wins.
    category: defaults?.categoryId ?? null,
    condition: defaults?.conditionId ?? null,
    condition_description: defaults?.conditionDescription ?? null,
    price: money(shopify.price),
    quantity: sourceQuantity(shopify.available),
    // Description and images now come from Shopify, which is where the
    // merchandising actually lives. Before this they were hardcoded null, so
    // a NEW listing had no basis for either field (there is no eBay side to
    // observe yet) and both had to be typed by hand for every item —
    // and an empty `images` made preflight deny
    // CREATE_REQUIRED_FIELD_MISSING outright.
    //
    // These remain the SOURCE layer, so they are defaults: an operator
    // override still wins for any individual listing.
    description: richDescription(workspace.shopifyContent?.descriptionHtml ?? null),
    images: workspace.shopifyContent && workspace.shopifyContent.imageUrls.length > 0
      ? json([...workspace.shopifyContent.imageUrls])
      : null,
    // New listing specifics are prepared for the actual chosen category,
    // then recorded in the approved revision. Existing listing defaults and
    // historical source comparisons remain independent of model changes.
    item_specifics: notListed && workspace.shopifyContent !== undefined
      ? null : shopifyAspects(workspace.shopifyContent, shopify.title),
    identifiers: shopifyIdentifiers(workspace.shopifyContent),
    fulfillment_policy: defaults?.fulfillmentPolicyId ?? null,
    payment_policy: defaults?.paymentPolicyId ?? null,
    return_policy: defaults?.returnPolicyId ?? null,
    merchant_location: defaults?.merchantLocationKey ?? null,
  };
  const observed: Values = {
    title: actual?.content.title ?? null,
    category: actual?.category.primary.id ?? null,
    condition: actual?.condition.id ?? null,
    condition_description: actual?.condition.description ?? null,
    price: money(actual?.commerce.price ?? null),
    quantity: quantity(actual?.commerce.availableQuantity ?? null),
    description: htmlToPlainText(actual?.content.descriptionHtml ?? null),
    images: actual ? json(actual.content.imageUrls) : null,
    item_specifics: actual ? canonicalJson(actual.aspects) : null,
    identifiers: actual ? canonicalJson(actual.identifiers) : null,
    fulfillment_policy: actual?.policies.fulfillmentPolicyId ?? null,
    payment_policy: actual?.policies.paymentPolicyId ?? null,
    return_policy: actual?.policies.returnPolicyId ?? null,
    merchant_location: detail?.management.offer?.merchantLocationKey ?? null,
  };
  const sourceDigest = sha256Digest({
    schemaVersion: 1, shopifyProductGid: identity.shopifyProductGid,
    shopifyVariantGid: identity.shopifyVariantGid, rawSku: identity.rawSku, fields: source,
  });
  const ebayDigest = sha256Digest({
    schemaVersion: 1, ebaySellerId: identity.ebaySellerId,
    ebayMarketplaceId: identity.ebayMarketplaceId, managementModel,
    ebayInventorySku: identity.ebayInventorySku, ebayOfferId: identity.ebayOfferId,
    ebayListingId: identity.ebayListingId, fields: observed,
  });
  return Object.freeze({
    workspace, identity, source: Object.freeze(source), observed: Object.freeze(observed),
    sourceDigest, ebayDigest,
    ebayObservedAtUtc: workspace.evidence.detailObservedAtUtc
      ?? workspace.evidence.catalogObservedAtUtc,
  });
}

const FIELD_DIGEST = {
  source(value: string | null) {
    return sha256Digest({ state: value === null ? 'missing' : 'value', value });
  },
  observed(value: string | null) {
    return sha256Digest({ state: value === null ? 'unavailable' : 'value', value });
  },
  empty() { return sha256Digest({ state: 'not_set', value: null }); },
  proposed(value: string | null) {
    return sha256Digest({ state: value === null ? 'omitted' : 'value', value });
  },
} as const;

const EDITABLE: Readonly<Record<ListingFieldName, boolean>> = Object.freeze({
  title: true, category: true, condition: true, condition_description: true,
  price: false, quantity: false, description: true, images: true,
  item_specifics: true, identifiers: false, fulfillment_policy: true,
  payment_policy: true, return_policy: true, merchant_location: true,
});

type DraftValues = Partial<Record<ListingFieldName, string | null>>;

function fieldsForRevision(basis: Basis, draft: DraftValues): ListingFieldInput[] {
  return (Object.keys(EDITABLE) as ListingFieldName[]).map((field) => {
    const sourceValue = basis.source[field];
    const observedValue = basis.observed[field];
    const submitted = EDITABLE[field] ? (draft[field] ?? null) : null;
    const hasRemoteListing = basis.identity.ebayListingId !== null;
    const inherited = hasRemoteListing ? (observedValue ?? sourceValue) : sourceValue;
    const explicitOmit = field === 'condition_description' && submitted === '';
    const proposedValue = explicitOmit ? null : submitted === null ? inherited : submitted;
    const proposedSource: ListingFieldInput['proposedSource'] = proposedValue === null
      ? 'omit'
      : submitted !== null
        ? hasRemoteListing
          ? submitted === observedValue ? 'observed' : 'override'
          : submitted === sourceValue ? 'source' : 'override'
        : hasRemoteListing && proposedValue === observedValue ? 'observed'
          : proposedValue === sourceValue ? 'source'
            : proposedValue === observedValue ? 'observed' : 'override';
    const overrideValue = proposedSource === 'override' ? proposedValue : null;
    return Object.freeze({
      field, sourceValue, sourceDigest: FIELD_DIGEST.source(sourceValue),
      defaultValue: null, defaultDigest: FIELD_DIGEST.empty(),
      overrideValue, overrideDigest: overrideValue === null
        ? FIELD_DIGEST.empty() : sha256Digest({ state: 'value', value: overrideValue }),
      proposedValue, proposedDigest: FIELD_DIGEST.proposed(proposedValue), proposedSource,
      observedValue, observedDigest: FIELD_DIGEST.observed(observedValue),
    });
  });
}

function currentDraft(revision: ListingRevision | null, field: ListingFieldName): string | null {
  const stored = revision?.fields.find((candidate) => candidate.field === field);
  if (field === 'condition_description' && stored?.proposedSource === 'omit') return '';
  return stored?.proposedSource === 'override' ? stored.overrideValue : null;
}

function draftComparisonMap(fields: readonly ListingFieldInput[]): string {
  return JSON.stringify(Object.fromEntries(fields.filter((field) => EDITABLE[field.field]).map(
    (field) => [field.field, field.proposedSource === 'override'
      ? { mode: 'override', value: field.overrideValue }
      : field.proposedSource === 'omit'
        ? { mode: 'omit' }
        : { mode: 'inherit' }],
  )));
}

function leaf(basis: Basis, revision: ListingRevision | null, field: ListingFieldName): ListingDraftField {
  return Object.freeze({
    shopify: basis.source[field], ebay: basis.observed[field],
    draft: currentDraft(revision, field), editable: EDITABLE[field],
  });
}

function dto(
  basis: Basis,
  revision: ListingRevision | null,
  saveDraft: boolean,
  prepared?: Awaited<ReturnType<typeof reviewNewListing>>,
): ListingDraftDto {
  return Object.freeze({
    schemaVersion: 1 as const, mode: 'local_draft_only' as const,
    catalogId: basis.workspace.catalog.id, identity: basis.identity,
    ...(prepared ? { specificsReview: prepared.summary } : {}),
    base: Object.freeze({
      catalogObservedAtUtc: basis.workspace.evidence.catalogObservedAtUtc,
      detailObservedAtUtc: basis.workspace.evidence.detailObservedAtUtc,
      sourceDigest: basis.sourceDigest, ebayDigest: basis.ebayDigest,
    }),
    revision: revision ? Object.freeze({
      revisionId: revision.revisionId, revisionNumber: revision.revisionNumber,
      revisionDigest: revision.revisionDigest, state: 'draft' as const,
      createdAtUtc: revision.createdAtUtc,
    }) : null,
    sections: Object.freeze({
      listing: Object.freeze({
        title: leaf(basis, revision, 'title'), category: leaf(basis, revision, 'category'),
        condition: leaf(basis, revision, 'condition'),
        conditionDescription: leaf(basis, revision, 'condition_description'),
        price: leaf(basis, revision, 'price'), quantity: leaf(basis, revision, 'quantity'),
      }),
      content: Object.freeze({
        description: leaf(basis, revision, 'description'), images: leaf(basis, revision, 'images'),
        itemSpecifics: prepared ? {
          ...leaf(basis, revision, 'item_specifics'), shopify: prepared.value,
        } : leaf(basis, revision, 'item_specifics'),
        identifiers: leaf(basis, revision, 'identifiers'),
      }),
      delivery: Object.freeze({
        fulfillmentPolicyId: leaf(basis, revision, 'fulfillment_policy'),
        paymentPolicyId: leaf(basis, revision, 'payment_policy'),
        returnPolicyId: leaf(basis, revision, 'return_policy'),
        merchantLocation: leaf(basis, revision, 'merchant_location'),
      }),
    }),
    capabilities: Object.freeze({ saveDraft, previewChanges: true,
      apply: false as const, publish: false as const }),
    externalWritesPerformed: 0 as const,
  });
}

export type ListingDraftBasis = Basis;

/**
 * Derive the strict draft-eligible basis (identity, normalized source and
 * observed field values, and semantic digests) from one live workspace read.
 * The isolated listing-revise operator CLI uses this to bind a dispatch to
 * exactly the same normalization the draft workspace saved against; it
 * performs no store or provider access itself.
 */
export function deriveListingDraftBasis(workspaceDto: ListingWorkspaceDto): ListingDraftBasis {
  return eligibleBasis(workspaceDto);
}

export async function reviewCreateSpecifics(basis: ListingDraftBasis, revision: ListingRevision,
  readSchema?: SchemaReader) {
  return (await reviewRevision(basis, revision, readSchema))?.summary;
}

function reviewRevision(basis: ListingDraftBasis, revision: ListingRevision | null, readSchema?: SchemaReader, research?: DraftResearch) {
  return reviewNewListing(basis, {
    title: currentDraft(revision, 'title'), category: currentDraft(revision, 'category'),
    item_specifics: currentDraft(revision, 'item_specifics'), savedSku: revision?.identity.rawSku ?? null,
  }, revision?.fields.find(f => f.field === 'item_specifics')?.proposedValue ?? null, readSchema, research);
}

// Incident #328: a save that carries the previous revision's MPN unchanged
// is checked against the SKU that revision was saved under. A newly typed
// MPN is the operator's and is never treated as stale.
function carriedForwardSku(itemSpecifics: string | null, previous: ListingRevision | null): string | null {
  const saved = currentDraft(previous, 'item_specifics');
  if (!previous || !itemSpecifics || !saved) return null;
  const mpn = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const name = Object.keys(parsed).find(key => key.trim().toLowerCase() === 'mpn');
      return name ? JSON.stringify(parsed[name]) : null;
    } catch { return null; }
  };
  const carried = mpn(itemSpecifics);
  return carried !== null && carried === mpn(saved) ? previous.identity.rawSku : null;
}

export type ListingDraftServiceDependencies = Readonly<{
  readSchema?: SchemaReader;
  research?: DraftResearch;
  readWorkspace?: (catalogId: string) => Promise<ListingWorkspaceDto>;
  databasePath?: () => string | undefined;
  openReadOnly?: typeof openListingControlStoreReadOnly;
  openWritable?: typeof openListingControlStore;
  now?: () => Date;
  uuid?: () => string;
  writerInstanceReady?: () => boolean;
}>;

function translate(error: unknown): never {
  if (error instanceof ListingDraftServiceError) throw error;
  if (error instanceof ListingWorkspaceReaderError && error.kind === 'not_found') {
    throw new ListingDraftServiceError('LISTING_DRAFT_NOT_FOUND');
  }
  if (error instanceof ListingControlStoreError
    && ['CONFLICT', 'STALE_BASE'].includes(error.code)) {
    throw new ListingDraftServiceError('LISTING_DRAFT_STALE');
  }
  if (error instanceof ListingWorkspaceReaderError) return unavailable(`workspace_${error.detail}`);
  if (error instanceof ListingControlStoreError) return unavailable(`store_${error.code.toLowerCase()}`);
  return unavailable('unexpected');
}

export function createListingDraftService(dependencies: ListingDraftServiceDependencies = {}) {
  const readWorkspace = dependencies.readWorkspace ?? readListingWorkspace;
  // A custom workspace/schema (including offline fixtures) opts into its own
  // research reader explicitly. Preflight and dispatch never receive one.
  const research = dependencies.research ?? (dependencies.readWorkspace || dependencies.readSchema
    ? undefined : 'catalog');
  const databasePath = dependencies.databasePath ?? (() => process.env.LISTING_CONTROL_DATABASE_PATH);
  const openReadOnly = dependencies.openReadOnly ?? openListingControlStoreReadOnly;
  const openWritable = dependencies.openWritable ?? openListingControlStore;
  const now = dependencies.now ?? (() => new Date());
  const uuid = dependencies.uuid ?? randomUUID;
  const writerInstanceReady = dependencies.writerInstanceReady ?? (() => {
    return process.env.LISTING_CONTROL_SINGLE_WRITER_ACK === LISTING_DRAFT_SINGLE_WRITER_ACK;
  });

  function path(): string {
    const value = databasePath();
    if (typeof value !== 'string' || value.length === 0) return unavailable('store_path_missing');
    return value;
  }
  function latestRevision(basis: Basis): ListingRevision | null {
    const store = openReadOnly({ databasePath: path(), expectedScope: LISTING_DRAFT_SCOPE });
    try { return store.getLatestRevision(basis.identity.shopifyVariantGid); }
    finally { store.close(); }
  }
  function preflight(): void {
    const store = openReadOnly({ databasePath: path(), expectedScope: LISTING_DRAFT_SCOPE });
    store.close();
  }

  return Object.freeze({
    async get(catalogId: string, saveAuthorized = false): Promise<ListingDraftDto> {
      if (!CATALOG_ID.test(catalogId)) invalid();
      try {
        preflight();
        const basis = eligibleBasis(await readWorkspace(catalogId));
        const store = openReadOnly({ databasePath: path(), expectedScope: LISTING_DRAFT_SCOPE });
        let revision: ListingRevision | null;
        try { revision = store.getLatestRevision(basis.identity.shopifyVariantGid); }
        finally { store.close(); }
        const prepared = await reviewRevision(basis, revision, dependencies.readSchema, research);
        return dto(basis, revision, saveAuthorized && writerInstanceReady(), prepared);
      } catch (error) { return translate(error); }
    },

    async save(request: SaveListingDraftRequest, actor: string): Promise<ListingDraftDto> {
      try {
        if (!writerInstanceReady()) unavailable('writer_not_ready');
        preflight();
        const basis = eligibleBasis(await readWorkspace(request.catalogId));
        if (request.base.sourceDigest !== basis.sourceDigest
          || request.base.ebayDigest !== basis.ebayDigest) {
          throw new ListingDraftServiceError('LISTING_DRAFT_STALE');
        }
        const prepared = await reviewNewListing(basis, {
          title: request.draft.title, category: request.draft.category,
          item_specifics: request.draft.itemSpecifics,
          savedSku: carriedForwardSku(request.draft.itemSpecifics, latestRevision(basis)),
        }, request.draft.itemSpecifics, dependencies.readSchema, research);
        const store = openWritable({ databasePath: path(), expectedScope: LISTING_DRAFT_SCOPE });
        try {
          const previous = store.getLatestRevision(basis.identity.shopifyVariantGid);
          if (request.expectedRevisionDigest !== (previous?.revisionDigest ?? null)) {
            throw new ListingDraftServiceError('LISTING_DRAFT_STALE');
          }
          const draft: DraftValues = {
            title: request.draft.title, category: request.draft.category,
            condition: request.draft.condition,
            condition_description: request.draft.conditionDescription,
            description: request.draft.description, images: request.draft.images,
            item_specifics: prepared ? canonicalItemSpecifics(prepared.value) : request.draft.itemSpecifics,
            fulfillment_policy: request.draft.fulfillmentPolicyId,
            payment_policy: request.draft.paymentPolicyId,
            return_policy: request.draft.returnPolicyId,
            merchant_location: request.draft.merchantLocation,
          };
          const fields = fieldsForRevision(basis, draft);
          const noOverrides = draftComparisonMap(fields)
            === draftComparisonMap(fieldsForRevision(basis, {}));
          // Duplicate-revision guard. Identical OVERRIDES alone are NOT a
          // duplicate: a rebase save deliberately keeps the operator's
          // overrides and re-inherits a MOVED source layer (brand fixes,
          // new defaults). Comparing only the override map rejected exactly
          // the save that repairs CREATE_BASE_STALE, looping the operator
          // (live, 2026-09-11). A save is a true no-op only when overrides
          // AND both base digests match the latest revision.
          const sameBases = previous !== null
            && previous.baseSourceDigest === basis.sourceDigest
            && previous.baseEbayObservationDigest === basis.ebayDigest;
          if ((previous === null && noOverrides)
            || (previous !== null && sameBases
              && draftComparisonMap(fields) === draftComparisonMap(previous.fields))) {
            throw new ListingDraftServiceError('LISTING_DRAFT_INVALID');
          }
          const bases = deriveListingBaseDigests({
            scope: LISTING_DRAFT_SCOPE, identity: basis.identity,
            baseSourceObservedAtUtc: basis.workspace.evidence.catalogObservedAtUtc,
            baseEbayObservedAtUtc: basis.ebayObservedAtUtc, fields,
          });
          const createdAtUtc = now().toISOString();
          const nonce = uuid();
          const created = store.createRevision({
            revisionId: `listing-draft:${nonce}`, identity: basis.identity,
            baseSourceDigest: bases.source,
            baseSourceObservedAtUtc: basis.workspace.evidence.catalogObservedAtUtc,
            baseEbayObservationDigest: bases.ebay,
            baseEbayObservedAtUtc: basis.ebayObservedAtUtc,
            fields, actor, state: 'draft', createdAtUtc,
            expectedPreviousRevisionDigest: previous?.revisionDigest ?? null,
            expectedLatestBaseSourceDigest: previous?.baseSourceDigest ?? null,
            expectedLatestBaseEbayObservationDigest: previous?.baseEbayObservationDigest ?? null,
            auditEventId: `listing-draft-event:${nonce}`,
          });
          if (prepared) prepared.summary.changed = false;
          return dto(basis, created, true, prepared);
        } finally { store.close(); }
      } catch (error) { return translate(error); }
    },
  });
}

export type ListingDraftService = ReturnType<typeof createListingDraftService>;

export const LISTING_DRAFT_SERVICE_TESTING = Object.freeze({
  eligibleBasis, fieldsForRevision, canonicalImages, htmlToPlainText, canonicalJson,
});
