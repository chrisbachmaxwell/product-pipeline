import { getEbayCategorySchema } from './ebay-category-aspects.js';
import { prepareResearchedSpecifics } from './photo-research.js';
import { readCatalogProduct, type ResearchReader } from './ebay-product-research.js';
import type { ListingDraftBasis } from './listing-draft-service.js';
import type { EbayCategorySchema } from './filter-category-aspects.js';
import { mpnFromSku } from './shopify-product-content.js';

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
  basis: ListingDraftBasis, draft: { category?: string | null; title?: string | null; item_specifics?: string | null;
    savedSku?: string | null },
  saved: string | null, readSchema: SchemaReader = getEbayCategorySchema, research?: DraftResearch,
) {
  const product = basis.workspace.shopifyContent;
  const categoryId = draft.category ?? basis.source.category;
  if (basis.identity.ebayListingId || !categoryId || product === undefined) return null;
  const existing = withoutStaleSkuPart(
    draft.item_specifics ? JSON.parse(draft.item_specifics) as Record<string, string[]> : {},
    draft.savedSku ?? null, basis.identity.rawSku);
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

const fold = (value: string) => value.trim().toUpperCase().replace(/-(?:OB|DISP)$/, '');

/**
 * Incident #328. A draft belongs to the Shopify variant, so it survives a SKU
 * correction in Shopify. An MPN saved from the part before the previous SKU's
 * unit suffix is then stale and would conflict with the corrected source. Drop
 * only that exact derived value so preparation reads the current Shopify part.
 * Any other saved MPN stays in place and in review.
 */
export function withoutStaleSkuPart(existing: Record<string, string[]>, savedSku: string | null,
  currentSku: string): Record<string, string[]> {
  const previous = mpnFromSku(savedSku);
  const current = mpnFromSku(currentSku);
  if (!savedSku || savedSku === currentSku || !previous || (current && fold(current) === fold(previous))) return existing;
  const name = Object.keys(existing).find(key => key.trim().toLowerCase() === 'mpn');
  const values = name ? existing[name] : undefined;
  if (!name || !Array.isArray(values) || values.length === 0
    || !values.every(v => typeof v === 'string' && fold(v) === fold(previous))) return existing;
  const { [name]: _stale, ...rest } = existing;
  return rest;
}
