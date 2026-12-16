import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { parseRestockTarget } from '../../shared/restock-offer.js';
import type { StepRunner } from '../order-import-trigger.js';
import { releasePublishLock, tryAcquirePublishLock } from '../publish-all.js';

// Only the already armed restock ceremony may run. The CLI's exact-target
// mode returns before selecting any batch rows, even on failure.
function armed(argv: readonly string[] | null): argv is readonly string[] {
  return argv !== null && /(?:^|\/)dist\/price-inventory-admin\/index\.js$/u.test(argv[0])
    && argv[1] === 'align-sweep' && argv.includes('--confirm-sweep')
    && argv.includes('--relist-on-restock') && argv.includes('--belief-store')
    && argv.includes('--field') && argv[argv.indexOf('--field') + 1] === 'quantity'
    && !argv.some(arg => arg === '--' || arg.startsWith('--restock-target'));
}

// Only known refusals from before the first write may promise that no
// relist was sent. Never pass provider text through to the operator.
const refusals: Record<string, string> = {
  RESTOCK_TARGET_CHANGED: 'Stock, price or listing details changed. Refresh Listings and review the item again.',
  RESTOCK_OFFER_UNVERIFIED: 'Check the original eBay offer, price and listing status.',
  RESTOCK_READ_FAILED: 'Could not read the eBay offer. Refresh Listings and check the offer again.',
  RESTOCK_EBAY_AUTH: 'Could not authenticate with eBay. Check the eBay connection.',
  RESTOCK_EBAY_BUSY: 'eBay is temporarily unavailable. Wait a few minutes and refresh Listings.',
  RESTOCK_EBAY_WARNING: 'eBay returned a warning. Review the offer in Seller Hub.',
  RESTOCK_OFFER_COUNT: 'Could not confirm exactly one eBay offer for this SKU. Check all offers in Seller Hub.',
  RESTOCK_OFFER_IDENTITY: 'The eBay offer could not be matched to this SKU. Check the offer and marketplace.',
  RESTOCK_OFFER_HISTORY: 'Could not verify the previous eBay listing ID. Check the listing history in Seller Hub.',
  RESTOCK_OFFER_STATUS: 'The eBay offer status could not be confirmed. Check whether the listing is already live.',
  RESTOCK_OFFER_FORMAT: 'Could not verify a fixed-price offer. Check the listing format in Seller Hub.',
  RESTOCK_OFFER_HOLD: 'Could not confirm the offer is free of holds. Check for restrictions in Seller Hub.',
  RESTOCK_PRICE_MISSING: 'Could not verify a valid USD price for the eBay offer. Check its price and currency.',
  RESTOCK_PRICE_CHANGED: 'The eBay price differs from Shopify. Review both prices before relisting.',
  RESTOCK_OFFER_STOCK: 'Could not verify eBay stock. Check the available quantity and listing status in Seller Hub.',
  REALIGN_OWNERSHIP_NOT_ESTABLISHED: 'Inventory or relisting is paused. Check sync ownership before relisting.',
  REALIGN_INTENT_IN_FLIGHT: 'An earlier relist is unconfirmed. Verify the listing on eBay before trying again.',
  RESTOCK_HELD: 'This SKU is on hold for eBay.',
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// Called only after the publish route has verified the exact Shopify session.
export async function publishRetainedOffer(input: Readonly<{
  body: { restockOffer: unknown };
  actorId: string;
  argv: readonly string[] | null;
  runStep: StepRunner;
  refreshCatalog: () => Promise<unknown>;
}>, res: Response): Promise<void> {
  const { argv, runStep, refreshCatalog, body } = input;
  const target = parseRestockTarget(body.restockOffer);
  if (!target || Object.keys(body).length !== 1
    || Object.keys(body.restockOffer as object).length !== Object.keys(target).length) {
    res.status(400).json({ error: 'The exact offer and Shopify stock are required.', code: 'RELIST_INVALID' });
    return;
  }
  if (!armed(argv)) {
    res.status(409).json({ error: 'Restocking is not enabled on this server.', code: 'RELIST_DISABLED' });
    return;
  }
  if (!tryAcquirePublishLock()) {
    res.status(409).json({ error: 'Another publish is already running.', code: 'PUBLISH_BUSY' });
    return;
  }
  try {
    const actorDigest = createHash('sha256').update(input.actorId).digest('hex');
    const { json } = await runStep([...argv, '--restock-target', JSON.stringify({ ...target, actorDigest })]);
    if (json?.status === 'denied' && typeof json.code === 'string' && Object.hasOwn(refusals, json.code)) {
      let reason = refusals[json.code];
      const cents = json.ebayPriceCents;
      if (json.code === 'RESTOCK_PRICE_CHANGED' && typeof cents === 'number'
        && Number.isSafeInteger(cents) && cents > 0 && cents < 1_000_000_000_000) {
        const ebay = usd.format(cents / 100);
        const shopify = usd.format(Number(target.price));
        reason = ebay === shopify
          ? 'The price check was inconsistent. Refresh Listings and verify both prices.'
          : `The eBay offer is ${ebay} and Shopify is ${shopify}. Review both prices before relisting.`;
      }
      res.status(409).json({ error: `No relist was sent. ${reason}`, code: json.code });
      return;
    }
    if (json?.command === 'restock-offer' && json.status === 'verified'
      && json.sku === target.sku && json.offerId === target.offerId
      && (target.status !== 'PUBLISHED' || json.listingId === target.listingId)
      && typeof json.listingId === 'string' && /^[0-9]{1,19}$/u.test(json.listingId)) {
      res.json({ status: 'verified', listingId: json.listingId });
      return;
    }
    // A child timeout or malformed response is never safe to repeat.
    res.status(202).json({ status: 'pending', listingId: null });
  } catch {
    res.status(202).json({ status: 'pending', listingId: null });
  } finally {
    releasePublishLock();
    void refreshCatalog().catch(() => undefined);
  }
}
