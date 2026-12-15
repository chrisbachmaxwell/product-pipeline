/** One signed-in operator's exact approval, checked again by the standalone CLI. */
export type RestockTarget = Readonly<{
  catalogId: string;
  sku: string;
  offerId: string;
  listingId: string;
  status: 'PUBLISHED' | 'UNPUBLISHED';
  listingStatus: 'OUT_OF_STOCK' | 'ENDED';
  quantity: number;
  price: string;
}>;

export type RestockApproval = RestockTarget & Readonly<{ actorDigest: string }>;

const id = /^[0-9]{1,19}$/u;

export function parseRestockTarget(value: unknown): RestockTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { catalogId, sku, offerId, listingId, status, listingStatus, quantity, price } =
    value as Partial<RestockTarget>;
  if (typeof catalogId !== 'string'
    || !/^shopify-variant:gid:\/\/shopify\/ProductVariant\/[0-9]{1,20}$/u.test(catalogId)
    || typeof sku !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(sku)
    || typeof offerId !== 'string' || !id.test(offerId)
    || typeof listingId !== 'string' || !id.test(listingId)
    || (status !== 'UNPUBLISHED' && status !== 'PUBLISHED')
    || (listingStatus !== 'OUT_OF_STOCK' && !(status === 'UNPUBLISHED' && listingStatus === 'ENDED'))
    || typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0
    || typeof price !== 'string' || !/^[0-9]{1,10}(\.[0-9]{1,2})?$/u.test(price)
    || Number(price) <= 0) return null;
  return { catalogId, sku, offerId, listingId, status, listingStatus, quantity, price };
}
