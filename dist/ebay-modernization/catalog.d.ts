/** Read-side shadow of the EBAY_US active census. Never used for a commerce decision. */
export declare const ACTIVE_CATALOG_QUERY = "\n  query ActiveCatalog($search: SellerActiveListingSearchInput!) {\n    user { userId }\n    sellerListingSearch {\n      activeListings(searchInput: $search) {\n        __typename\n        ... on SellerListings {\n          pagination { nextCursor totalElements totalPages }\n          listings {\n            listingId\n            listing {\n              __typename listingId marketplace listingTerms { listingFormat }\n              items { sku itemTerms { availability { quantityAvailable } } }\n            }\n          }\n        }\n      }\n    }\n  }";
export type ModernCatalogRow = {
    listingId: string;
    sku: string;
    available: number | null;
    singleFixedPrice: boolean;
};
export declare function record(value: unknown): Record<string, unknown>;
export declare function listingId(value: unknown): string;
export declare function skuText(value: unknown): string;
export declare function quantity(value: unknown): number;
export type CatalogRequest = {
    query: string;
    variables: {
        search: {
            filters: {
                marketplaces: string[];
            };
            sort: {
                field: string;
                sortOrder: string;
            };
            pagination: {
                maxPageSize: number;
            } | {
                pageCursor: string;
                pageIndex: number;
            };
        };
    };
};
export declare function readActiveCatalog(sellerId: string, readPage: (request: CatalogRequest) => Promise<unknown>): Promise<ModernCatalogRow[]>;
