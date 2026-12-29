/** Both publish surfaces require fresh provider evidence. A possible live
 * listing must never be retried or sent through draft residue cleanup. */
export function needsSpecificsCheck(result: Record<string, unknown> | null) {
  return result?.unresolvedCode === 'CREATE_SPECIFICS_MISMATCH'
    || result?.unresolvedCode === 'CREATE_SPECIFICS_UNVERIFIED'
    || result?.unresolvedCode === 'CREATE_STATE_UNVERIFIED';
}

export const SPECIFICS_UNCONFIRMED = 'eBay may have published this item. Check the listing and item specifics in Seller Hub. Do not publish again or clear the offer.';
