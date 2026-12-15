import React, { useRef, useState } from 'react';
import { Banner, BlockStack, Button, Card, InlineStack, Text } from '@shopify/polaris';
import { useMutation } from '@tanstack/react-query';
import type { RestockTarget } from '../../shared/restock-offer.js';
import { ApiError, apiClient } from '../hooks/useApi';
import { formatListingPrice } from '../operator-ui';

type Props = { target: RestockTarget; checkStatus: () => Promise<boolean> };

// Only these preflight refusals prove that no write began. Neither a message
// suffix nor an unconfirmed request is sufficient to reopen confirmation.
const refusedBeforeWrite = new Set([
  'RESTOCK_TARGET_CHANGED', 'RESTOCK_OFFER_UNVERIFIED', 'RESTOCK_HELD',
  'RESTOCK_READ_FAILED', 'RESTOCK_EBAY_AUTH', 'RESTOCK_EBAY_BUSY', 'RESTOCK_EBAY_WARNING',
  'RESTOCK_OFFER_COUNT', 'RESTOCK_OFFER_IDENTITY', 'RESTOCK_OFFER_HISTORY',
  'RESTOCK_OFFER_STATUS', 'RESTOCK_OFFER_FORMAT', 'RESTOCK_OFFER_HOLD',
  'RESTOCK_PRICE_MISSING', 'RESTOCK_PRICE_CHANGED', 'RESTOCK_OFFER_STOCK',
]);

export async function checkRelistStatus(error: unknown, checkStatus: Props['checkStatus']) {
  if (!await checkStatus().catch(() => false)) return 'failed';
  return error instanceof ApiError && error.status === 409 && error.code && refusedBeforeWrite.has(error.code)
    ? 'review' : 'locked';
}

// The parent keys this card by all approved fields. A background refresh that
// changes any of them closes the confirmation before a different offer can run.
const RelistOffer: React.FC<Props> = ({ target, checkStatus }) => {
  const [confirming, setConfirming] = useState(false);
  const [refresh, setRefresh] = useState<'idle' | 'checking' | 'failed'>('idle');
  const submitted = useRef(false);
  const relist = useMutation({
    retry: false,
    mutationFn: () => apiClient.post<{ status: 'verified' | 'pending'; listingId: string | null }>(
      '/listing-publish', { restockOffer: target }, { retrySession: false },
    ),
    onSuccess: () => { void checkStatus().catch(() => false); },
  });
  const refreshStatus = async () => {
    if (refresh === 'checking') return;
    setRefresh('checking');
    const next = await checkRelistStatus(relist.error, checkStatus);
    setRefresh(next === 'failed' ? 'failed' : 'idle');
    if (next === 'review') {
      setConfirming(false);
      submitted.current = false;
      relist.reset();
    }
  };
  if (relist.isError || relist.isSuccess) {
    const verified = relist.data?.status === 'verified' && typeof relist.data.listingId === 'string'
      && /^[0-9]{1,19}$/u.test(relist.data.listingId);
    return (
      <Banner
        tone={verified ? 'success' : relist.isError ? 'critical' : 'warning'}
        title={verified ? 'Relisted on eBay' : 'Relist not confirmed'}
        action={{ content: 'Check listing status', loading: refresh === 'checking', onAction: refreshStatus }}
      >
        <Text as="p">
          {verified
            ? `eBay listing ${relist.data?.listingId} is live. The catalog may take a few minutes to update.`
            : relist.error?.message ?? 'Check eBay before trying again. ProductPipeline will not repeat this request.'}
        </Text>
        {refresh === 'failed' && (
          <Text as="p">Could not refresh the listing. Check the status again before continuing.</Text>
        )}
      </Banner>
    );
  }

  const price = formatListingPrice({ amount: target.price, currency: 'USD' });
  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h2" variant="headingMd">
          {confirming ? 'Relist this item on eBay?' : 'Shopify has stock for a previous eBay offer'}
        </Text>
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
        {confirming && (
          <Text as="p">Confirm the item is available to sell. Buyers can purchase it as soon as it goes live.</Text>
        )}
        <InlineStack gap="200" align="end">
          {confirming ? (
            <>
              <Button onClick={() => setConfirming(false)} disabled={relist.isPending}>Cancel</Button>
              <Button variant="primary" loading={relist.isPending} onClick={() => {
                if (submitted.current) return;
                submitted.current = true;
                relist.mutate();
              }}>
                Confirm relist
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={() => setConfirming(true)}>Relist on eBay</Button>
          )}
        </InlineStack>
      </BlockStack>
    </Card>
  );
};

export default RelistOffer;
