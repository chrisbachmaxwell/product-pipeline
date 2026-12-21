/** New Inventory API listings must fit both the publisher path and the 50-character SKU limit. */
export const canCreateListingSku = (sku: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/u.test(sku);
