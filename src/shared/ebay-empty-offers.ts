/**
 * eBay returns a 404 / 25713 for getOffers when an inventory item exists but
 * has no offer. That is complete coverage (the empty set), not a failed read.
 * Keep the exception local to the per-SKU offer collection and require the
 * exact fixed response envelope so every other provider error still fails the
 * whole census closed.
 */
export function isExactEmptyOffersResponse(response: Readonly<{
  status: number;
  text: string;
}>): boolean {
  if (response.status !== 404) return false;
  try {
    const body = JSON.parse(response.text);
    if (!Array.isArray(body.errors) || body.errors.length !== 1) return false;
    const providerError = body.errors[0];
    return providerError.errorId === 25713
      && providerError.domain === 'API_INVENTORY'
      && typeof providerError.category === 'string'
      && providerError.category.toLocaleLowerCase('en-US') === 'request';
  } catch {
    return false;
  }
}
