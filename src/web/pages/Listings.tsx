import React, { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Banner,
  BlockStack,
  Box,
  Button,
  Card,
  EmptyState,
  IndexTable,
  InlineStack,
  List,
  Page,
  Pagination,
  Select,
  Spinner,
  Text,
  TextField,
  Thumbnail,
} from '@shopify/polaris';
import { ProductIcon, SearchIcon } from '@shopify/polaris-icons';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuthoritativeListings } from '../hooks/useAuthoritativeListings';
import { ApiError, apiClient } from '../hooks/useApi';
import { usePriceResync } from '../hooks/usePriceResync';
import {
  formatListingPrice,
  formatVerifiedAt,
  isLiveCatalogResponse,
  type ListingFilter,
  listingActionLabel,
  listingAttentionText,
  listingDisplaySku,
  listingDisplayTitle,
  listingFilterOptions,
  listingRelistRequest,
  formatListingQuantity,
  listingSkuLabel,
  listingStatusLabel,
  listingStatusTone,
  verifiedListingImageUrl,
  formatElapsed,
  publishProgressTitle,
} from '../operator-ui';

const PAGE_SIZE = 25;
type PriorAttempt = { sku: string; approval: string };

const Listings: React.FC = () => {
  const navigate = useNavigate();
  const prices = usePriceResync();
  const [searchParams] = useSearchParams();
  const [filter, setFilter] = useState<ListingFilter | 'ready'>(
    searchParams.get('filter') === 'ready' ? 'ready' : 'all',
  );
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  // Debounce: one request when typing pauses, not one per keystroke.
  useEffect(() => {
    const handle = setTimeout(() => {
      setSearch(searchInput);
      setOffset(0);
    }, 300);
    return () => clearTimeout(handle);
  }, [searchInput]);
  const listings = useAuthoritativeListings({
    limit: PAGE_SIZE,
    offset,
    status: filter === 'all' || filter === 'ready' ? undefined : filter,
    ready: filter === 'ready' || undefined,
    search: search || undefined,
  });
  // Publish all ready items, asking first if older attempts need verification.
  type PublishAllStatus = {
    state: 'idle' | 'running' | 'finished' | 'stopped';
    startedAtUtc: string | null;
    stopRequested?: boolean;
    totalReady: number;
    currentSku: string | null;
    maintenanceSku?: string | null;
    currentStep?: string | null;
    stepStartedAtUtc?: string | null;
    stopReason: string | null;
    items: Array<{ sku: string; title: string; status: string; listingId?: string; reason?: string }>;
  };
  const [publishAll, setPublishAll] = useState<PublishAllStatus | null>(null);
  const [publishAllError, setPublishAllError] = useState<{ message: string; busy?: boolean } | null>(null);
  const [priorAttempts, setPriorAttempts] = useState<PriorAttempt[] | null>(null);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [pollVersion, setPollVersion] = useState(0);
  const requestInFlight = useRef(false);
  const publishAllRunning = publishAll?.state === 'running';
  const stopPending = publishAllRunning && (stopping || publishAll.stopRequested === true);
  const stoppedByOperator = publishAll?.state === 'stopped' && publishAll.stopReason === 'Stopped by the operator.';
  const published = publishAll?.items.filter((item) => item.status === 'published').length ?? 0;
  const skipped = publishAll?.items.filter((item) => item.status === 'skipped').length ?? 0;
  const failed = publishAll?.items.filter((item) => item.status === 'failed').length ?? 0;
  const liveChecks = publishAll?.items.filter(item =>
    item.status === 'failed' && item.reason?.startsWith('Live on eBay.')).length ?? 0;
  const hasIssues = skipped + failed > 0;
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const next = await apiClient.get<PublishAllStatus>('/listing-publish-all');
        if (cancelled) return;
        setPublishAll(next);
        if (next.state === 'running') {
          // Progress confirms the existing batch. Keep unrelated errors, including failed stop requests.
          setPublishAllError(previous => previous?.busy ? null : previous);
          timer = setTimeout(() => { void poll(); }, 5000);
        } else void listings.refetch();
      } catch {
        if (!cancelled) timer = setTimeout(() => { void poll(); }, 15000);
      }
    };
    void poll();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollVersion]);
  // Use one cancellable poll for both controls, including a batch started
  // in another tab. Refresh after a lost response instead of retrying.
  const postPublishAll = async (body: { verifyPrevious?: PriorAttempt[]; stopRun?: never }
    | { stopRun: string; verifyPrevious: [] }) => {
    try {
      const next = await apiClient.post<PublishAllStatus>('/listing-publish-all', body);
      setPublishAll(next);
    } finally {
      setPollVersion((previous) => previous + 1);
    }
  };
  const stopPublishAll = async () => {
    if (requestInFlight.current || publishAll?.state !== 'running'
      || publishAll.stopRequested !== false || !publishAll.startedAtUtc) return;
    requestInFlight.current = true;
    setStopping(true);
    setPublishAllError(null);
    try {
      // Older servers reject an empty approval list before starting any run.
      await postPublishAll({ stopRun: publishAll.startedAtUtc, verifyPrevious: [] });
    } catch (error) {
      setPublishAllError({
        message: error instanceof Error
          ? error.message.replace(/\s*\([A-Z_]+\)\s*$/, '')
          : 'Could not confirm the stop request. Check the current progress.',
      });
    } finally {
      requestInFlight.current = false;
      setStopping(false);
    }
  };
  const startPublishAll = async (approved?: PriorAttempt[]) => {
    if (requestInFlight.current || publishAllRunning) return;
    requestInFlight.current = true;
    setStarting(true);
    setPublishAllError(null);
    try {
      if (!approved) {
        const review = await apiClient.get<{ priorAttempts: PriorAttempt[] }>('/listing-publish-all?review=prior');
        if (!Array.isArray(review?.priorAttempts) || !review.priorAttempts.every((attempt) =>
          typeof attempt?.sku === 'string' && attempt.sku.trim()
          && typeof attempt.approval === 'string' && attempt.approval.trim())) {
          throw new Error('Could not check previous eBay attempts. Publishing did not start.');
        }
        if (review.priorAttempts.length > 0) {
          setPriorAttempts(review.priorAttempts);
          return;
        }
      }
      // On failure, require a fresh review before another publish request.
      setPriorAttempts(null);
      await postPublishAll(approved ? { verifyPrevious: approved } : {});
    } catch (error) {
      setPublishAllError({
        busy: error instanceof ApiError && error.status === 409 && error.code === 'PUBLISH_BUSY',
        message: error instanceof Error
          ? error.message.replace(/\s*\([A-Z_]+\)\s*$/, '')
          : 'Publish-all could not start',
      });
    } finally {
      requestInFlight.current = false;
      setStarting(false);
    }
  };

  const valid = isLiveCatalogResponse(listings.data);
  const rows = valid ? listings.data?.data ?? [] : [];
  const total = valid ? listings.data?.total ?? 0 : 0;
  const nextReview = rows.find((row) =>
    row.shopify !== null &&
    row.lifecycleStatus === 'not_listed' &&
    row.ebay.activeMatchCount === 0 &&
    row.ebay.inventoryItemCount === 0 &&
    row.ebay.offerCount === 0 &&
    row.ebay.unpublishedArtifactCount === 0);
  const unavailable = Boolean(listings.error || (listings.data && !valid));

  return (
    <Page
      title="Listings"
      primaryAction={{
        content: stopPending ? 'Stopping…' : publishAllRunning ? 'In progress…' : 'Publish all ready',
        loading: publishAllRunning || starting,
        disabled: publishAllRunning || starting || priorAttempts !== null,
        onAction: () => { void startPublishAll(); },
      }}
      secondaryActions={[prices.action, ...(nextReview ? [{
        content: 'Review next',
        onAction: () => navigate(`/listings/${encodeURIComponent(nextReview.id)}`),
      }] : [])]}
    >
      <BlockStack gap="400">
        {prices.banner}
        {priorAttempts && (
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">Verify previous eBay attempts?</Text>
              <Text as="p">
                You authorize ProductPipeline to close each previous attempt as missing only if
                two new eBay checks both find no listing, offer, or inventory record for that SKU.
              </Text>
              <List>
                {priorAttempts.map(({ sku }) => <List.Item key={sku}>{sku}</List.Item>)}
              </List>
              <Text as="p">
                This will then publish all ready items to eBay, including those outside this list.
                Items with unconfirmed attempts will be skipped.
              </Text>
              <InlineStack gap="200" align="end">
                <Button disabled={starting} onClick={() => setPriorAttempts(null)}>Cancel</Button>
                <Button
                  variant="primary"
                  disabled={starting || publishAllRunning}
                  onClick={() => { void startPublishAll(priorAttempts); }}
                >
                  Verify &amp; publish all ready
                </Button>
              </InlineStack>
            </BlockStack>
          </Card>
        )}
        {publishAllError && (
          <Banner tone="critical" onDismiss={() => setPublishAllError(null)}>
            <Text as="p">{publishAllError.message}</Text>
          </Banner>
        )}
        {publishAll && publishAll.state !== 'idle' && (
          <Banner
            tone={stoppedByOperator ? (hasIssues ? 'warning' : 'info') : publishAll.state === 'stopped' ? 'critical'
              : publishAll.state === 'running' ? 'info' : hasIssues ? 'warning' : publishAll.totalReady === 0 ? 'info' : 'success'}
            title={stopPending ? 'Stopping this publish run' : publishAll.state === 'running'
              ? publishProgressTitle(publishAll)
              : publishAll.state === 'stopped'
                ? `Publish run stopped — ${published} published`
                : publishAll.totalReady === 0 ? 'No items were ready to publish'
                : `Publish-all finished — ${published} published`
                  + (liveChecks ? `, ${liveChecks} live to verify` : '')
                  + (skipped ? `, ${skipped} skipped` : '')
                  + (failed > liveChecks ? `, ${failed - liveChecks} failed` : '')}
          >
            <BlockStack gap="100">
              {stopPending && (
                <Text as="p">Any eBay request already in progress can finish. Published items will stay live.</Text>
              )}
              {publishAllRunning && !stopPending && publishAll.currentStep && (
                <Text as="p" fontWeight="semibold">
                  {publishAll.currentStep}
                  {publishAll.stepStartedAtUtc
                    ? ` — ${formatElapsed(publishAll.stepStartedAtUtc)}` : ''}
                </Text>
              )}
              {publishAllRunning && publishAll.startedAtUtc && publishAll.stopRequested === false && !stopping && (
                <InlineStack>
                  <Button onClick={() => { void stopPublishAll(); }}>Stop this run</Button>
                </InlineStack>
              )}
              {publishAll.stopReason && <Text as="p">{publishAll.stopReason}</Text>}
              {publishAll.items.slice(-8).map((item) => (
                <Text as="p" variant="bodySm" key={item.sku}>
                  {item.status === 'published'
                    ? `✓ ${item.sku} — live as ${item.listingId}`
                    : item.reason?.startsWith('Live on eBay.') ? `ⓘ ${item.sku} — ${item.reason}`
                      : `${item.status === 'failed' ? '✗' : '⏭'} ${item.sku} — ${item.reason ?? item.status}`}
                </Text>
              ))}
            </BlockStack>
          </Banner>
        )}
        <Card padding="0">
          <Box padding="400">
            <BlockStack gap="400">
              <InlineStack align="space-between" gap="300" blockAlign="center">
                <InlineStack gap="200" blockAlign="center">
                  <Box minWidth="260px" maxWidth="420px">
                    <TextField
                      label="Search listings"
                      labelHidden
                      placeholder="Search product or SKU"
                      value={searchInput}
                      onChange={setSearchInput}
                      onClearButtonClick={() => {
                        setSearchInput('');
                        setSearch('');
                        setOffset(0);
                      }}
                      prefix={<SearchIcon />}
                      clearButton
                      autoComplete="off"
                    />
                  </Box>
                  <Box minWidth="170px">
                    <Select
                      label="eBay state"
                      labelHidden
                      options={[
                        ...listingFilterOptions(valid ? listings.data?.summary : undefined),
                        {
                          label: `Ready to list${
                            typeof listings.data?.summary?.readyToList === 'number'
                              ? ` (${listings.data.summary.readyToList})`
                              : ''
                          }`,
                          value: 'ready',
                        },
                      ]}
                      value={filter}
                      onChange={(value) => {
                        setFilter(value as ListingFilter | 'ready');
                        setOffset(0);
                      }}
                    />
                  </Box>
                </InlineStack>
                {valid && (
                  <Text as="span" variant="bodySm" tone="subdued">
                    {listings.isPlaceholderData
                      ? 'Updating…'
                      : formatVerifiedAt(listings.data?.observedAtUtc)}
                  </Text>
                )}
              </InlineStack>

              {unavailable ? (
                <EmptyState
                  heading="Listings unavailable"
                  image=""
                  action={{ content: 'Try again', onAction: () => { void listings.refetch(); } }}
                >
                  <Text as="p">Current Shopify and eBay listings are unavailable.</Text>
                </EmptyState>
              ) : listings.isLoading ? (
                <Box padding="1200">
                  <InlineStack align="center">
                    <Spinner accessibilityLabel="Loading listings" size="large" />
                  </InlineStack>
                </Box>
              ) : rows.length === 0 ? (
                <EmptyState heading="No matching products" image="">
                  <Text as="p">Try another search or state.</Text>
                </EmptyState>
              ) : (
                <>
                  <div className="operator-listings-desktop">
                    <IndexTable
                      resourceName={{ singular: 'product', plural: 'products' }}
                      itemCount={rows.length}
                      selectable={false}
                      headings={[
                        { title: 'Product' },
                        { title: 'eBay' },
                        { title: 'In stock' },
                        { title: 'Price' },
                        { title: '' },
                      ]}
                    >
                      {rows.map((row, index) => {
                        const title = listingDisplayTitle(row);
                        const sku = listingDisplaySku(row);
                        const imageUrl = verifiedListingImageUrl(row.shopify?.primaryImageUrl ?? null);
                        const attention = listingAttentionText(row);
                        const relist = listingRelistRequest(row);
                        const action = relist ? 'Relist' : listingActionLabel(row.lifecycleStatus, row.readyToList);
                        return (
                          <IndexTable.Row
                            id={row.id}
                            key={row.id}
                            position={index}
                            onClick={() => navigate(`/listings/${encodeURIComponent(row.id)}`)}
                          >
                            <IndexTable.Cell>
                              <InlineStack gap="300" blockAlign="center" wrap={false}>
                                <Thumbnail
                                  size="small"
                                  source={imageUrl ?? ProductIcon}
                                  alt={imageUrl ? title : ''}
                                />
                                <BlockStack gap="050">
                                  <Text as="span" fontWeight="semibold">{title}</Text>
                                  <Text as="span" variant="bodySm" tone="subdued">
                                    {row.shopify && row.shopify.variantTitle !== 'Default Title'
                                      ? `${row.shopify.variantTitle} · ${listingSkuLabel(sku)}`
                                      : listingSkuLabel(sku)}
                                  </Text>
                                </BlockStack>
                              </InlineStack>
                            </IndexTable.Cell>
                            <IndexTable.Cell>
                              <BlockStack gap="100" inlineAlign="start">
                                <Badge tone={relist ? 'attention' : listingStatusTone(row.lifecycleStatus, row.readyToList)}>
                                  {relist ? 'Offer retained' : listingStatusLabel(row.lifecycleStatus, row.readyToList)}
                                </Badge>
                                {row.readyToListGaps?.includes('condition') && (
                                  <Badge tone="warning">Add condition tag in Shopify</Badge>
                                )}
                                {row.heldFromEbay && (
                                  <Badge>Held: no-ebay tag</Badge>
                                )}
                                {attention && <Text as="span" variant="bodySm" tone={relist ? 'subdued' : 'critical'}>{attention}</Text>}
                              </BlockStack>
                            </IndexTable.Cell>
                            <IndexTable.Cell>{formatListingQuantity(row.shopify?.available ?? null)}</IndexTable.Cell>
                            <IndexTable.Cell>{formatListingPrice(row.shopify?.price ?? null)}</IndexTable.Cell>
                            <IndexTable.Cell>
                              <Link
                                to={`/listings/${encodeURIComponent(row.id)}`}
                                aria-label={`${action} ${title}`}
                              >
                                {action}
                              </Link>
                            </IndexTable.Cell>
                          </IndexTable.Row>
                        );
                      })}
                    </IndexTable>
                  </div>

                  <div className="operator-listings-mobile">
                    <BlockStack gap="300">
                      {rows.map((row) => {
                        const title = listingDisplayTitle(row);
                        const sku = listingDisplaySku(row);
                        const imageUrl = verifiedListingImageUrl(row.shopify?.primaryImageUrl ?? null);
                        const attention = listingAttentionText(row);
                        const relist = listingRelistRequest(row);
                        const action = relist ? 'Relist' : listingActionLabel(row.lifecycleStatus, row.readyToList);
                        return (
                          <Card key={row.id}>
                            <BlockStack gap="300">
                              <InlineStack gap="300" blockAlign="center" wrap={false}>
                                <Thumbnail
                                  size="small"
                                  source={imageUrl ?? ProductIcon}
                                  alt={imageUrl ? title : ''}
                                />
                                <BlockStack gap="050">
                                  <Text as="span" fontWeight="semibold">{title}</Text>
                                  <Text as="span" variant="bodySm" tone="subdued">
                                    {listingSkuLabel(sku)}
                                  </Text>
                                </BlockStack>
                              </InlineStack>
                              <InlineStack align="space-between" blockAlign="center">
                                <Badge tone={relist ? 'attention' : listingStatusTone(row.lifecycleStatus, row.readyToList)}>
                                  {relist ? 'Offer retained' : listingStatusLabel(row.lifecycleStatus, row.readyToList)}
                                </Badge>
                                <Text as="span" fontWeight="semibold">
                                  {formatListingPrice(row.shopify?.price ?? null)}
                                </Text>
                              </InlineStack>
                              {row.readyToListGaps?.includes('condition') && (
                                <Badge tone="warning">Add condition tag in Shopify</Badge>
                              )}
                              {row.heldFromEbay && (
                                <Badge>Held: no-ebay tag</Badge>
                              )}
                              {attention && <Text as="p" variant="bodySm" tone={relist ? 'subdued' : 'critical'}>{attention}</Text>}
                              <InlineStack align="space-between" blockAlign="center">
                                <Text as="span" variant="bodySm" tone="subdued">
                                  {formatListingQuantity(row.shopify?.available ?? null)} available
                                </Text>
                                <Link
                                  to={`/listings/${encodeURIComponent(row.id)}`}
                                  aria-label={`${action} ${title}`}
                                >
                                  {action}
                                </Link>
                              </InlineStack>
                            </BlockStack>
                          </Card>
                        );
                      })}
                    </BlockStack>
                  </div>
                </>
              )}
            </BlockStack>
          </Box>
        </Card>

        {total > PAGE_SIZE && (
          <InlineStack align="center">
            <Pagination
              hasPrevious={offset > 0}
              onPrevious={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              hasNext={offset + PAGE_SIZE < total}
              onNext={() => setOffset(offset + PAGE_SIZE)}
            />
          </InlineStack>
        )}
      </BlockStack>
    </Page>
  );
};

export default Listings;
