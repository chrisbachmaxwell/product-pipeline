import React, { useEffect, useState } from 'react';
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  EmptyState,
  InlineGrid,
  InlineStack,
  Page,
  SkeletonBodyText,
  Text,
  Toast,
} from '@shopify/polaris';
import { useNavigate, useParams } from 'react-router-dom';
import ListingDraftEditor from '../components/ListingDraftEditor';
import RelistOffer from '../components/RelistOffer';
import { apiClient, usePriceCheck } from '../hooks/useApi';
import ListingDescriptionPreviewModal from '../components/ListingDescriptionPreviewModal';
import {
  buildListingDraftRebaseInput,
  isListingDraftBoundToWorkspace,
  isListingDraftResponse,
  useListingDraft,
  useSaveListingDraft,
} from '../hooks/useListingDraft';
import {
  isListingWorkspaceResponse,
  useListingWorkspace,
} from '../hooks/useListingWorkspace';
import {
  canClearEbayDraft,
  descriptionSummary,
  formatListingPrice,
  formatListingQuantity,
  formatVerifiedAt,
  formatWorkspaceMoney,
  listingDisplaySku,
  listingDisplayTitle,
  listingRelistRequest,
  listingSkuLabel,
  listingStatusLabel,
  listingStatusTone,
  verifiedEbayListingUrl,
  verifiedShopifyProductUrl,
} from '../operator-ui';

const Fact: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <BlockStack gap="100">
    <Text as="p" variant="bodySm" tone="subdued">{label}</Text>
    <div>{children}</div>
  </BlockStack>
);

const Value: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text as="p" fontWeight="medium">{children}</Text>
);

const MappingNode: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <BlockStack gap="050">
    <Text as="span" variant="bodySm" tone="subdued">{label}</Text>
    <Text as="span" fontWeight="semibold">{value}</Text>
  </BlockStack>
);

const Difference: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text as="p" variant="bodySm" tone="subdued">Shopify: {children}</Text>
);

const FIELD_LABELS: Record<string, string> = {
  title: 'a title',
  category: 'an eBay category',
  condition: 'a condition',
  condition_description: 'condition notes',
  description: 'a description',
  images: 'at least one photo',
  price: 'a price',
  quantity: 'a quantity',
  item_specifics: 'item specifics (Brand/MPN)',
  identifiers: 'product identifiers',
  fulfillment_policy: 'a shipping (fulfillment) policy',
  payment_policy: 'a payment policy',
  return_policy: 'a return policy',
  merchant_location: 'a merchant location',
};

