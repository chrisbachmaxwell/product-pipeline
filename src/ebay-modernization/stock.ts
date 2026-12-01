import { listingId, quantity, record, skuText, type ModernCatalogRow } from './catalog.js';

const STOCK_MUTATION = `
  mutation PreviewedStockUpdate($input: BulkUpdateInventoryInput!) {
    bulkUpdateInventory(input: $input) {
      __typename
      ... on BulkUpdateInventorySuccess { successes { listingItemIdentifier { listingId sku } } }
    }
  }`;

type ReferenceRow = {
  listingId: string;
  sku: string;
  available: number | null;
  model: 'inventory_api' | 'trading_api';
};

export function readReference(value: unknown) {
  const data = record(value);
  if (data.environment !== 'sandbox' || data.marketplace !== 'EBAY_US' || data.complete !== true
    || typeof data.sellerId !== 'string' || !data.sellerId.trim() || data.sellerId.length > 128
    || !Array.isArray(data.rows)) throw new Error('INVALID_REFERENCE');
  const models = new Map<string, string>();
  const keys = new Set<string>();
  const rows = data.rows.map((raw): ReferenceRow => {
    const row = record(raw);
    const id = listingId(row.listingId);
    const sku = skuText(row.sku);
    if (row.model !== 'trading_api' && row.model !== 'inventory_api') throw new Error('UNKNOWN_MODEL');
    const key = rowKey({ listingId: id, sku });
    if (keys.has(key) || (models.has(id) && models.get(id) !== row.model)) throw new Error('AMBIGUOUS_REFERENCE');
    keys.add(key);
    models.set(id, row.model);
    return { listingId: id, sku, model: row.model, available: row.available === null ? null : quantity(row.available) };
  });
  const target = data.target == null ? null : record(data.target);
  return { sellerId: data.sellerId, rows, target: target && {
    listingId: listingId(target.listingId), sku: skuText(target.sku), available: quantity(target.available),
  } };
}

function rowKey(row: { listingId: string; sku: string }): string {
  return JSON.stringify([row.listingId, row.sku]);
}

export function compareCatalog(reference: ReturnType<typeof readReference>, catalog: ModernCatalogRow[]) {
  const modern = new Map(catalog.map(row => [rowKey(row), row]));
  const known = new Set(reference.rows.map(rowKey));
  const differences: {
    listingId: string; sku: string; reason: string; referenceAvailable: number | null; modernAvailable: number | null;
  }[] = [];
  for (const row of reference.rows) {
    const actual = modern.get(rowKey(row));
    // Inventory-managed rows stay on REST. GraphQL may omit them; legacy
    // membership still prevents a stock preview for a reused SKU.
    if (row.model === 'inventory_api') continue;
    let reason = '';
    if (!actual) reason = 'missing';
    else if (actual.available === null || row.available === null) reason = 'quantity_unknown';
    else if (actual.available !== row.available) reason = 'quantity_differs';
    if (reason) differences.push({
      listingId: row.listingId, sku: row.sku, reason, referenceAvailable: row.available, modernAvailable: actual?.available ?? null,
    });
  }
  for (const row of catalog) {
    if (!known.has(rowKey(row))) differences.push({
      listingId: row.listingId, sku: row.sku, reason: 'unexpected', referenceAvailable: null, modernAvailable: row.available,
    });
  }
  return {
    modernRows: catalog.length, referenceRows: reference.rows.length, differences,
    stock: previewStock(reference, modern, differences.length > 0),
  };
}

function previewStock(
  reference: ReturnType<typeof readReference>,
  modern: Map<string, ModernCatalogRow>,
  differs: boolean,
) {
  const target = reference.target;
  if (!target) return { status: 'not_requested' } as const;
  if (differs) return { status: 'catalog_differs' } as const;
  const key = rowKey(target);
  const baseline = reference.rows.find(row => rowKey(row) === key);
  if (!baseline) return { status: 'unknown_target' } as const;
  if (baseline.model === 'inventory_api') return { status: 'use_inventory_rest' } as const;
  const observed = modern.get(key);
  if (!observed?.singleFixedPrice || !target.sku.trim() || reference.rows.filter(row =>
    row.sku.trim().toLocaleLowerCase('en-US') === target.sku.trim().toLocaleLowerCase('en-US')).length !== 1) {
    return { status: 'ambiguous_or_unsupported_target' } as const;
  }
  if (!target.available) return { status: 'use_sell_out_ceremony' } as const;
  if (target.available === observed.available) return { status: 'already_aligned' } as const;
  return {
    status: 'preview_only', query: STOCK_MUTATION,
    variables: { input: { inventory: [{
      listingItemIdentifier: { listingId: target.listingId }, availableQuantity: target.available,
    }] } },
  } as const;
}
