import React, { useRef, useState } from 'react';
import { Banner, BlockStack, Button, Card, InlineStack, Text } from '@shopify/polaris';
import { useMutation } from '@tanstack/react-query';
import type { RestockTarget } from '../../shared/restock-offer.js';
import { ApiError, apiClient, SessionRejected } from '../hooks/useApi';
import { formatListingPrice } from '../operator-ui';

type Props = { target: RestockTarget; checkStatus: () => Promise<boolean> };
type RelistResult = { status: 'verified' | 'pending'; listingId: string | null; code?: string };
type Verification = 'idle' | 'checking' | 'waiting' | 'blocked' | 'absent';
type Confirmation = 'relist' | number | null;

// Only these preflight refusals prove that no write began. Neither a message
// suffix nor an unconfirmed request is sufficient to reopen confirmation.
const refusedBeforeWrite = new Set([
  'PUBLISH_BUSY', 'RESTOCK_CATALOG_UNAVAILABLE',
  'RESTOCK_TARGET_CHANGED', 'RESTOCK_OFFER_UNVERIFIED', 'RESTOCK_HELD',
  'RESTOCK_READ_FAILED', 'RESTOCK_EBAY_AUTH', 'RESTOCK_EBAY_BUSY', 'RESTOCK_EBAY_WARNING',
  'RESTOCK_OFFER_COUNT', 'RESTOCK_OFFER_IDENTITY', 'RESTOCK_OFFER_HISTORY',
  'RESTOCK_OFFER_STATUS', 'RESTOCK_OFFER_FORMAT', 'RESTOCK_OFFER_HOLD', 'RESTOCK_OFFER_TERMS',
  'RESTOCK_PRICE_MISSING', 'RESTOCK_PRICE_CHANGED', 'RESTOCK_OFFER_STOCK',
  'RESTOCK_PRICE_OWNERSHIP', 'RESTOCK_PRICE_TERMS', 'RESTOCK_PRICE_APPROVAL_CHANGED',
]);

// Only the initial price refusal can start a review. A failed approval needs
// a new check, even if the same amount comes back from the server.
export function relistPriceQuote(target: RestockTarget, error: unknown, priorApproval?: number): number | null {
  if (target.status !== 'UNPUBLISHED' || priorApproval !== undefined || !(error instanceof ApiError)
    || error.status !== 409 || error.code !== 'RESTOCK_PRICE_CHANGED') return null;
  const cents = error.ebayPriceCents;
  return typeof cents === 'number' && Number.isSafeInteger(cents) && cents > 0 && cents < 1_000_000_000_000
    && cents !== Math.round(Number(target.price) * 100) ? cents : null;
}

export function submitRelist(target: RestockTarget, approvedEbayPriceCents?: number) {
  return apiClient.post<RelistResult>('/listing-publish', {
    restockOffer: target,
    ...(approvedEbayPriceCents === undefined ? {} : { approvedEbayPriceCents }),
  }, { retrySession: false });
}

export async function checkRelistStatus(
  error: unknown, checkStatus: Props['checkStatus'], verification: Verification = 'idle',
) {
  if (!await checkStatus().catch(() => false)) return 'failed';
  if (verification === 'absent') return 'review';
  if (verification !== 'idle' || !(error instanceof ApiError)) return 'locked';
  if (error instanceof SessionRejected) return 'review';
  return error.status === 409 && error.code && refusedBeforeWrite.has(error.code) ? 'review' : 'locked';
}

export function canVerifyPrevious(target: RestockTarget, result: RelistResult | undefined, error: unknown) {
  return target.status === 'UNPUBLISHED' && (
    (result?.status === 'pending' && result.listingId === null)
    || (error instanceof ApiError && error.status === 409 && error.code === 'REALIGN_INTENT_IN_FLIGHT')
  );
}