const ListingDetail: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const workspace = useListingWorkspace(id);
  const localDraft = useListingDraft(id);
  const saveDraft = useSaveListingDraft(id);
  const [editing, setEditing] = useState(false);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [descriptionPreviewOpen, setDescriptionPreviewOpen] = useState(false);
  const currentWorkspace = isListingWorkspaceResponse(workspace.data, id)
    ? workspace.data
    : null;
  const currentDraft = currentWorkspace
    && isListingDraftResponse(localDraft.data, id)
    && isListingDraftBoundToWorkspace(localDraft.data, currentWorkspace)
    ? localDraft.data
    : null;
  const currentCatalog = currentWorkspace?.catalog ?? null;
  const currentMapping = currentWorkspace?.mapping ?? null;
  const currentEditEligible = Boolean(
    !workspace.error
    && !localDraft.error
    && currentWorkspace
    && currentDraft
    && (currentCatalog?.lifecycleStatus === 'active'
      || currentCatalog?.lifecycleStatus === 'not_listed')
    && currentCatalog.shopify
    && currentCatalog.shopify.sku.trim() !== ''
    && !(currentMapping?.managementModel === 'inventory_offer'
      && currentMapping.inventorySku === null)
    && currentDraft.capabilities.saveDraft
    && currentDraft.capabilities.previewChanges,
  );
  useEffect(() => {
    if (!currentEditEligible) setEditing(false);
  }, [currentEditEligible]);

  // A not-yet-listed item opens straight into the editor, Shopify-style —
  // no Edit click. Listed items keep the read view (they sync automatically).
  useEffect(() => {
    if (currentEditEligible && currentCatalog?.lifecycleStatus === 'not_listed' && !editing) {
      setEditing(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentEditEligible, currentCatalog?.lifecycleStatus]);

  // HOOKS MUST PRECEDE the early loading/error returns below — placing any
  // hook after them is React error #310 the moment loading flips to loaded
  // (shipped and hit live on 2026-09-10; this ordering is the fix).
  const [priceCheckOpen, setPriceCheckOpen] = useState(false);
  const priceCheck = usePriceCheck(id, priceCheckOpen);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [draftState, setDraftState] = useState<{ dirty: boolean; descriptionHtml: string | null }>(
    { dirty: false, descriptionHtml: null },
  );

  // Warn before losing unsaved edits: browser/tab close via beforeunload,
  // and the in-app back action via confirm below. (Shopify admin's own left
  // nav cannot be intercepted from inside the iframe.)
  useEffect(() => {
    if (!draftState.dirty) return undefined;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [draftState.dirty]);
  const [publishing, setPublishing] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [publishResult, setPublishResult] = useState<
    | { ok: true; listingId: string | null }
    | { ok: false; message: string; canRebase: boolean }
    | null
  >(null);

  const draftRevision = currentDraft?.revision ?? null;
  const publishReady = Boolean(
    currentCatalog?.lifecycleStatus === 'not_listed'
    && currentEditEligible
    && !currentDraft?.specificsReview?.review.length
    && draftRevision
    && currentCatalog?.shopify,
  );

  // Failed publishes can leave draft data on eBay (an unpublished offer +
  // inventory item). Automatic cleanup runs after every failed publish, but
  // when IT fails (a throttled capture, provider lag) the leftover blocks
  // editing and republishing. This button retries the same safe server-side
  // recovery so nobody needs an engineer at a terminal.
  const runRecovery = async () => {
    if (!currentCatalog?.shopify || !id || !canClearEbayDraft(currentCatalog)) return;
    setRecovering(true);
    setPublishResult(null);
    setToast('Clearing leftover eBay data…');
    try {
      await apiClient.post<{ status: string }>(
        '/listing-recovery',
        { catalogId: id, sku: currentCatalog.shopify.sku },
      );
      setToast('Leftover eBay data cleared. Refreshing listing status…');
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const refreshed = await workspace.refetch();
        const cleared = isListingWorkspaceResponse(refreshed.data, id)
          && refreshed.data.catalog.ebay.unpublishedArtifactCount === 0;
        if (cleared) break;
        await new Promise((resolve) => { setTimeout(resolve, 4000); });
      }
      await localDraft.refetch();
    } catch (error) {
      setToast(null);
      const raw = error instanceof Error ? error.message : 'Recovery failed';
      setPublishResult({
        ok: false,
        message: raw.replace(/\s*\((RECOVERY_[A-Z_]+|PUBLISH_BUSY)\)\s*$/, ''),
        canRebase: false,
      });
    } finally {
      setRecovering(false);
    }
  };

  const runPublish = async (revisionDigestOverride?: string) => {
    const digestToPublish = revisionDigestOverride ?? draftRevision?.revisionDigest;
    if (!currentCatalog?.shopify || !digestToPublish || !id) return;
    setPublishing(true);
    setPublishResult(null);
    try {
      const result = await apiClient.post<{ status: string; listingId: string | null; specificsStatus: string }>(
        '/listing-publish',
        {
          catalogId: id,
          sku: currentCatalog.shopify.sku,
          revisionDigest: digestToPublish,
        },
      );
      if (!result.listingId || result.specificsStatus !== 'verified') {
        throw new Error('Check the listing and item specifics in Seller Hub before retrying.');
      }
      setPublishResult({ ok: true, listingId: result.listingId });
      // The server refreshed its catalog; poll the workspace until the new
      // listing shows up so the operator never has to reload by hand.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const refreshed = await workspace.refetch();
        const listed = isListingWorkspaceResponse(refreshed.data, id)
          && refreshed.data.catalog.ebay.listingId !== null;
        if (listed) break;
        await new Promise((resolve) => { setTimeout(resolve, 4000); });
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : 'Publish failed';
      // apiClient appends "(CODE: field)" when the server names the refusal.
      const detail = /\(([A-Z_]+)(?::\s*([a-z_]+))?\)\s*$/.exec(raw);
      const code = detail?.[1] ?? null;
      const fieldLabel = detail?.[2] ? (FIELD_LABELS[detail[2]] ?? detail[2]) : null;
      const missingField = code !== null && /REQUIRED_FIELD|PREREQUISITE|PREVALIDATION/.test(code);
      const spentDraft = code === 'PUBLISH_DRAFT_SPENT';
      const staleBase = code !== null && /BASE_STALE/.test(code);
      // A PUBLISH_UNRESOLVED body now carries eBay's own (sanitized) words
      // in the error text itself; show them verbatim when present.
      const providerDetail = code === 'PUBLISH_UNRESOLVED' && /eBay refused the listing:/.test(raw)
        ? raw.replace(/\s*\(PUBLISH_UNRESOLVED[^)]*\)\s*$/, '')
        : null;
      const friendly = providerDetail
        ? `${providerDetail} The Item specifics panel below lists everything this category requires — fill the named field, save, and publish again.`
        : code === 'CREATE_SPECIFICS_REVIEW'
          ? 'Open Item specifics and resolve the flagged model or category details before publishing.'
        : spentDraft
        ? 'An earlier attempt used this draft. Choose “Update draft & publish again” to keep your edits,'
          + ' refresh Shopify values and check eBay again before publishing.'
        : code === 'PUBLISH_PRIOR_BLOCKED'
        ? raw.replace(/\s*\(PUBLISH_PRIOR_BLOCKED\)\s*$/, '')
        : staleBase
        ? 'Shopify’s values have changed since this draft was saved (price,'
          + ' description, or automatic defaults). Publishing always uses the'
          + ' saved draft, so use “Update draft & publish again” to re-save'
          + ' with the current values and retry in one step.'
        : code === 'PUBLISH_UNRESOLVED'
        ? 'eBay accepted the upload but the listing could not be confirmed live.'
          + ' Do not publish again — the item now needs a one-time recovery'
          + ' (leftover eBay draft data must be cleared first). This page will'
          + ' show “Fix needed” until that is done.'
        : missingField
        ? `eBay requires ${fieldLabel ?? 'a field'} and the saved draft does not have it yet.`
          + ' Your draft was saved before this value auto-filled — use'
          + ' “Update draft & publish again” below to re-save with the values'
          + ' shown on this page and retry in one step.'
        : /NOT_ARMED/.test(raw)
          ? 'Publishing is not switched on for the server yet.'
          : /BUSY/.test(raw)
            ? 'Another publish is still running — give it a moment.'
            : raw;
      setPublishResult({ ok: false, message: friendly, canRebase: missingField || staleBase || spentDraft });
    } finally {
      setPublishing(false);
      setPublishConfirmOpen(false);
    }
  };

  // One-click recovery for a stale saved draft: re-save (keeping every
  // operator override, re-inheriting today's source values and defaults),
  // then publish the fresh revision immediately.
  const [rebasing, setRebasing] = useState(false);
  // Every action must visibly START and visibly END (operator feedback rule,
  // 2026-09-11: 'Refresh draft' failed silently — no spinner, no error, no
  // way to know anything happened).
  const [toast, setToast] = useState<string | null>(null);
  // Re-save keeping operator overrides while re-inheriting today's source
  // values (defaults, brand, description improvements). Exposed both as the
  // failure-banner one-click and as a standalone action, because a saved
  // revision is a snapshot: source-side fixes never enter it on their own.
  const rebaseDraft = async () => {
    if (!currentDraft) return null;
    // Bind the retry to the server's validated save response. A separate
    // read could pick up a later edit by another operator.
    return saveDraft.mutateAsync(buildListingDraftRebaseInput(currentDraft));
  };
  const refreshDraftAction = async () => {
    if (rebasing) return;
    setRebasing(true);
    setToast('Refreshing draft…');
    try {
      const refreshed = await rebaseDraft();
      const revisionNumber = refreshed?.revision?.revisionNumber ?? null;
      setToast(null);
      setPublishResult(null);
      setToast(revisionNumber !== null
        ? `Draft refreshed — revision ${revisionNumber} saved with current Shopify values`
        : 'Draft refreshed with current Shopify values');
    } catch (error) {
      setToast(null);
      setPublishResult({
        ok: false,
        message: `Draft refresh failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        canRebase: false,
      });
    } finally {
      setRebasing(false);
    }
  };
  const rebaseAndPublish = async () => {
    if (!currentDraft || rebasing) return;
    setRebasing(true);
    setToast('Updating draft…');
    try {
      const refreshed = await rebaseDraft();
      if (!refreshed) return;
      const freshDigest = refreshed.revision?.revisionDigest;
      if (freshDigest && freshDigest !== draftRevision?.revisionDigest) {
        setToast('Draft updated — publishing…');
        await runPublish(freshDigest);
      } else {
        setPublishResult({
          ok: false,
          message: 'Could not verify a new draft revision. Reload this listing before trying again.',
          canRebase: false,
        });
      }
    } catch (error) {
      setToast(null);
      setPublishResult({
        ok: false,
        message: `Re-saving the draft failed: ${error instanceof Error ? error.message : 'unknown error'}. Reload this listing and try again.`,
        canRebase: false,
      });
    } finally {
      setToast(null);
      setRebasing(false);
    }
  };


  if (workspace.isLoading) {
    return (
      <Page title="Listing" backAction={{ content: 'Listings', url: '/listings' }}>
        <Card><SkeletonBodyText lines={8} /></Card>
      </Page>
    );
  }

  if (workspace.error || !currentWorkspace) {
    return (
      <Page title="Listing" backAction={{ content: 'Listings', url: '/listings' }}>
        <Card>
          <EmptyState
            heading="Listing unavailable"
            image=""
            action={{ content: 'Try again', onAction: () => { void workspace.refetch(); } }}
          >
            <Text as="p">Current Shopify and eBay details are unavailable.</Text>
          </EmptyState>
        </Card>
      </Page>
    );
  }

  const { catalog, mapping, ebayDetail, evidence } = currentWorkspace;
  const relist = listingRelistRequest(catalog);
  const canClear = canClearEbayDraft(catalog);
  const offerStates = Array.isArray(catalog.ebay.artifactOfferStates)
    ? catalog.ebay.artifactOfferStates.join(', ') : '';
  const actual = ebayDetail?.actual ?? null;
  const title = actual?.content.title ?? listingDisplayTitle(catalog);
  const sku = listingDisplaySku(catalog);
  const ebayUrl = verifiedEbayListingUrl(catalog.ebay.listingId, catalog.ebay.url);
  const shopifyUrl = verifiedShopifyProductUrl(catalog.shopify?.productId ?? null);
  const actualPrice = actual?.commerce.price ?? null;
  const shopifyPrice = catalog.shopify?.price ?? null;
  const actualQuantity = actual?.commerce.availableQuantity ?? null;
  const shopifyQuantity = catalog.shopify?.available ?? null;
  const priceDiffers = Boolean(actualPrice && shopifyPrice && (
    actualPrice.currency !== shopifyPrice.currency || actualPrice.value !== shopifyPrice.amount
  ));
  const quantityDiffers = actualQuantity !== null && shopifyQuantity !== null
    && actualQuantity !== shopifyQuantity;
  const titleDiffers = Boolean(actual?.content.title && catalog.shopify?.title
    && actual.content.title.trim() !== catalog.shopify.title.trim());
  const aspectEntries = actual ? Object.entries(actual.aspects).slice(0, 8) : [];
  const identifiers = actual ? [
    ['Brand', actual.identifiers.brand],
    ['MPN', actual.identifiers.mpn],
    ['UPC', actual.identifiers.upc.join(', ') || null],
    ['EAN', actual.identifiers.ean.join(', ') || null],
    ['ISBN', actual.identifiers.isbn.join(', ') || null],
    ['ePID', actual.identifiers.epid],
  ].filter((entry): entry is [string, string] => Boolean(entry[1])) : [];
  const managementLabel = relist ? 'Retained eBay offer' : mapping.managementModel === 'inventory_offer'
    ? 'Inventory item'
    : mapping.managementModel === 'legacy_trading'
      ? 'Legacy listing'
      : 'Not listed';
  const category = actual
    ? `${actual.category.primary.name ?? 'Category'}${actual.category.primary.id
      ? ` · ${actual.category.primary.id}` : ''}`
    : '—';
  const observedAt = evidence.detailObservedAtUtc ?? evidence.catalogObservedAtUtc;
  const validDraft = currentDraft;
  const draftValid = validDraft !== null;
  const draftCapabilities = validDraft?.capabilities ?? null;
  const editableStatus = catalog.lifecycleStatus === 'active'
    || catalog.lifecycleStatus === 'not_listed';
  const draftReadOnlyReason = relist
    ? 'Relisting uses the existing eBay offer. You can edit the listing once it is live.'
    : catalog.lifecycleStatus === 'unknown'
    ? 'Current listing state is unavailable.'
    : catalog.lifecycleStatus === 'attention'
      ? 'Resolve listing issues before editing.'
      : catalog.lifecycleStatus === 'sold_out'
        ? 'Listing edits become available after restock and relisting.'
      : catalog.shopify === null
        ? 'Map this listing to Shopify before editing.'
        : catalog.shopify.sku.trim() === ''
          || (mapping.managementModel === 'inventory_offer' && mapping.inventorySku === null)
          ? 'A unique SKU is required before editing.'
          : localDraft.error || (localDraft.data && !draftValid)
            ? 'Local draft is unavailable.'
            : !draftCapabilities?.saveDraft || !draftCapabilities.previewChanges
              ? 'Local draft editing is unavailable.'
              : null;
  const canEdit = currentEditEligible && editableStatus
    && draftReadOnlyReason === null && draftValid;
  const existingDraft = validDraft?.revision ?? null;
  const openFreshEditor = async () => {
    if (!canEdit || openingEditor) return;
    const trustedWorkspace = workspace.data;
    if (!trustedWorkspace) return;
    setOpeningEditor(true);
    setEditing(false);
    try {
      const refreshed = await localDraft.refetch();
      const freshDraft = isListingDraftResponse(refreshed.data, id)
        && isListingDraftBoundToWorkspace(refreshed.data, trustedWorkspace)
        ? refreshed.data
        : null;
      if (freshDraft?.capabilities.saveDraft && freshDraft.capabilities.previewChanges) {
        setEditing(true);
      }
    } finally {
      setOpeningEditor(false);
    }
  };


  return (
    <Page
      title={title || 'Listing'}
      subtitle={listingSkuLabel(sku)}
      backAction={{
        content: 'Listings',
        onAction: () => {
          if (draftState.dirty
            // eslint-disable-next-line no-alert
            && !window.confirm('You have unsaved changes. Leave without saving?')) {
            return;
          }
          navigate('/listings');
        },
      }}
      titleMetadata={(
        <InlineStack gap="200" blockAlign="center">
          <Badge tone={relist ? 'attention' : listingStatusTone(catalog.lifecycleStatus)}>
            {relist ? 'Offer retained' : listingStatusLabel(catalog.lifecycleStatus)}
          </Badge>
        </InlineStack>
      )}
      primaryAction={publishReady ? {
        content: 'Publish to eBay',
        loading: publishing,
        onAction: () => setPublishConfirmOpen(true),
      } : ebayUrl ? {
        content: 'View on eBay',
        url: ebayUrl,
        external: true,
      } : undefined}
      secondaryActions={[
        ...(canEdit ? [{ content: 'Edit local draft', onAction: () => { void openFreshEditor(); } }] : []),
        ...(currentDraft?.revision && editableStatus ? [{
          content: rebasing ? 'Refreshing draft…' : 'Refresh draft from Shopify',
          onAction: () => { void refreshDraftAction(); },
        }] : []),
        { content: 'Preview eBay description', onAction: () => setDescriptionPreviewOpen(true) },
        { content: 'Check market prices', onAction: () => setPriceCheckOpen(true) },
        ...(shopifyUrl ? [{ content: 'View in Shopify', url: shopifyUrl, external: true }] : []),
      ]}
    >
      <BlockStack gap="400">
        {toast && (
          <Toast content={toast} onDismiss={() => setToast(null)} duration={4000} />
        )}
        <InlineStack align="end">
          <Text as="span" variant="bodySm" tone="subdued">
            {formatVerifiedAt(observedAt)} · refreshes every few minutes
          </Text>
        </InlineStack>

        {catalog.shopify && (catalog.audit.attentionReasons.includes('ebay_sku_near_collision')
          || catalog.audit.attentionReasons.includes('shopify_sku_unsupported')) && (
          <Banner
            tone="warning"
            title={catalog.audit.attentionReasons.includes('ebay_sku_near_collision')
              ? 'A similar SKU exists on eBay'
              : 'This SKU cannot be used for a new listing'}
          >
            <Text as="p">
              Check the custom label in eBay Seller Hub before publishing. For a live item, verify
              the exact product and match its SKU across Lightspeed, Shopify and eBay, including
              slashes and dashes. Wait for the catalog to refresh. Do not publish a second listing.
            </Text>
          </Banner>
        )}
        {relist && (
          <RelistOffer
            key={JSON.stringify(relist)}
            target={relist}
            checkStatus={async () => {
              const refreshed = await workspace.refetch();
              return refreshed.isSuccess && isListingWorkspaceResponse(refreshed.data, id);
            }}
          />
        )}
        {!relist && catalog.audit.attentionReasons.includes('ebay_unpublished_artifact') && catalog.shopify && (
          <Banner
            tone="warning"
            title={canClear ? 'Leftover eBay data is blocking this item' : 'Check the existing eBay data'}
            action={canClear ? {
              content: recovering ? 'Clearing…' : 'Clear leftover eBay data',
              loading: recovering,
              onAction: () => { void runRecovery(); },
            } : undefined}
          >
            <Text as="p">
              {offerStates && `eBay reports ${offerStates}. `}
              {canClear
                ? 'Automatic cleanup is available for leftovers linked to a failed publish attempt.'
                : 'Verify the original listing and stock on eBay before making changes. Automatic cleanup is unavailable.'}
            </Text>
          </Banner>
        )}
        {catalog.lifecycleStatus === 'sold_out' && (
          <Banner tone="info" title="eBay retained the offer after sell-out">
            <Text as="p">Shopify has no stock and the eBay listing is unavailable to buyers. ProductPipeline keeps the offer for when stock returns.</Text>
          </Banner>
        )}

        {currentDraft?.specificsReview && currentDraft.specificsReview.review.length > 0 && (
          <Banner tone="warning" title="Review item specifics before publishing">
            <Text as="p">{currentDraft.specificsReview.review.join(' ')}</Text>
          </Banner>
        )}
        {publishResult && (
          <Banner
            tone={publishResult.ok ? 'success' : 'critical'}
            onDismiss={() => setPublishResult(null)}
            action={!publishResult.ok && publishResult.canRebase ? {
              content: rebasing ? 'Updating…' : 'Update draft & publish again',
              loading: rebasing,
              onAction: () => { void rebaseAndPublish(); },
            } : undefined}
          >
            {publishResult.ok ? (
              <Text as="p">
                Published — eBay listing {publishResult.listingId ?? ''} is live with verified item specifics.
              </Text>
            ) : (
              <Text as="p">{publishResult.message}</Text>
            )}
          </Banner>
        )}

        {publishConfirmOpen && (
          /* In-flow confirm, deliberately not a Modal: overlay dialogs
             misbehave inside the embedded admin iframe (the app document
             never scrolls, so fixed backdrops wash out the page — hit live
             2026-09-10). This card appears at the top of the page, right
             where the Publish button that opened it lives. */
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">Publish to eBay?</Text>
              <Text as="p">
                This creates a live eBay listing for “{title}” using the saved draft
                {currentCatalog?.shopify
                  ? ` at $${currentCatalog.shopify.price.amount} · ${currentCatalog.shopify.available ?? 0} available`
                  : ''}.
              </Text>
              <Text as="p" tone="subdued">
                Buyers can purchase immediately. You can end the listing later from eBay.
              </Text>
              <InlineStack gap="200" align="end">
                <Button onClick={() => setPublishConfirmOpen(false)} disabled={publishing}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  loading={publishing}
                  onClick={() => { void runPublish(); }}
                >
                  Publish
                </Button>
              </InlineStack>
            </BlockStack>
          </Card>
        )}

        {priceCheckOpen && (
          <Card>
            <BlockStack gap="300">
              <InlineStack align="space-between" blockAlign="center">
                <Text as="h3" variant="headingMd">Market prices</Text>
                <Button variant="plain" onClick={() => setPriceCheckOpen(false)}>Close</Button>
              </InlineStack>
              {priceCheck.isLoading ? (
                <Text as="p" tone="subdued">Checking current eBay listings…</Text>
              ) : priceCheck.error || !priceCheck.data ? (
                <Text as="p" tone="subdued">
                  Market prices are unavailable right now. Try again in a minute.
                </Text>
              ) : priceCheck.data.sampleSize === 0 ? (
                <Text as="p" tone="subdued">No comparable active listings found.</Text>
              ) : (
                <BlockStack gap="200">
                  <Text as="p">
                    {priceCheck.data.sampleSize} comparable active listings ·
                    {' '}median {priceCheck.data.median ? `$${priceCheck.data.median}` : '—'}
                  </Text>
                  {priceCheck.data.comps.slice(0, 6).map((comp, index) => (
                    <InlineStack key={index} align="space-between" blockAlign="center" gap="300">
                      <Text as="span" variant="bodySm" truncate>{comp.title}</Text>
                      <Text as="span" variant="bodySm" fontWeight="semibold">
                        ${comp.price.value}
                      </Text>
                    </InlineStack>
                  ))}
                  <Text as="p" variant="bodySm" tone="subdued">
                    Live eBay search for similar items — a sanity check, not an appraisal.
                  </Text>
                </BlockStack>
              )}
            </BlockStack>
          </Card>
        )}

        {id && (
          <ListingDescriptionPreviewModal
            catalogId={id}
            open={descriptionPreviewOpen}
            hasUnsavedChanges={draftState.dirty}
            draftDescriptionHtml={draftState.descriptionHtml}
            onClose={() => setDescriptionPreviewOpen(false)}
          />
        )}

        {editing && canEdit && validDraft ? (
          <ListingDraftEditor
            draft={validDraft}
            saving={saveDraft.isPending}
            onDraftStateChange={setDraftState}
            statusCard={(
              <Card>
                <InlineStack align="space-between" blockAlign="center" gap="300">
                  <BlockStack gap="050">
                    <Text as="h2" variant="headingMd">
                      {publishReady ? 'Ready to publish' : 'Not on eBay yet'}
                    </Text>
                    <Text as="p" variant="bodySm" tone="subdued">
                      {publishReady
                        ? 'Save any edits, then publish — buyers can purchase immediately.'
                        : 'Fill in the required fields and save, then Publish appears here.'}
                    </Text>
                  </BlockStack>
                  {publishReady && (
                    <Button
                      variant="primary"
                      loading={publishing}
                      onClick={() => setPublishConfirmOpen(true)}
                    >
                      Publish to eBay
                    </Button>
                  )}
                </InlineStack>
              </Card>
            )}
            onCancel={() => setEditing(false)}
            onSave={async (input) => {
              await saveDraft.mutateAsync(input);
            }}
          />
        ) : (
          <Card>
            <InlineStack align="space-between" blockAlign="center" gap="300">
              <BlockStack gap="100">
                <InlineStack gap="200" blockAlign="center">
                  <Text as="h2" variant="headingMd">Local draft</Text>
                  {existingDraft && <Badge tone="info">{`Draft ${existingDraft.revisionNumber}`}</Badge>}
                </InlineStack>
                <Text as="p" tone="subdued">
                  {existingDraft ? `Saved ${formatVerifiedAt(existingDraft.createdAtUtc).replace('Updated ', '')}`
                    : 'Prepare changes without sending them to Shopify or eBay.'}
                </Text>
              </BlockStack>
              {localDraft.isLoading ? (
                <Text as="span" tone="subdued">Loading</Text>
              ) : canEdit ? (
                <Button onClick={() => { void openFreshEditor(); }} loading={openingEditor}>Edit</Button>
              ) : (
                <Badge tone="attention">Read only</Badge>
              )}
            </InlineStack>
            {draftReadOnlyReason && !localDraft.isLoading && (
              <div style={{ marginTop: '1rem' }}>
                <Banner tone="info"><Text as="p">{draftReadOnlyReason}</Text></Banner>
              </div>
            )}
          </Card>
        )}

        {!editing && (
          <>
        {/* The Mapping card (join keys, gids, control API) was removed
            2026-09-10: pure sync internals, meaningless to the operator. */}

        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between" blockAlign="center" gap="300">
              <Text as="h2" variant="headingMd">Listing</Text>
              <InlineStack gap="200" blockAlign="center">
                <Badge tone="attention">Owner unverified</Badge>
                <Badge tone="info">Synced automatically</Badge>
              </InlineStack>
            </InlineStack>
            <InlineGrid columns={{ xs: 1, sm: 2, md: 3 }} gap="400">
              <Fact label="Status"><Value>{actual?.lifecycle.status || offerStates || '—'}</Value></Fact>
              <Fact label="Title">
                <Value>{actual?.content.title ?? '—'}</Value>
                {titleDiffers && <Difference>{catalog.shopify?.title}</Difference>}
              </Fact>
              <Fact label="Category"><Value>{category}</Value></Fact>
              <Fact label="Condition">
                <Value>{actual?.condition.name ?? actual?.condition.id ?? '—'}</Value>
              </Fact>
              <Fact label={mapping.ownership.price === 'marketplace_connect'
                ? 'Price · synced from Shopify' : 'Price'}>
                <Value>{formatWorkspaceMoney(actualPrice)}</Value>
                {priceDiffers && <Difference>{formatListingPrice(shopifyPrice)}</Difference>}
              </Fact>
              <Fact label={mapping.ownership.inventory === 'marketplace_connect'
                ? 'Quantity · synced from Shopify' : 'Quantity'}>
                <Value>{formatListingQuantity(actualQuantity)}</Value>
                {quantityDiffers && <Difference>{formatListingQuantity(shopifyQuantity)}</Difference>}
              </Fact>
            </InlineGrid>
          </BlockStack>
        </Card>

        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between" blockAlign="center" gap="300">
              <Text as="h2" variant="headingMd">Content</Text>
              <Badge tone="info">eBay actual</Badge>
            </InlineStack>
            <InlineGrid columns={{ xs: 1, md: '2fr 1fr' }} gap="500">
              <Fact label="Description">
                <Text as="p">{descriptionSummary(actual?.content.descriptionHtml ?? null)}</Text>
              </Fact>
              <InlineGrid columns={2} gap="300">
                <Fact label="Images"><Value>{actual?.content.imageUrls.length ?? '—'}</Value></Fact>
                <Fact label="Best offer">
                  <Value>{actual?.commerce.bestOfferEnabled === null || !actual
                    ? '—'
                    : actual.commerce.bestOfferEnabled ? 'On' : 'Off'}</Value>
                </Fact>
              </InlineGrid>
            </InlineGrid>
            <InlineGrid columns={{ xs: 1, sm: 2 }} gap="500">
              <Fact label="Item specifics">
                {aspectEntries.length ? (
                  <BlockStack gap="100">
                    {aspectEntries.map(([name, values]) => (
                      <Text as="p" key={name}><strong>{name}:</strong> {values.join(', ')}</Text>
                    ))}
                  </BlockStack>
                ) : <Value>—</Value>}
              </Fact>
              <Fact label="Identifiers">
                {identifiers.length ? (
                  <BlockStack gap="100">
                    {identifiers.map(([name, value]) => (
                      <Text as="p" key={name}><strong>{name}:</strong> {value}</Text>
                    ))}
                  </BlockStack>
                ) : <Value>—</Value>}
              </Fact>
            </InlineGrid>
          </BlockStack>
        </Card>

        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between" blockAlign="center" gap="300">
              <Text as="h2" variant="headingMd">Delivery</Text>
              <Badge tone="info">eBay actual</Badge>
            </InlineStack>
            <InlineGrid columns={{ xs: 1, sm: 2, md: 3 }} gap="400">
              <Fact label="Fulfillment policy"><Value>{actual?.policies.fulfillmentPolicyId ?? '—'}</Value></Fact>
              <Fact label="Payment policy"><Value>{actual?.policies.paymentPolicyId ?? '—'}</Value></Fact>
              <Fact label="Return policy"><Value>{actual?.policies.returnPolicyId ?? '—'}</Value></Fact>
              <Fact label="Location">
                <Value>{actual?.location.publicLocation ?? actual?.location.countryCode ?? '—'}</Value>
              </Fact>
              <Fact label="Returns">
                <Value>{actual?.policies.returnsAccepted === null || !actual
                  ? '—'
                  : actual.policies.returnsAccepted ? 'Accepted' : 'Not accepted'}</Value>
              </Fact>
              <Fact label="Shipping">
                <Value>{actual?.policies.domesticServices.slice(0, 3).join(', ') || '—'}</Value>
              </Fact>
            </InlineGrid>
          </BlockStack>
        </Card>
          </>
        )}
      </BlockStack>
    </Page>
  );
};

export default ListingDetail;
