import { useEffect, useRef, useState } from 'react';
import { Banner, BlockStack, Text } from '@shopify/polaris';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PriceResyncStatus } from '../../shared/price-resync.js';
import { ApiError, apiClient, SESSION_HELP } from './useApi';

const key = ['listing-price-sync'] as const;
const scope = 'Update all linked active eBay listings to match Shopify prices. Wait for Lightspeed changes to appear in Shopify first.';

function validate(status: PriceResyncStatus) {
  if (status?.state === 'idle' || status?.state === 'disabled') return status;
  if (status?.state === 'running' && Number.isFinite(Date.parse(status.startedAtUtc))) return status;
  if (status?.state === 'unconfirmed' && Number.isFinite(Date.parse(status.completedAtUtc))) return status;
  if (status?.state === 'finished' && Number.isFinite(Date.parse(status.completedAtUtc))) {
    const r = status.report;
    if (r && [r.checked, r.updated, r.unchanged, r.remaining, r.unconfirmed, r.failed]
      .every(n => Number.isSafeInteger(n) && n >= 0)
      && r.checked === r.updated + r.unchanged + r.unconfirmed + r.failed
      && [r.updatedSkus, r.unconfirmedSkus, r.failedSkus].every(skus => Array.isArray(skus)
        && skus.length <= 10 && skus.every(sku => typeof sku === 'string' && sku.length <= 128))) return status;
  }
  throw new Error('Price sync status unavailable');
}

export const readPriceResync = () => apiClient.get<PriceResyncStatus>('/listing-price-sync').then(validate);
export const startPriceResync = () => apiClient.post<PriceResyncStatus>(
  '/listing-publish', { resyncPrices: true }, { retrySession: false },
).then(validate);

type Notice = { tone: 'info' | 'success' | 'warning' | 'critical'; title: string; lines: string[] };
export function priceNotice(status?: PriceResyncStatus, error?: Error | null): Notice | null {
  if (error) {
    const code = error instanceof ApiError ? error.status : null;
    const guidance = code === 403 || code === 401 || error.message === SESSION_HELP ? SESSION_HELP
      : code === 429 ? 'Wait a minute before checking prices again.'
      : code === 409 ? 'Price sync is disabled on this server.'
      : 'Check the sync status and verify prices in Seller Hub before trying again.';
    return { tone: 'warning', title: 'Could not confirm eBay price sync', lines: [guidance] };
  }
  if (status?.state === 'disabled') {
    return { tone: 'info', title: 'eBay price sync is disabled', lines: ['Contact your administrator to enable price updates.'] };
  }
  if (status?.state === 'running') {
    return { tone: 'info', title: 'Syncing eBay prices…', lines: [
      'Comparing all linked active listings with current Shopify prices. You can leave this page while the sync runs.',
    ] };
  }
  if (status?.state !== 'finished' && status?.state !== 'unconfirmed') return null;
  const when = new Date(status.completedAtUtc).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  if (status.state === 'unconfirmed') {
    return { tone: 'warning', title: 'eBay price sync could not be confirmed',
      lines: [`${when} · Some prices may have changed. Check Seller Hub before trying again.`] };
  }
  const r = status.report;
  const examples = (skus: string[], count: number) =>
    skus.length ? ' · ' + skus.join(', ') + (skus.length < count ? ' …' : '') : '';
  const lines = [`${when} · ${r.checked} checked · ${r.unchanged} already matched Shopify`];
  if (r.updated) lines.push(`${r.updated} updated${examples(r.updatedSkus, r.updated)}`);
  if (r.failed) lines.push(`${r.failed} failed${examples(r.failedSkus, r.failed)}`);
  if (r.unconfirmed) lines.push(`${r.unconfirmed} unconfirmed${examples(r.unconfirmedSkus, r.unconfirmed)}`);
  if (r.failed || r.unconfirmed) lines.push('Check the affected listings in Seller Hub before trying again.');
  if (r.remaining) lines.push(`${r.remaining} left to check. Run Resync eBay prices again after a minute.`);
  if (r.failed || r.unconfirmed || r.remaining) return { tone: 'warning', title: 'eBay price sync needs attention', lines };
  if (!r.checked) return { tone: 'info', title: 'No eligible eBay listings to check', lines };
  return { tone: 'success', title: r.updated ? 'eBay prices updated' : 'eBay prices already match Shopify', lines };
}

export function usePriceResync() {
  const client = useQueryClient();
  const [dismissed, setDismissed] = useState<string>();
  const query = useQuery({
    queryKey: key,
    queryFn: readPriceResync,
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
    refetchInterval: ({ state }) => state.data?.state === 'running' ? (state.error ? 15_000 : 5000) : false,
  });
  const start = useMutation({
    mutationKey: key,
    mutationFn: startPriceResync,
    networkMode: 'always',
    retry: false,
    onSuccess: async status => {
      // A slower pre-click status read must not replace a newly accepted run.
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, status);
    },
    onError: () => { void client.invalidateQueries({ queryKey: key }); },
  });
  const status = query.data;
  const running = status?.state === 'running';
  // A status read can recover a lost POST response. Keep polling that run.
  const { isError: startFailed, reset } = start;
  useEffect(() => {
    if (startFailed && running) reset();
  }, [startFailed, running, reset]);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) {
      void client.invalidateQueries({ queryKey: ['authoritative-listings-v3'] });
      void client.invalidateQueries({ queryKey: ['activity-feed'] });
    }
    wasRunning.current = running;
  }, [client, running]);
  const disabled = !status || status.state === 'disabled' || query.isError || running || start.isPending || startFailed;
  const action = {
    content: 'Resync eBay prices',
    helpText: scope,
    disabled,
    loading: running || start.isPending,
    onAction: () => {
      if (disabled || client.isMutating({ mutationKey: key })) return;
      setDismissed(undefined);
      start.mutate();
    },
  };
  const error = query.error ?? (running ? null : start.error);
  const notice = priceNotice(status, error);
  const result = status && 'completedAtUtc' in status ? status.completedAtUtc : undefined;
  const hidden = !error && (start.isPending || (result && result === dismissed));
  const banner = notice && !hidden ? (
    <Banner
      tone={notice.tone}
      title={notice.title}
      action={error ? { content: 'Check status', loading: query.isFetching, onAction: () => {
        start.reset();
        void query.refetch();
      } } : undefined}
      onDismiss={!error && result ? () => setDismissed(result) : undefined}
    >
      <BlockStack gap="100">
        {notice.lines.map(line => <Text as="p" key={line}>{line}</Text>)}
      </BlockStack>
    </Banner>
  ) : null;
  return { action, banner };
}
