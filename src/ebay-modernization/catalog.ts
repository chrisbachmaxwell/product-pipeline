/** Read-side shadow of the EBAY_US active census. Never used for a commerce decision. */
export const ACTIVE_CATALOG_QUERY = `
  query ActiveCatalog($search: SellerActiveListingSearchInput!) {
    user { userId }
    sellerListingSearch {
      activeListings(searchInput: $search) {
        __typename
        ... on SellerListings {
          pagination { nextCursor totalElements totalPages }
          listings {
            listingId
            listing {
              __typename listingId marketplace listingTerms { listingFormat }
              items { sku itemTerms { availability { quantityAvailable } } }
            }
          }
        }
      }
    }
  }`;

export type ModernCatalogRow = {
  listingId: string;
  sku: string;
  available: number | null;
  singleFixedPrice: boolean;
};

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_OBJECT');
  return value as Record<string, unknown>;
}

export function listingId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9]{1,19}$/u.test(value)) throw new Error('INVALID_LISTING_ID');
  return value;
}

export function skuText(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || /[\x00-\x1F\x7F]/u.test(value)) {
    throw new Error('INVALID_SKU');
  }
  return value;
}

export function quantity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new Error('INVALID_QUANTITY');
  }
  return value;
}

function listingRows(raw: unknown): ModernCatalogRow[] {
  const reference = record(raw);
  const id = listingId(reference.listingId);
  const listing = record(reference.listing);
  const single = listing.__typename === 'SingleSkuListing';
  if ((!single && listing.__typename !== 'VariationListing') || listing.marketplace !== 'EBAY_US'
    || listing.listingId !== id || !Array.isArray(listing.items) || !listing.items.length
    || (single && listing.items.length !== 1)) throw new Error('INCOMPLETE_LISTING');
  const format = record(listing.listingTerms).listingFormat;
  if (format !== 'FIXED_PRICE' && format !== 'AUCTION' && format !== 'CLASSIFIED_AD') throw new Error('UNKNOWN_FORMAT');

  const seen = new Set<string>();
  return listing.items.map(rawItem => {
    const item = record(rawItem);
    const sku = item.sku === null ? '' : skuText(item.sku);
    if (seen.has(sku)) throw new Error('AMBIGUOUS_ITEM');
    seen.add(sku);
    const terms = item.itemTerms === null ? null : record(item.itemTerms);
    const availability = !terms || terms.availability === null ? null : record(terms.availability);
    const available = !availability || availability.quantityAvailable === null
      ? null : quantity(availability.quantityAvailable);
    return { listingId: id, sku, available, singleFixedPrice: single && format === 'FIXED_PRICE' };
  });
}

export type CatalogRequest = {
  query: string;
  variables: { search: {
    filters: { marketplaces: string[] };
    sort: { field: string; sortOrder: string };
    pagination: { maxPageSize: number } | { pageCursor: string; pageIndex: number };
  } };
};

export async function readActiveCatalog(
  sellerId: string,
  readPage: (request: CatalogRequest) => Promise<unknown>,
): Promise<ModernCatalogRow[]> {
  if (!sellerId || sellerId.trim() !== sellerId) throw new Error('SELLER_PIN_REQUIRED');
  const ids = new Set<string>();
  const cursors = new Set<string>();
  const rows: ModernCatalogRow[] = [];
  let next: string | null = null;
  let expectedPages: number | undefined;
  let expectedCount: number | undefined;

  // Match the incumbent census budget (50 pages of 200 active listings).
  for (let index = 0; index < 50; index++) {
    const response = record(await readPage({ query: ACTIVE_CATALOG_QUERY, variables: { search: {
      filters: { marketplaces: ['EBAY_US'] }, sort: { field: 'LISTING_ID', sortOrder: 'ASC' },
      pagination: next === null ? { maxPageSize: 200 } : { pageCursor: next, pageIndex: index },
    } } }));
    if ('errors' in response) throw new Error('GRAPHQL_ERRORS');
    const data = record(response.data);
    if (record(data.user).userId !== sellerId) throw new Error('SELLER_MISMATCH');
    const active = record(record(data.sellerListingSearch).activeListings);
    if (active.__typename !== 'SellerListings' || !Array.isArray(active.listings)
      || active.listings.length > 200) throw new Error('INCOMPLETE_SEARCH');
    // eBay documents null pagination when no listings match. A null listings
    // field is ambiguous and must never become evidence of an empty catalog.
    if (index === 0 && !active.listings.length && active.pagination === null) return [];
    const pagination = record(active.pagination);
    const pages = quantity(pagination.totalPages);
    const count = quantity(pagination.totalElements);
    const totalsChanged = index > 0 && (pages !== expectedPages || count !== expectedCount);
    const invalidEmpty = count === 0 && (index > 0 || pages > 1 || active.listings.length > 0);
    if (pages > 50 || count > 10000 || totalsChanged || invalidEmpty
      || (count > 0 && (pages === 0 || active.listings.length === 0))) {
      throw new Error('INCOMPLETE_PAGINATION');
    }
    expectedPages = pages;
    expectedCount = count;
    for (const entry of active.listings) {
      const items = listingRows(entry);
      const id = items[0].listingId;
      if (ids.has(id)) throw new Error('DUPLICATE_LISTING');
      ids.add(id);
      for (const item of items) rows.push(item);
    }
    const cursor = pagination.nextCursor;
    if (cursor === null || cursor === '') {
      if (ids.size !== count || (count && index + 1 !== pages)) throw new Error('TRUNCATED_CATALOG');
      return rows;
    }
    if (typeof cursor !== 'string' || cursor.length > 4096 || cursors.has(cursor)
      || index + 1 >= pages || ids.size >= count) throw new Error('INVALID_CONTINUATION');
    cursors.add(cursor);
    next = cursor;
  }
  throw new Error('PAGE_BUDGET_EXHAUSTED');
}
