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

const NOTE_REASON = / (missing|differs|catalog differs) on (listing|inventory)$/;

/** The field note inside a publish warning, re-validated against the exact
 * grammar `publishVerificationNote` produces: at most three fixed labels,
 * fixed reasons and fixed sources. Anything else returns null so the
 * incident text can never carry an operator key or a provider value. */
export function safeSpecificsNote(reason: string): string | null {
  const match = /^Live on eBay\. Check item specifics \(([^()]{1,200})\) in Seller Hub\. Do not publish again or clear the offer\.$/
    .exec(reason);
  if (!match) return null;
  const notes = match[1]!.split(', ');
  if (notes.length > 3) return null;
  for (const note of notes) {
    const tail = NOTE_REASON.exec(note);
    if (!tail) return null;
    const label = note.slice(0, tail.index);
    if (label !== 'Other field' && photoFieldLabel(label) !== label) return null;
  }
  return notes.join(', ');
}
