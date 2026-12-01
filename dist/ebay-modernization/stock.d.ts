import { type ModernCatalogRow } from './catalog.js';
type ReferenceRow = {
    listingId: string;
    sku: string;
    available: number | null;
    model: 'inventory_api' | 'trading_api';
};
export declare function readReference(value: unknown): {
    sellerId: string;
    rows: ReferenceRow[];
    target: {
        listingId: string;
        sku: string;
        available: number;
    } | null;
};
export declare function compareCatalog(reference: ReturnType<typeof readReference>, catalog: ModernCatalogRow[]): {
    modernRows: number;
    referenceRows: number;
    differences: {
        listingId: string;
        sku: string;
        reason: string;
        referenceAvailable: number | null;
        modernAvailable: number | null;
    }[];
    stock: {
        readonly status: "not_requested";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "catalog_differs";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "unknown_target";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "use_inventory_rest";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "ambiguous_or_unsupported_target";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "use_sell_out_ceremony";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "already_aligned";
        readonly query?: undefined;
        readonly variables?: undefined;
    } | {
        readonly status: "preview_only";
        readonly query: "\n  mutation PreviewedStockUpdate($input: BulkUpdateInventoryInput!) {\n    bulkUpdateInventory(input: $input) {\n      __typename\n      ... on BulkUpdateInventorySuccess { successes { listingItemIdentifier { listingId sku } } }\n    }\n  }";
        readonly variables: {
            readonly input: {
                readonly inventory: readonly [{
                    readonly listingItemIdentifier: {
                        readonly listingId: string;
                    };
                    readonly availableQuantity: number;
                }];
            };
        };
    };
};
export {};