// Verification never sends a relist. An expired session or an ambiguous
// verification response cannot unlock the original request.
export async function verifyPreviousRelist(target: RestockTarget): Promise<Verification> {
  if (target.status !== 'UNPUBLISHED') return 'blocked';
  try {
    const result = await apiClient.post<{ status: string; listingId: string }>(
      '/listing-publish', { restockOffer: target, verifyPrevious: true }, { retrySession: false },
    );
    return result?.status === 'verified-absent' && result.listingId === target.listingId ? 'absent' : 'blocked';
  } catch (error) {
    return error instanceof ApiError && error.status === 409 && error.code === 'RESTOCK_WAIT_FOR_VERIFICATION'
      ? 'waiting' : 'blocked';
  }
}

export function pendingRelistMessage(code: unknown): string {
  let reason = 'The relist result is unknown.';
  if (code === 'RESTOCK_PRICE_UNCONFIRMED') reason = 'ProductPipeline could not verify the price update on eBay.';
  if (code === 'RESTOCK_STOCK_UNCONFIRMED') reason = 'ProductPipeline could not verify the stock update on eBay.';
  if (code === 'RESTOCK_PUBLISH_UNCONFIRMED') reason = 'ProductPipeline could not confirm that eBay published the offer.';
  if (code === 'RESTOCK_LIVE_UNCONFIRMED') reason = 'ProductPipeline could not verify the live listing, price and quantity.';
  return reason + ' Check this SKU in Seller Hub. Do not relist it again while the result is uncertain.';
}

// The parent keys this card by all approved fields. A background refresh that
// changes any of them closes the confirmation before a different offer can run.
const RelistOffer: React.FC<Props> = ({ target, checkStatus }) => {
  const [confirmation, setConfirmation] = useState<Confirmation>(null);
  const [refresh, setRefresh] = useState<'idle' | 'checking' | 'failed'>('idle');
  const [verification, setVerification] = useState<Verification>('idle');
  const checking = useRef(false);
  const submitted = useRef(false);
  const relist = useMutation({
    retry: false,
    mutationFn: (approvedEbayPriceCents: number | undefined) => submitRelist(target, approvedEbayPriceCents),
    onSuccess: () => { void checkStatus().catch(() => false); },
  });
  const canVerify = verification !== 'absent' && canVerifyPrevious(target, relist.data, relist.error);
  const refreshStatus = async (verify: boolean) => {
    if (checking.current || (verify && !canVerify)) return;
    checking.current = true;
    try {
      let outcome = verification;
      if (verify) {
        setRefresh('idle');
        setVerification('checking');
        outcome = await verifyPreviousRelist(target);
        setVerification(outcome);
        if (outcome !== 'absent') return;
      }
      setRefresh('checking');
      const next = await checkRelistStatus(relist.error, checkStatus, outcome);
      setRefresh(next === 'failed' ? 'failed' : 'idle');
      if (next === 'review') {
        setConfirmation(null);
        submitted.current = false;
        relist.reset();
      }
    } finally {
      checking.current = false;
    }
  };
  if (relist.isError || relist.isSuccess) {
    const quote = relistPriceQuote(target, relist.error, relist.variables);
    const verified = relist.data?.status === 'verified' && typeof relist.data.listingId === 'string'
      && /^[0-9]{1,19}$/u.test(relist.data.listingId);
    return (
      <Banner
        tone={verified ? 'success' : quote !== null ? 'warning' : relist.isError ? 'critical' : 'warning'}
        title={verified ? 'Relisted on eBay' : quote !== null ? 'Review the eBay price' : 'Relist not confirmed'}
        action={{
          content: 'Check listing status', loading: refresh === 'checking',
          disabled: verification === 'checking', onAction: () => { void refreshStatus(false); },
        }}
      >
        <Text as="p">
          {verified
            ? `eBay listing ${relist.data?.listingId} is live. The catalog may take a few minutes to update.`
            : relist.error instanceof ApiError ? relist.error.message
              : pendingRelistMessage(relist.data?.status === 'pending' ? relist.data.code : undefined)}
        </Text>
        {quote !== null && refresh === 'idle' && (
          <InlineStack>
            <Button variant="primary" onClick={() => {
              if (checking.current) return;
              setConfirmation(quote);
              submitted.current = false;
              relist.reset();
            }}>
              Use Shopify price and relist
            </Button>
          </InlineStack>
        )}
        {canVerify && (
          <BlockStack gap="200">
            <Text as="p">
              {verification === 'waiting'
                ? 'Relisting is still blocked. Check Seller Hub and wait at least 10 minutes from the initial attempt before verifying.'
                : verification === 'blocked'
                  ? 'Relisting is still blocked. Check this SKU in Seller Hub.'
                  : 'After 10 minutes, verify the previous attempt without publishing. A new relist requires separate confirmation.'}
            </Text>
            <InlineStack>
              <Button
                loading={verification === 'checking'}
                disabled={refresh === 'checking'}
                onClick={() => { void refreshStatus(true); }}
              >
                Verify previous relist
              </Button>
            </InlineStack>
          </BlockStack>
        )}
        {refresh === 'failed' && (
          <Text as="p">Could not refresh the listing. Check the status again before continuing.</Text>
        )}
      </Banner>
    );
  }

  return (
    <RelistReview
      target={target}
      confirmation={confirmation}
      previouslyVerified={verification === 'absent'}
      pending={relist.isPending}
      onReview={setConfirmation}
      onConfirm={(approvedCents) => {
        if (submitted.current) return;
        submitted.current = true;
        setVerification('idle');
        relist.mutate(approvedCents);
      }}
    />
  );
};

