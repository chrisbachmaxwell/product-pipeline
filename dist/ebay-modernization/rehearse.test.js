import { describe, expect, it, vi } from 'vitest';
import { ACTIVE_CATALOG_QUERY, readActiveCatalog } from './catalog.js';
import { replayCatalog, sandboxCatalog } from './rehearse.js';
import { compareCatalog, readReference } from './stock.js';
const sellerId = 'fixture-seller';
const target = { listingId: '101', sku: 'LENS', available: 12 };
const old = { ...target, model: 'trading_api', available: 15 };
function reference(rows = [old], desired = target) {
    return readReference({ environment: 'sandbox', marketplace: 'EBAY_US', sellerId, complete: true, rows, target: desired });
}
function listing(id = '101', sku = 'LENS', available = 15) {
    return { listingId: id, listing: {
            __typename: 'SingleSkuListing', listingId: id, marketplace: 'EBAY_US',
            listingTerms: { listingFormat: 'FIXED_PRICE' },
            items: [{ sku, itemTerms: { availability: { quantityAvailable: available } } }],
        } };
}
function page(listings = [listing()], total = listings.length, pages = 1, next = null) {
    return { data: { user: { userId: sellerId }, sellerListingSearch: { activeListings: {
                    __typename: 'SellerListings', listings, pagination: { totalElements: total, totalPages: pages, nextCursor: next },
                } } } };
}
async function compare(pages = [page()], baseline = reference()) {
    return compareCatalog(baseline, await replayCatalog(sellerId, pages));
}
describe('active catalog shadow', () => {
    it('follows opaque cursors, bounds the first page and keeps 501 distinct listings', async () => {
        const all = Array.from({ length: 501 }, (_, i) => listing(String(i + 1), 'SKU-' + i));
        const fetchPage = vi.fn()
            .mockResolvedValueOnce(page(all.slice(0, 200), 501, 3, 'first'))
            .mockResolvedValueOnce(page(all.slice(200, 400), 501, 3, 'second'))
            .mockResolvedValueOnce(page(all.slice(400), 501, 3));
        expect(await readActiveCatalog(sellerId, fetchPage)).toHaveLength(501);
        expect(fetchPage.mock.calls.map(([request]) => request.variables.search.pagination)).toEqual([
            { maxPageSize: 200 }, { pageCursor: 'first', pageIndex: 1 }, { pageCursor: 'second', pageIndex: 2 },
        ]);
    });
    it('pins the seller on every page and rejects partial, overlapping and truncated reads', async () => {
        await expect(replayCatalog(sellerId, [{ ...page(), errors: [{ message: 'partial data' }] }])).rejects.toThrow('GRAPHQL_ERRORS');
        const first = page([listing()], 2, 2, 'next');
        const second = page([listing('102')], 2, 2);
        await expect(replayCatalog(sellerId, [first, second])).resolves.toHaveLength(2);
        await expect(replayCatalog(sellerId, [first, page([listing()], 2, 2)])).rejects.toThrow('DUPLICATE');
        second.data.user.userId = 'another-account';
        await expect(replayCatalog(sellerId, [first, second])).rejects.toThrow('SELLER_MISMATCH');
        await expect(replayCatalog(sellerId, [page([listing()], 2, 2)])).rejects.toThrow('TRUNCATED');
        await expect(replayCatalog(sellerId, [first])).rejects.toThrow('MISSING_PAGE');
        await expect(replayCatalog(sellerId, [page(), page()])).rejects.toThrow('EXTRA_PAGE');
        await expect(replayCatalog(sellerId, [page([listing()], 3, 3, 'x'), page([listing('102')], 3, 3, 'x')]))
            .rejects.toThrow('CONTINUATION');
    });
    it('distinguishes a documented empty response from missing records and business errors', async () => {
        const empty = (listings, type = 'SellerListings') => ({
            data: { user: { userId: sellerId }, sellerListingSearch: { activeListings: { __typename: type, listings, pagination: null } } },
        });
        expect(await replayCatalog(sellerId, [empty([])])).toEqual([]);
        await expect(replayCatalog(sellerId, [empty(null)])).rejects.toThrow();
        await expect(replayCatalog(sellerId, [empty([], 'SellerListingSearchInvalidInput')])).rejects.toThrow();
        const wrongMarket = listing();
        wrongMarket.listing.marketplace = 'EBAY_CA';
        await expect(replayCatalog(sellerId, [page([wrongMarket])])).rejects.toThrow();
    });
    it('posts only the fixed read query to Sandbox, even when a stock preview follows', async () => {
        const network = vi.fn(async (_url, _init) => Response.json(page()));
        const result = compareCatalog(reference(), await sandboxCatalog(sellerId, 'fixture-token', network));
        expect(result.stock.status).toBe('preview_only');
        expect(network).toHaveBeenCalledTimes(1);
        const [url, init] = network.mock.calls[0];
        expect(url).toBe('https://graphqlapi.sandbox.ebay.com/graphql');
        expect(init?.redirect).toBe('error');
        expect(JSON.parse(String(init?.body)).query).toBe(ACTIVE_CATALOG_QUERY);
        expect(String(init?.body)).not.toContain('mutation');
    });
});
describe('quantity-only preview', () => {
    it('proposes exactly 12 available after a partially sold listing showed 15 available', async () => {
        const result = await compare();
        expect(result.differences).toEqual([]);
        expect(result.stock).toMatchObject({ status: 'preview_only', variables: {
                input: { inventory: [{ listingItemIdentifier: { listingId: '101' }, availableQuantity: 12 }] },
            } });
        if (result.stock.status !== 'preview_only')
            throw new Error('expected preview');
        expect(Object.keys(result.stock.variables.input.inventory[0]).sort()).toEqual(['availableQuantity', 'listingItemIdentifier']);
    });
    it('separates missing, unexpected, unknown and differing quantities and withholds the preview', async () => {
        const result = await compare([page([listing('101', 'LENS', 14), listing('103', 'X'), listing('104', 'Y', null)])], reference([old, { ...old, listingId: '102' }, { ...old, listingId: '104', sku: 'Y' }]));
        expect(result.differences.map(d => d.reason).sort()).toEqual(['missing', 'quantity_differs', 'quantity_unknown', 'unexpected']);
        expect(result.stock.status).toBe('catalog_differs');
    });
    it('routes zero stock and Inventory-managed targets separately and preserves no-op quantities', async () => {
        expect((await compare([page()], reference([old], { ...target, available: 0 }))).stock.status).toBe('use_sell_out_ceremony');
        expect((await compare([page()], reference([old], { ...target, available: 15 }))).stock.status).toBe('already_aligned');
        const inventory = reference([{ ...old, model: 'inventory_api' }]);
        expect((await compare([page([])], inventory)).stock.status).toBe('use_inventory_rest');
        expect((await compare([page()], inventory)).stock.status).toBe('use_inventory_rest');
    });
    it('withholds a one-listing preview for auctions, variations, blank SKUs and duplicate SKUs', async () => {
        const auction = listing();
        auction.listing.listingTerms.listingFormat = 'AUCTION';
        const variation = listing();
        variation.listing.__typename = 'VariationListing';
        variation.listing.items.push(listing('101', 'OTHER').listing.items[0]);
        const blank = { ...old, sku: '' };
        for (const result of [
            await compare([page([auction])]),
            await compare([page([variation])], reference([old, { ...old, sku: 'OTHER' }])),
            await compare([page([listing('101', null)])], reference([blank], { ...target, sku: '' })),
            await compare([page([listing(), listing('102')])], reference([old, { ...old, listingId: '102' }])),
        ])
            expect(result.stock.status).toBe('ambiguous_or_unsupported_target');
    });
    it('rejects inconsistent listing ownership, negative quantities and ambiguous baseline rows', () => {
        expect(() => reference([old, old])).toThrow();
        expect(() => reference([old, { ...old, sku: 'OTHER', model: 'inventory_api' }])).toThrow();
        expect(() => reference([old], { ...target, available: -1 })).toThrow();
    });
});
