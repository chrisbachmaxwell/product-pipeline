import { photoFieldLabel } from '../shared/publish-check.js';

/** Both publish surfaces require fresh provider evidence. A possible live
 * listing must never be retried or sent through draft residue cleanup. */
export function needsSpecificsCheck(result: Record<string, unknown> | null) {
  return result?.unresolvedCode === 'CREATE_SPECIFICS_MISMATCH'
    || result?.unresolvedCode === 'CREATE_DESCRIPTION_MISMATCH'
    || result?.unresolvedCode === 'CREATE_SPECIFICS_UNVERIFIED'
    || result?.unresolvedCode === 'CREATE_STATE_UNVERIFIED';
}

export const SPECIFICS_UNCONFIRMED = 'eBay may have published this item. Check the listing and item specifics in Seller Hub. Do not publish again or clear the offer.';

// These notes also feed the incident watchdog. Never echo an arbitrary
// provider value, draft key, or CLI error into the incident text.
export function publishVerificationNote(result: Record<string, unknown> | null): string | null {
  if (!result || typeof result.listingId !== 'string' || !/^\d{1,19}$/.test(result.listingId)) return null;
  const guidance = 'in Seller Hub. Do not publish again or clear the offer.';
  if (result.unresolvedCode === 'CREATE_DESCRIPTION_MISMATCH' && result.specificsStatus === 'verified') {
    return 'Live on eBay. Check the description ' + guidance;
  }
  if (result.unresolvedCode !== 'CREATE_SPECIFICS_MISMATCH' || result.specificsStatus !== 'mismatch') return null;
  const notes = new Set<string>();
  for (const diff of Array.isArray(result.specificsDifferences) ? result.specificsDifferences : []) {
    if (diff?.source !== 'listing' && diff?.source !== 'inventory') continue;
    const reason = diff.reason === 'missing' ? 'missing' : diff.reason === 'catalog' ? 'catalog differs' : 'differs';
    notes.add(photoFieldLabel(diff.field) + ' ' + reason + ' on ' + diff.source);
    if (notes.size >= 3) break;
  }
  return 'Live on eBay. Check item specifics ' + (notes.size ? '(' + [...notes].join(', ') + ') ' : '') + guidance;
}
