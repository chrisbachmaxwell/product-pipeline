export declare function sandboxCatalog(sellerId: string, token: string, fetchImpl?: typeof fetch): Promise<import("./catalog.js").ModernCatalogRow[]>;
export declare function replayCatalog(sellerId: string, pages: unknown): Promise<import("./catalog.js").ModernCatalogRow[]>;
