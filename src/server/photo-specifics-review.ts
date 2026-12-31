import { getEbayCategorySchema } from './ebay-category-aspects.js';
import { prepareResearchedSpecifics } from './photo-research.js';
import { readCatalogProduct, type ResearchReader } from './ebay-product-research.js';
import type { ListingDraftBasis } from './listing-draft-service.js';
import type { EbayCategorySchema } from './filter-category-aspects.js';

export type DraftResearch = 'catalog' | ResearchReader;
export type SchemaReader = (categoryId: string) => Promise<EbayCategorySchema>;
export type SpecificsSummary = {
  modelId: string | null;
  review: string[];
  notes: string[];
  changed: boolean;
};

// Prepare before freezing a revision. At preflight and dispatch, compare
// against that immutable revision. A read must never alter a manifest.
export async function reviewNewListing(
  basis: ListingDraftBasis, draft: { category?: string | null; title?: string | null; item_specifics?: string | null },
  saved: string | null, readSchema: SchemaReader = getEbayCategorySchema, research?: DraftResearch,
) {
  const product = basis.workspace.shopifyContent;
  const categoryId = draft.category ?? basis.source.category;
  if (basis.identity.ebayListingId || !categoryId || product === undefined) return null;
  const existing = draft.item_specifics ? JSON.parse(draft.item_specifics) as Record<string, string[]> : {};
  const schema = await readSchema(categoryId).catch(() => null);
  const defaults = basis.workspace.listingDefaults;
  const result = await prepareResearchedSpecifics({
    categoryName: defaults?.categoryId === categoryId ? defaults.categoryName : null,
    categoryId, existing, sku: basis.identity.rawSku, variantSku: product?.variantSku ?? null,
    brand: product?.brand ?? null, mpn: product?.mpn ?? null, upc: product?.upc ?? null,
    imageUrls: product?.imageUrls,
    title: basis.source.title ?? '', descriptionHtml: product?.descriptionHtml ?? null, draftTitle: draft.title,
  }, schema, research === 'catalog' ? readCatalogProduct : research);
  const names = Object.keys(result.aspects).sort();
  const value = names.length ? JSON.stringify(Object.fromEntries(names.map(n => [n, result.aspects[n]]))) : null;
  const { review, notes, modelId } = result;
  if (!value && !review.length) review.push('Enter verified item specifics before publishing.');
  return { value, summary: { modelId, review, notes, changed: value !== saved } };
}