export function RelistReview({ target, confirmation, previouslyVerified, pending, onReview, onConfirm }: {
  target: RestockTarget;
  confirmation: Confirmation;
  previouslyVerified: boolean;
  pending: boolean;
  onReview: (next: 'relist' | null) => void;
  onConfirm: (approvedCents?: number) => void;
}) {
  const confirming = confirmation !== null;
  const approvedCents = typeof confirmation === 'number' ? confirmation : undefined;
  const price = formatListingPrice({ amount: target.price, currency: 'USD' });
  const oldPrice = approvedCents === undefined ? null
    : formatListingPrice({ amount: String(approvedCents / 100), currency: 'USD' });
  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h2" variant="headingMd">
          {oldPrice ? 'Change the eBay price and relist?' : confirming ? 'Relist this item on eBay?'
            : 'Shopify has stock for a previous eBay offer'}
        </Text>
        {previouslyVerified && (
          <Text as="p">eBay confirmed this offer is still unpublished. Review the details before relisting.</Text>
        )}
        <Text as="p">
          {target.listingStatus === 'ENDED'
            ? `eBay listing ${target.listingId} ended.`
            : `eBay listing ${target.listingId} is out of stock.`}
          {' '}{target.status === 'PUBLISHED'
            ? 'ProductPipeline will restore the quantity on the existing offer.'
            : 'ProductPipeline will update the quantity and republish the existing offer.'}
        </Text>
        <Text as="p" fontWeight="semibold">
          {target.sku} · {target.quantity} available · {price} each
        </Text>
        {oldPrice && (
          <Text as="p" fontWeight="semibold">
            The eBay price will change from {oldPrice} to the Shopify price of {price} before relisting.
          </Text>
        )}
        {confirming && (
          <Text as="p">Confirm the item is available to sell. Buyers can purchase it as soon as it goes live.</Text>
        )}
        <InlineStack gap="200" align="end">
          {confirming ? (
            <>
              <Button onClick={() => onReview(null)} disabled={pending}>Cancel</Button>
              <Button variant="primary" loading={pending} onClick={() => onConfirm(approvedCents)}>
                {oldPrice ? 'Confirm price change and relist' : 'Confirm relist'}
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={() => onReview('relist')}>Relist on eBay</Button>
          )}
        </InlineStack>
      </BlockStack>
    </Card>
  );
}

export default RelistOffer;
