/**
 * Help article seed — upserts FAQ articles for all shipped features.
 *
 * Idempotent: uses INSERT OR IGNORE by question text.
 * The current shadow server does not run seeds at startup. Keep this source
 * aligned for the separately administered Help database.
 *
 * ## Help Documentation Rule
 * When shipping a new feature, add an article here:
 *   1. Add an entry to the `articles` array below.
 *   2. Use the appropriate category string.
 *   3. Write the answer in clear, concise language with step-by-step instructions.
 */

import type Database from 'better-sqlite3';

interface HelpArticle {
  question: string;
  answer: string;
  category: string;
  sort_order: number;
}

const articles: HelpArticle[] = [
  {
    question: 'How do I stop Publish All without removing live eBay listings?',
    category: 'eBay',
    sort_order: 45,
    answer: `Open Listings and choose Stop this run in the progress banner. Wait for the stopped message. A request already sent to eBay can finish while the app checks the result. The remaining items stay unpublished by this run. A later scheduled run can still pick up eligible products. Closing the tab does not stop the queue.`,
  },
  {
    question: 'What does waiting for an existing eBay listing check mean?',
    category: 'eBay',
    sort_order: 48,
    answer: `The app accepted your Publish all ready request while it was verifying an older listing after startup. Leave the progress banner open to watch. The batch continues on the server after the check finishes, even if you close Shopify. You can choose Stop this run to cancel the waiting batch. A message saying the batch did not start means another listing action is busy. Wait for it to finish and refresh Listings before trying again.`,
  },
  {
    question: 'Why did Publish All skip a camera accessory?',
    category: 'eBay',
    sort_order: 47,
    answer: `Open the item in Listings. Check the category and Item specifics. ProductPipeline compares the title, brand and identifiers with supported accessories and checks the values eBay accepts. A flash transmitter belongs with triggers. A mount adapter and an extension tube need different types.

If the item shows a conflicting identifier, compare the physical model label with the inventory record. Correct the source and let the catalog refresh. Check for an existing eBay listing before publishing again. A required field that remains blank needs a verified value in the draft.`,
  },
  {
    question: 'Can ProductPipeline research missing item specifics outside Shopify?',
    category: 'eBay',
    sort_order: 46,
    answer: `Yes. Open the draft in Listings and check Item specifics. The app checks reviewed manufacturer data and can search the eBay product catalog by barcode or manufacturer part. When the category, manufacturer and exact version agree, it fills supported missing hardware fields. A draft note identifies catalog additions. Publish all ready uses the same lookup. Your saved fields take priority.

If a required detail remains missing, verify the product and enter the value in the draft. Confirm the condition and contents of the used item separately. If a listing shows Live on eBay with a warning, compare the indicated fields or description with Seller Hub. Do not publish it again or clear its offer.`,
  },
  {
    question: 'Why did Publish All skip a camera or lens with a Required by eBay warning?',
    category: 'eBay',
    sort_order: 43,
    answer: `The draft check stopped before sending this listing. One warning can cover several products with the same missing fields.

1. Open the product in Listings and check the eBay category and Item specifics.
2. For cameras, check the body model, generation and type in the Shopify title. For lenses, check the focal length, mount, maximum aperture and focus type in the title or the Key Features or Specifications list. A condition report about testing the lens is insufficient.
3. Confirm any missing facts on the unit. Correct conflicting Shopify data or fill the remaining fields in the draft, save and review. Publish All checks the draft again on the next run.`,
  },
  {
    question: 'How does ProductPipeline fill and verify eBay item specifics?',
    category: 'eBay',
    sort_order: 44,
    answer: `1. In Listings, open the draft and check the SKU, category and Item specifics. ProductPipeline checks the barcode or manufacturer part and the title against reviewed model data. Multiple values appear on separate lines.
2. Review the exact unit. A USB cable alone does not establish that a charger is included. Enter verified details and save. The app keeps your entries and flags conflicting identifiers or missing required fields.
3. Publish or use Publish All. Both paths check the saved draft and the category rules. If the app cannot verify the saved specifics, check the SKU and listing in Seller Hub. Avoid relisting or clearing the offer while it may be live.

Unknown optional values stay blank. Existing live listings are unchanged.`,
  },
  {
    question: 'How do I update eBay after changing prices in Lightspeed?',
    category: 'eBay',
    sort_order: 43,
    answer: `1. Wait until Shopify shows the new prices. ProductPipeline reads prices from Shopify.
2. Open Home or Listings in ProductPipeline and select Resync eBay prices once. The check covers all eligible linked listings, even when you have a search or filter open. Any difference, including a manual change in Seller Hub, can be overwritten.
3. Review the result. Updated means eBay confirmed the price. If there are listings left to check, run the button again after a minute. For failed or unconfirmed updates, check the affected SKUs in Seller Hub first.

The check skips held items, missing or ambiguous links and products without stock. It does not publish, relist or update stock. On older eBay listings, a price drop can lower a conflicting automatic Best Offer threshold under the usual price sync rules.`,
  },
  {
    question: 'Why does a live eBay listing need a SKU check after a price change?',
    category: 'eBay',
    sort_order: 42,
    answer: `ProductPipeline matches a Shopify SKU to the eBay custom label exactly. A price update from another system can also change the SKU. A missing slash or a slash replaced by a dash can break that match.

1. Find the active item in eBay Seller Hub and verify the exact unit, including its serial number when available.
2. Compare its custom label with the SKU in Shopify and the source record in Lightspeed. Check for other products using the same label before correcting a mismatch.
3. Wait for the catalog to refresh and check that the item shows On eBay. Do not publish again, relist or clear eBay data to fix the mismatch.`,
  },
  {
    question: 'Does ProductPipeline allow offers on new eBay listings?',
    category: 'eBay',
    sort_order: 41,
    answer: `Yes. Publish and Publish all ready enable Allow offers (Best Offer) on eligible new fixed-price listings. Buyers can still pay the full listing price. ProductPipeline leaves automatic acceptance and rejection amounts unset so you can review offers in eBay.

To check a published item, open Listings, search for its SKU and look for Best offer under Content. You can also check Allow offers in eBay Seller Hub. Some categories do not support offers. Existing listings and relists that reuse an old offer keep their settings.`,
  },
  {
    question: 'How do I relist an eBay item after a canceled order?',
    category: 'eBay',
    sort_order: 40,
    answer: `Verify the cancellation or return, check Seller Hub for an active listing and confirm that Shopify shows the item as active with stock available. If the listing is already active, leave it in place. Otherwise, open Listings, choose All and search for the SKU. Select Relist, then Relist on eBay. Check the previous listing number, price and quantity before choosing Confirm relist.

If the unpublished offer still has an old price, compare the two prices shown. If the Shopify price is correct, select Use Shopify price and relist. Review the SKU, quantity and price change, then choose Confirm price change and relist. If the price is wrong, cancel. ProductPipeline checks the new price on the existing offer before publishing.

ProductPipeline restores stock on a published offer or republishes the verified previous offer. Wait for the active listing confirmation. If the result is uncertain, check eBay Seller Hub for the SKU before taking further action.

If the offer is still unpublished and the last attempt is unconfirmed, wait at least 10 minutes after it finished. Select Verify previous relist. This only checks the offer. If the check succeeds, review the details and confirm the relist separately. If it stays blocked, leave the original offer in place for review.

If ProductPipeline confirms it sent no relist, correct the reported issue and use Check listing status to review again. If you relist directly through Seller Hub, first confirm there is no active listing. Keep the exact Shopify SKU as the custom label. Check Listings after the catalog refresh and avoid publishing a second time. A different item number can match the same SKU. Conflicting offers need review.

If the action is missing, check for a no-ebay tag, duplicate SKUs or conflicting listings. A new listing is appropriate only when eBay has no existing listing or offer for the item. Clear leftover eBay data is for failed new publishes. It cannot restore a previous sale.`,
  },
  // ─────────────────────────────────────────────
  // Getting Started
  // ─────────────────────────────────────────────
  {
    question: 'What is ProductPipeline?',
    category: 'Getting Started',
    sort_order: 1,
    answer: `ProductPipeline is being rebuilt as a simple, operator-safe replacement for Shopify Marketplace Connect's Used Camera Gear eBay integration.

**Current phase:** ProductPipeline is a provider-read-only shadow. Marketplace Connect remains the production owner for eBay-to-Shopify order import, price, and inventory. Listings can preview and save a bounded **local draft**, but ProductPipeline cannot publish, sync, import, update, or delete external commerce data in this phase.

Use ProductPipeline to review the current ownership policy, local listing/order evidence, exceptions, and offline reconciliation results. AI enrichment, automated image processing, pipeline execution, chat actions, and unsafe bulk-sync controls are legacy scope and are not part of the migration target.

Source, deployment, and live proof are separate: a healthy local screen or consistent local snapshot does not prove Shopify/eBay parity or authorize a cutover.`,
  },
  {
    question: 'Why are ProductPipeline write actions quarantined?',
    category: 'Getting Started',
    sort_order: 0,
    answer: `Marketplace Connect is still the accepted production writer for eBay-to-Shopify orders, price, and inventory. ProductPipeline is therefore hard-coded to **shadow read-only** until a separately approved responsibility cutover.

**What operators should see:**
- Overview, Listings, Orders, Reconciliation, and Settings identify the incumbent owner and shadow status.
- Exact \`POST /api/listing-draft\` may append a local draft after verified Shopify-session authentication. Every other non-read API request is denied with a writer-quarantined response.
- The scheduler and cloud watcher are not mounted.
- Shopify/eBay webhooks dispatch no work and persist no receipt payload. Verified Shopify receipts produce only a sanitized process log; eBay receipts receive a static no-op acknowledgement.
- Historical eBay orders are never eligible for Shopify creation; the cutover watermark is unset.

**Safe commands:**
\`\`\`sh
npm run cli -- status
npm run operator -- preflight --config config/operator-shadow.example.json
npm run operator -- ownership --config config/operator-shadow.example.json
npm run operator -- reconcile --config config/operator-shadow.example.json --snapshot .local/operator-reconciliation/snapshot.json
npm run operator -- audit verify --file .local/operator-audit/operator-cli.jsonl
\`\`\`

The operator CLI accepts strict, redacted, local snapshots and appends digest/count/decision evidence to a local hash-chained audit. It has no remote client or application-database adapter, performs zero external writes, and never proves live parity.

Saving a local draft does not apply, approve, publish, or contact a provider. Do not disable Marketplace Connect, create a cutover watermark, import an order, or try to bypass the quarantine. Those steps require separate review, evidence, and explicit authorization.`,
  },
  {
    question: 'How do I get started?',
    category: 'Getting Started',
    sort_order: 3,
    answer: `Start in observation-only mode; do not connect credentials, enable a writer, or use a real order/listing as a test.

1. Open **Overview** and confirm Marketplace Connect remains the price, inventory, and order owner while ProductPipeline's provider writers are quarantined.
2. Review **Listings** and open an item to compare its Shopify/eBay mapping. You may preview and save a local draft where enabled; nothing is sent to either provider.
3. Open **Reconciliation** to review local-ledger exceptions and proof limits. A clean local result is not Shopify/eBay parity.
4. Open **Settings** to confirm the watermark is missing and external writes/historical backfill are denied. Stale legacy toggles do not override the policy.
5. For repository-local verification, run \`npm run cli -- status\` and the operator CLI commands in the quarantine help article.

Any live read connection, sandbox action, canary, ownership transfer, Marketplace Connect change, or external write requires its own scoped authorization and evidence.`,
  },
  {
    question: 'How do I capture Shopify or eBay read-only source evidence?',
    category: 'Getting Started',
    sort_order: 2,
    answer: `Use the separate evidence-capture CLI only from a reviewed checkout whose collector paths are clean. It can collect one bounded Shopify or eBay source snapshot; it cannot sync, import, publish, refresh OAuth, establish a watermark, or transfer ownership.

1. Copy \`config/evidence-capture.example.json\` to the ignored \`config/evidence-capture.json\` and replace every invalid placeholder with exact reviewed nonsecret identity/build/public-key values.
2. Supply the required ephemeral read authority and signing key through the documented environment variables. Never place authority values in the repository or command line.
3. Run \`npm run evidence-capture -- preflight --repo-root . --json\`. This performs no network request and prints an exact scope digest.
4. Run one \`collect\` command for \`shopify\` or \`ebay\`, repeating that scope digest and a canonical recent half-open order window no longer than seven days.
5. Run \`verify\` with the exact returned path below \`.local/evidence-capture/\`.

A valid artifact proves signature/schema integrity and the bounded source observations it contains. It does not prove complete eBay listing coverage, Marketplace Connect parity, canary readiness, or cutover readiness. No production write or historical order backfill is ever allowed by this tool. See \`docs/AUTHORITATIVE_READ_CAPTURE.md\` for the exact authority, command, and proof boundaries.`,
  },

  // ─────────────────────────────────────────────
  // Products / Review Queue
  // ─────────────────────────────────────────────
  {
    question: 'How do I review and approve products?',
    category: 'Products',
    sort_order: 1,
    answer: `The Review Queue shows products that have been processed by the pipeline but not yet listed on eBay. Staff review them here before they go live.

**Workflow:**
1. Go to **Products → Review Queue**. Products waiting for review appear here with their AI-generated description and processed images.
2. Read the draft description. Edit it directly if anything needs tweaking.
3. Scroll through the product photos. Reorder them if needed (first photo becomes the eBay hero image).
4. Check the eBay category and condition description. Adjust if needed.
5. Click **Approve & List** to publish immediately to eBay, or **Approve** to mark as ready without listing yet.
6. Click **Reject** to send the product back for re-processing or to skip it entirely.

Products in the queue stay there until explicitly approved or rejected. You can filter by status, date, or product type using the toolbar at the top of the queue.`,
  },
  {
    question: 'How do I reorder product photos?',
    category: 'Products',
    sort_order: 2,
    answer: `You can drag and drop photos into any order in the Review Queue and the Photo Editor. The first photo in the list becomes the **hero image** — it's the main image displayed on the eBay listing.

**How to reorder:**
1. Open a product in the **Review Queue** or **Photo Editor**.
2. Hover over any photo thumbnail — a drag handle (⠿) appears in the top-left corner.
3. Click and hold the handle, then drag the photo to its new position.
4. Release to drop it. The order updates immediately.
5. Click **Save** (or **Approve & List**) to persist the new order.

**Tips:**
- Put your sharpest, most flattering shot first — eBay shows this as the primary listing image in search results.
- eBay allows up to 12 photos. If you have more, the extras are trimmed automatically.
- You can also reorder photos in the **Bulk Edit** view if you're working on multiple products at once.`,
  },
  {
    question: 'How do I bulk edit photos?',
    category: 'Products',
    sort_order: 3,
    answer: `Bulk photo editing lets you select multiple photos across a product and apply the same transformation to all of them at once — useful for fixing rotation on a batch of images or resizing consistently.

**How to bulk edit:**
1. Open a product in the **Photo Editor**.
2. Click the **Select** button (top toolbar) to enter selection mode. Checkboxes appear on each photo.
3. Click the photos you want to edit. Use **Select All** to grab everything.
4. With photos selected, use the action bar that appears at the bottom:
   - **Rotate Left / Right** — rotates all selected photos 90°
   - **Resize** — applies the same scale percentage to all selected photos
   - **Reset** — reverts selected photos to their original state
5. Click **Apply** to commit the changes.
6. Click **Save** to write the updated images back to the product.

Bulk edits are non-destructive until you hit Save — you can undo individual steps with Ctrl+Z (or ⌘Z on Mac) before saving.`,
  },
  {
    question: 'How does the photo editor work?',
    category: 'Products',
    sort_order: 4,
    answer: `The Photo Editor lets you fine-tune individual product images — rotating, scaling, and repositioning the product against its background — before the image is sent to eBay.

**Opening the editor:**
Click the pencil icon on any photo thumbnail in the Review Queue or Product detail page.

**Editor controls:**
- **Rotate** — Use the rotation wheel or type a degree value. 90° increments have shortcut buttons.
- **Scale** — Drag the scale slider or type a percentage. Scales the product relative to the background canvas.
- **Reposition** — Click and drag the product to move it within the frame. Useful for centering off-center shots.
- **Background** — Choose a background color or template (white, gray, custom branded). Applies via PhotoRoom.
- **Reset** — Reverts all edits on the current photo to the original processed version.

**Saving:**
Click **Save Photo** to apply your edits to this photo only, or **Save All** to apply and return to the product view. Changes sync to the product draft and will be used when the product is listed on eBay.`,
  },
  {
    question: 'How do I trigger the image processing pipeline?',
    category: 'Products',
    sort_order: 5,
    answer: `Image processing runs the product photos through PhotoRoom to remove backgrounds, crop, and enhance them for eBay listings.

**Automatic processing (recommended):**
Enable **Auto-Images** in **Settings → Pipeline**. When turned on, every product that enters the pipeline automatically has its images processed before reaching the Review Queue — no manual action needed.

**Manual trigger:**
1. Open a product from the **Review Queue** or **Products** list.
2. Click the **Process Images** button (pipeline icon) in the product toolbar.
3. A progress indicator shows each image as it's sent to PhotoRoom and returned.
4. Processed images appear in the photo grid immediately. Review and approve when ready.

**Re-processing:**
If an image comes back looking wrong (bad crop, color bleed), click **Reprocess** on that specific image to try again. You can also edit processing parameters in the photo editor before re-running.

**Status:**
Check **Pipeline → Images** for a full queue of pending, processing, and completed images across all products.`,
  },

  // ─────────────────────────────────────────────
  // eBay
  // ─────────────────────────────────────────────
  {
    question: 'How do I use Listings?',
    category: 'eBay',
    sort_order: 0,
    answer: `Open **Listings** to see the live Shopify and eBay catalog.

- **Active** means one current eBay listing matches the exact SKU.
- **Not listed** means no listing, inventory item, or offer matches that SKU.
- **Needs attention** means the mapping is missing, ambiguous, or inconsistent.
- **Unknown** means the latest complete refresh is too old or unavailable.

The catalog refreshes automatically. Open a row to see its mapping, listing fields, management model, and ownership by responsibility. Select **Edit** to prepare and preview a local draft for supported fields, then **Save draft**. Saving a draft keeps the changes in ProductPipeline. Publishing is a separate action.`,
  },
  {
    question: 'How do I verify an unconfirmed eBay publish?',
    category: 'eBay',
    sort_order: 18,
    answer: `If a previous publish is still unconfirmed, allow an hour for eBay to update. Do not create a second listing in Seller Hub.

1. In **Listings**, choose **Publish all ready**. Review the SKUs under **Verify previous eBay attempts?**
2. Choose **Verify & publish all ready** only if you want to publish the entire ready batch. **Cancel** leaves the batch untouched.
3. ProductPipeline checks each previous attempt twice, 30 seconds apart. Both checks must find no listing, offer or inventory record before ProductPipeline can close the previous attempt as missing and prepare a fresh draft.
4. Check the results. Only a verified eBay listing counts as published. If a row is skipped, read its reason before trying again.

A scheduled check can mention a sold SKU while checking old eBay data. The banner labels these checks separately. Manual publishing processes the ready queue only.`,
  },
  {
    question: 'What does Save draft change?',
    category: 'eBay',
    sort_order: 1,
    answer: `**Save draft** appends one local ProductPipeline revision for the item. It can store supported listing, content, image, policy, and location overrides after a preview.

It does not contact Shopify, eBay, Marketplace Connect, or Lightspeed. It cannot apply, approve, publish, change price or quantity, import an order, or transfer ownership. If the observed listing or latest local revision changed while you were editing, reopen the item before saving again.`,
  },
  {
    question: 'How do I list a product on eBay?',
    category: 'eBay',
    sort_order: 1,
    answer: `Publishing from the Shopify app remains unavailable: **Save draft** is local-only and never contacts eBay. An operator can publish one clean not-listed SKU through the isolated Railway listing-lifecycle ceremony after the Marketplace Connect single-writer gate and ProductPipeline ownership are recorded.

The operator first saves and reviews an exact draft revision, including canonical item-specifics JSON required by the selected eBay category, then runs a read-only preflight. For Used Camera Gear's branded description, preflight, dispatch, and any later reconcile must all include \`--description-template ucg-branded-v2\`; the rendered HTML is bound into the approved manifest digest and verified against eBay's raw HTML after publishing. Each dispatch requires the exact catalog row, SKU, revision digest, preflight manifest digest, and ceremony-state database path. Nothing runs automatically on deploy, and unsupported templates or changed targets fail closed. See \`docs/LISTING_LIFECYCLE_DISPATCH.md\` for the operator commands and recovery rules.`,
  },
  {
    question: 'Which fulfillment policy does a new eBay listing use?',
    category: 'eBay',
    sort_order: 2,
    answer: `ProductPipeline selects the fulfillment policy from the Shopify price it sends to eBay. A price of $100 USD or less uses policy \`297085894011\`. A price over $100 USD uses policy \`300881104011\`. This applies to both Publish and Publish All.`,
  },
  {
    question: 'How do I use the branded template when creating an eBay listing?',
    category: 'eBay',
    sort_order: 2,
    answer: `The branded description is an opt-in part of the isolated one-item listing-create ceremony; it is not an in-app Publish button and does not run automatically.

1. Save and review the exact local draft revision for a clean not-listed SKU.
2. Include \`--description-template ucg-branded-v2\` in the read-only create preflight and review the returned manifest digest and template status.
3. Include the same template flag in the separately approved dispatch with that exact manifest digest.
4. If recovery verification is needed, include the same flag on \`reconcile --action create\`.

The rendered HTML is deterministic and is sent intact as the offer listing description. eBay's Inventory product description has a smaller 4,000-character limit, so it receives the exact approved pre-template description instead; ProductPipeline never truncates either value. The manifest binds both descriptions, reviewed item specifics, and the fixed GTC duration, and fresh eBay raw HTML must exactly match the full branded offer description. The optional condition description may clarify only physical condition; use **Omit optional field** for test instructions or unrelated text. If eBay rejects a write, the CLI may show only the fixed HTTP family/status and at most five validated numeric eBay error IDs; it never shows provider messages, parameters, response bodies, URLs, or tokens. A first-PUT 5xx or lost/ambiguous response stays unresolved for later reconciliation even when eBay initially appears unchanged; it is never automatically retried. A completed intent also stays closed after diagnostic code changes: another create requires an actual reviewed desired-state or serializer correction, not an identical draft re-save or manifest-version bump used only to retry. Omitting or changing the template flag derives a different desired state and cannot authorize the templated intent. Unsupported versions, changed targets, missing raw HTML, or altered markup fail closed.`,
  },
  {
    question: 'How do I change the eBay category?',
    category: 'eBay',
    sort_order: 2,
    answer: `Open the item from **Listings**, select **Edit**, enter a positive eBay category ID, and preview the difference. Select **Save draft** to append a versioned local draft.

Saving does not change eBay. Apply, approval, and publishing are not available in this release.`,
  },
  {
    question: 'What are condition descriptions?',
    category: 'eBay',
    sort_order: 3,
    answer: `A condition description explains the condition of one item. Open the item from **Listings** to see the current eBay condition and description.

Select **Edit** to draft a condition ID or condition description, preview the difference, and select **Save draft**. A condition description is optional and may clarify only the item's physical condition. Use **Omit optional field** to explicitly remove a prior proposal; **Use current value** restores inheritance. The saved value remains local; eBay is not changed and no approval or publish action is available.`,
  },
  {
    question: 'How do I list a genuinely new product as New on eBay?',
    category: 'eBay',
    sort_order: 3,
    answer: `Add the Shopify product tag \`condition-new\` before publishing.

1. Open the product in Shopify and confirm it is genuinely new and unused.
2. Add the exact product tag \`condition-new\` and save the product.
3. Open ProductPipeline **Listings** after the catalog refresh and review the item.
4. ProductPipeline will default its eBay condition to **1000 — New**. It intentionally leaves the optional condition note empty so it does not invent packaging or seal claims.
5. Publish through the normal **Publish all ready** or exact-item ceremony. Every existing readiness, draft, approval, dispatch, and reconciliation check still applies.

Do not use \`condition-new\` for open-box, new-old-stock, refurbished, or used products. A **FOR PARTS** title remains the higher-priority safety signal and will not be listed as New.`,
  },
  {
    question: 'How does a saved draft reach eBay?',
    category: 'eBay',
    sort_order: 5,
    answer: `Saving a draft in the Listings workspace never changes eBay. Taking one approved draft revision live is a separate operator ceremony that runs outside this app, through the isolated \`listing-revise-admin\` command-line tool.

The operator first runs a preflight that prints exactly which fields would change and a manifest digest, then dispatches by naming the exact SKU, listing, offer, draft revision, and that manifest digest in one command — a one-action, exact-target approval. Every dispatch is recorded durably with idempotency (the same manifest can never dispatch twice), and the tool immediately re-reads the live listing to verify the result.

This applies only to Inventory-managed listings, and only to content fields (title, description, images, category, condition description, policies, location). **Price and quantity are never changed** — Marketplace Connect remains their owner — and there is no bulk action, automatic retry, or in-app Publish button.`,
  },
  {
    question: 'How does the eBay Sandbox listing canary work?',
    category: 'eBay',
    sort_order: 6,
    answer: `The Sandbox canary is an operator-only command-line test for one exact Shopify product, variant, and SKU. It cannot run from the web app or on deploy, and its compiled network adapter can contact only eBay Sandbox hosts.

1. Prepare a private mode-0600 manifest outside the repository. It must describe a quantity-one, USD $1.00 listing clearly marked **PRODUCT PIPELINE SANDBOX TEST - DO NOT BUY**.
2. Supply a short-lived Sandbox credential packet through the approved stdin broker. Never put a token or private seller ID in a command, environment variable, file, log, or support message.
3. Initialize a separate durable Sandbox state database, then run the read-only preflight with exact product GID, variant GID, SKU, and Shopify evidence digest.
4. Review the manifest digest and action digest, then pass both to the separate approval command. The action digest binds the create action, Shopify target, evidence, and manifest. Approval records a short-lived exact-target grant and performs no provider write. Dispatch must receive the same action digest and can only consume that grant; it cannot issue one. An expired unused grant can be replaced for the same intent, but any attempted intent can never be reapproved.
5. Prepare cleanup with the returned offer/listing IDs, then run its separate approval command. Cleanup requires durable proof that this state database reconciled the exact create first. Cleanup dispatch consumes that second approval and verifies the exact remote state before withdrawing the offer and deleting its Inventory artifacts; eBay's ended Trading history remains.
6. If create has an unknown result, stop and run zero-write \`recover-create\`. It can discover response-lost IDs and reconcile only a fully exact published result; it otherwise names the exact partial stage without writing. Never rerun create.
7. Exact leftover item/offer residue is removed only through the separately preflighted and approved recovery-cleanup ceremony bound to the original job, attempt, intent, and approval-evidence digest. The same recovery lane handles partial cleanup, and any unknown recovery result is reconciled without blind retries. Every reconcile denies a digest that differs from the evidence consumed by its reserved job.

Shipping or deploying this CLI performs no provider action. See \`docs/SANDBOX_LISTING_CANARY.md\` for the complete manifest, credential, commands, and proof boundaries.`,
  },
  {
    question: 'Where can I see the shipping method an eBay buyer selected?',
    category: 'eBay',
    sort_order: 44,
    answer: `Open the order in Shopify. The shipping line shows the method sent to ShipStation and the charge after discounts. For example, FedEx 2Day appears as 2 Day Air. Look under Additional details for the original eBay shipping service.

Free services outside the ShipStation rules appear only in Additional details. If Shopify only shows eBay shipping or the service is missing, check the order in eBay Seller Hub before buying a label. Expedited Shipping alone does not promise two-day delivery.

Orders imported before this update keep their original shipping details. Never reimport an order to change the label.`,
  },
  {
    question: 'Which eBay shipping methods trigger our ShipStation rules?',
    category: 'eBay',
    sort_order: 45,
    answer: `For new eBay orders, check the shipping line in Shopify. ProductPipeline uses these exact names, including capitalization, even when the shipping charge is zero.

• 2 Day Air covers UPS 2nd Day Air, FedEx 2Day and explicit two-day services.
• 3 Day Ground covers ordinary UPS Ground, UPS 3 Day Select, FedEx Express Saver and explicit three-day services. Ordinary UPS Ground transit times can vary.
• next day air covers UPS Next Day Air, FedEx overnight and explicit one-day or overnight services.

Look under Additional details for the original service, including any morning delivery requirement. In ShipStation, check the requested service and the selected label before printing. Standard or Expedited alone does not specify a speed.`,
  },
  {
    question: 'How do I verify a newly imported eBay payment?',
    category: 'eBay',
    sort_order: 4,
    answer: `When eBay reports a new order as paid, ProductPipeline records the external sale when it creates the Shopify order. eBay has already collected the payment.

1. Match the eBay order ID in Shopify to Seller Hub.
2. Compare net merchandise and buyer-paid shipping. Marketplace taxes can make the eBay buyer total higher.
3. Check for one successful eBay sale and a zero outstanding balance in Shopify. If a Paid order shows zero received, check the original sale in eBay and Lightspeed before making any adjustment. Never collect again or reimport the order.`,
  },
  {
    question: 'How does eBay order sync work?',
    category: 'eBay',
    sort_order: 4,
    answer: `eBay-to-Shopify order sync is **not active in ProductPipeline's current migration phase**. Marketplace Connect remains the sole production importer.

ProductPipeline's legacy importer remains in source for historical analysis, but it cannot be triggered: order-related non-read API calls are denied, the scheduler is not mounted, eBay webhooks dispatch no order work, the legacy CLI has no order command, the sync service denies at entry, and Shopify order creation independently fails closed.

**Non-negotiable order rules:**
- Never import or backfill historical eBay orders.
- Never create a Shopify order while the cutover watermark is unset.
- Never let ProductPipeline and Marketplace Connect create orders concurrently.
- A local order row or clean offline reconciliation is not live eligibility or parity evidence.

ProductPipeline had a 2026-02-11 incident in which historical eBay orders were imported into Shopify and cascaded to Lightspeed, creating duplicates alongside the incumbent integration. A future order importer therefore requires an explicit immutable UTC watermark, durable marketplace/account/order idempotency, one-writer proof, approval, audit, remote reconciliation, canary evidence, and rollback before a separately authorized cutover.

Operators should review **Orders** and **Reconciliation** only; there is no approved sync or import action in this phase.`,
  },

  // ─────────────────────────────────────────────
  // Pipeline
  // ─────────────────────────────────────────────
  {
    question: 'What is the automated pipeline?',
    category: 'Pipeline',
    sort_order: 1,
    answer: `The automated pipeline is the end-to-end flow that takes a product from StyleShoots (the photo capture system) all the way to a live eBay listing with minimal human intervention.

**Full flow:**
1. **StyleShoots → Shopify**: A product is photographed and the images are uploaded. A Shopify product draft is created with the photos and basic metadata (title, SKU, condition grade).
2. **AI Enrichment**: The pipeline picks up the new Shopify product and sends it to GPT. GPT generates an eBay-optimized title (≤80 characters) and a compelling description based on the product data and Pictureline condition grade.
3. **Image Processing**: Product photos are sent to PhotoRoom for background removal, cropping, and enhancement. Processed images replace the raw photos on the product.
4. **Review Queue**: The enriched, image-processed product lands in the Review Queue for a staff member to review. They verify the AI description, adjust photos if needed, and approve.
5. **eBay Listing**: On approval, the product is listed on eBay using the configured field mappings. The eBay listing ID is stored for future sync operations.

**Monitoring:** Track all pipeline jobs at **Pipeline → Overview**. Each job shows its current stage, timestamps, and any errors.`,
  },
  {
    question: 'How do AI descriptions work?',
    category: 'Pipeline',
    sort_order: 2,
    answer: `AI descriptions are generated by GPT (OpenAI) during the pipeline enrichment stage. They produce eBay-ready titles and body descriptions from your product data.

**What GPT uses as input:**
- Product title from Shopify
- Shopify product type and vendor
- Condition grade from Pictureline (e.g. "Excellent", "Good", "Fair")
- Existing Shopify description (if any)
- The configured description prompt from Settings

**What GPT generates:**
- **Title**: An eBay-optimized title up to 80 characters. Includes brand, model, and key specs. Written for search discoverability.
- **Description**: A multi-paragraph HTML description suitable for the eBay listing body. Covers product highlights, condition details, and what's included.

**Reviewing and editing:**
AI descriptions land in the **Review Queue** and are fully editable. Staff should read every description before approving — AI occasionally hallucinates specs or misidentifies a model. Edit in the text field directly before approving.

**Customizing the prompt:**
Go to **Settings → Pipeline → Description Prompt** to edit the system prompt sent to GPT. You can tune the tone, structure, required sections, or add brand-specific instructions.

**Enabling/disabling:**
Toggle **Auto-Descriptions** in **Settings → Pipeline**. When off, products skip AI enrichment and land in the Review Queue with their original Shopify description.`,
  },
  {
    question: 'What are pipeline settings?',
    category: 'Pipeline',
    sort_order: 3,
    answer: `Pipeline settings control which automatic stages run when a new product enters the pipeline. Find them at **Settings → Pipeline**.

**Auto-Descriptions**
Toggle: on/off. When enabled, new products are automatically sent to GPT for title and description generation before they reach the Review Queue. When disabled, products arrive with their original Shopify content.

**Auto-Images**
Toggle: on/off. When enabled, product photos are automatically sent to PhotoRoom for background removal and enhancement. When disabled, raw photos from Shopify are used as-is.

**Description Prompt**
A text field containing the system prompt sent to GPT for description generation. Edit this to change the tone, format, required sections, or any brand-specific instructions. Leave blank to use the built-in default prompt.

**PhotoRoom Template ID**
Optional. Enter a PhotoRoom template ID to apply a specific background or framing to processed images. Leave blank to use the default white background.

**Tips:**
- Enable both Auto-Descriptions and Auto-Images for a fully hands-off pipeline.
- Disable either toggle temporarily if you're troubleshooting AI or image quality issues.
- The description prompt is the biggest lever for improving AI output quality — iterate on it.`,
  },

  // ─────────────────────────────────────────────
  // Settings
  // ─────────────────────────────────────────────
  {
    question: 'How do I connect Shopify?',
    category: 'Settings',
    sort_order: 1,
    answer: `Shopify is preconfigured for the Used Camera Gear store. This release has no token paste box or user-facing connection control.

ProductPipeline verifies the exact store and app with four read-only scopes: products, inventory, orders, and fulfillments. Marketplace Connect remains the production writer for price, inventory, and eBay-to-Shopify orders. If Shopify access is unavailable, stop and contact an authorized operator; never paste a token or secret into the app, Help, or a support message.`,
  },
  {
    question: 'How do I connect eBay?',
    category: 'Settings',
    sort_order: 2,
    answer: `The eBay read connection is preconfigured. Listings verifies the expected Production seller before every completed catalog check and shows **Unavailable** if authorization fails. There is no token display, paste box, or connection control in this release. Never paste an eBay token into Help or support messages.`,
  },
  {
    question: 'How do I edit condition descriptions?',
    category: 'Settings',
    sort_order: 3,
    answer: `Open an item from **Listings**, select **Edit**, and enter the proposed physical-condition description. Use **Omit optional field** to explicitly remove it or **Use current value** to inherit the current value. Preview the difference, then select **Save draft**.

The value is append-only local draft state. It does not update eBay, and this release has no Apply, Approve, or Publish action.`,
  },
  {
    question: 'How do I vote on feature requests?',
    category: 'Settings',
    sort_order: 5,
    answer: `Feature Requests are a shared wishlist for ProductPipeline improvements. You can upvote requests to help prioritize what gets built next.

**How to vote:**
1. Go to **Settings & Analytics → Feature Requests**.
2. Find a request you support.
3. Click **Vote**. Your vote is counted immediately and the vote total updates.
4. You can only vote once per request from a browser.

**Tips:**
- Add context in the description when you submit your own request — clear use cases get prioritized faster.
- Sort requests by status to see what's planned or in progress.`,
  },
  {
    question: 'Can I rotate Shopify credentials in ProductPipeline?',
    category: 'Settings',
    sort_order: 4,
    answer: `No. Credential rotation is intentionally absent from the app. An authorized operator must use the separate reviewed maintenance procedure; it cannot publish or change commerce data. Do not retry a failed rotation or paste credentials into ProductPipeline.`,
  },
  {
    question: 'Can ProductPipeline repair Shopify database permissions?',
    category: 'Settings',
    sort_order: 6,
    answer: `No repair control is exposed in the app. An authorized operator may use the separate reviewed, fixed-purpose maintenance procedure only after the read-only diagnostic identifies the exact permission gate.

That procedure can invoke exactly one descriptor-bound file-mode change to \`0600\`. It has no automatic rollback, restore, or second permission-write path and cannot edit database content, read or rotate a token, contact Shopify, or change any product, listing, order, price, or inventory state. If its outcome is interrupted or uncertain, stop: run the documented option-free read-only diagnostic, health check, and expected DB-backed app read, and never retry the repair blindly. Never use a generic \`chmod\` command or paste credentials into ProductPipeline.`,
  },
  {
    question: 'How is the production migration store upgraded?',
    category: 'Settings',
    sort_order: 7,
    answer: `The migration store is never upgraded by an app deploy, web request, scheduler, or worker. An authorized operator runs the standalone \`migration-admin\` ceremony on the Railway production service.

1. Stop all migration ceremonies and take a verified off-volume backup of the migration database.
2. Run the read-only \`verify\` command with \`config/migration-state.production.json\`.
3. Run exactly one \`upgrade\` command with a fresh canonical UTC instant and the exact reviewed scope digest.
4. Run \`verify\` again and stop unless the current schema and audit chain are valid.

The upgrade changes only the dedicated local migration-state schema. It has no provider client and cannot change Shopify, eBay, Marketplace Connect, Lightspeed, listings, prices, inventory, orders, or fulfillment. Never bypass a schema mismatch, skip the backup, or restore a pre-cutover backup after real order imports begin. See \`docs/MIGRATION_ADMIN.md\` for the exact commands.`,
  },
  {
    question: 'How are ProductPipeline control-state backups tested?',
    category: 'Settings',
    sort_order: 8,
    answer: `Backups are created only by the standalone control-state backup CLI. It snapshots the app database, listing-control store, migration store, and shadow reports to a pre-provisioned private filesystem on a different device from the Railway data volume. Deploying the app never starts a backup.

1. An operator reviews the exact source and off-volume destination paths in the private configuration.
2. Run the preview command and record its nonsecret configuration digest.
3. Run one snapshot command with that digest and a fresh canonical UTC timestamp.
4. Run verify against the completed snapshot.
5. Periodically run rehearse-restore into a brand-new empty path on an isolated filesystem.

The tool never overwrites a snapshot or restore target and has no live-restore, provider, credential, order-import, or commerce-write path. A successful rehearsal proves file digests and SQLite integrity only; it does not authorize replacing the live data volume or resuming writers. See docs/CONTROL_STATE_BACKUP.md for the exact boundary and commands.`,
  },
  {
    question: 'How do I read an eBay order shadow-parity report?',
    category: 'eBay',
    sort_order: 8,
    answer: `The standalone order-import-admin shadow-poll command is a read-only check used while Marketplace Connect still owns order import. It compares recent eBay orders with Shopify using Marketplace Connect's exact originating-platform order ID and ProductPipeline's durable order tag. It never opens the migration store and cannot create a Shopify order.

A clean report requires both unmatchedCount: 0 and blockedCount: 0 after Marketplace Connect's normal import delay. Any lookup failure, unexpected pagination, fuzzy identifier echo, or conflicting Shopify order is blocked and makes the command exit nonzero. Investigate and rerun; never count a blocked report as a clean day. Reports made before the source-identifier correction on 2026-08-26 do not count toward the cutover gate. Historical orders must never be imported. See docs/ORDER_IMPORT.md for the operator contract.`,
  },
  {
    question: 'How does fulfillment tracking reach eBay?',
    category: 'eBay',
    sort_order: 7,
    answer: `Fulfillment tracking is not automatic. An operator uses the standalone fulfillment ceremony for one exact Shopify order and one exact eBay order.

Before any dispatch, Marketplace Connect fulfillment behavior must be recorded off, ProductPipeline fulfillment ownership must be established, and a fresh preflight must prove there is exactly one successful full-order Shopify fulfillment with one tracking number. Partial and split shipments are denied.

The dispatch creates at most one eBay shipping fulfillment and immediately reconciles it. Tracking values are not printed or stored as raw migration-state data. The app server, webhooks, schedulers, and workers cannot invoke this ceremony. See \`docs/FULFILLMENT_TRACKING_DISPATCH.md\` for the operator steps.`,
  },
  {
    question: 'How do I rehearse the eBay catalog and stock API migration?',
    category: 'eBay',
    sort_order: 50,
    answer: `A developer can run the migration rehearsal from the ProductPipeline repository. Prepare a private Sandbox reference containing the seller ID, active listing IDs, exact SKUs, listing management model and available stock. Run the replay command against saved responses, or the Sandbox command with a short-lived read token supplied on stdin. Review differences by listing ID and SKU. For a supported listing, the tool prints a quantity-only preview. Production stock changes use the existing approved workflow. See docs/EBAY_API_MIGRATION.md for commands, an input example and the rollout plan.`,
  },
  {
    question: 'How do I read the operational daily digest?',
    category: 'Settings',
    sort_order: 8,
    answer: `Open **Issues** to see ProductPipeline's read-only operational monitoring panel. Green means the local migration database and audit chain verify, catalog reads are current, the latest order shadow report is clean, and the previous completed UTC day has no unresolved or failed effects, blocked or failed reconciliations, or warning/critical exceptions.

Attention means evidence is pending, missing, or stale. Critical means the local control state is unavailable, a catalog read failed, a job remains unresolved, a daily failure/exception exists, or the shadow report has unmatched or blocked orders. The cache cannot diagnose that a generic read failure was specifically authentication, so the panel labels this counter **Catalog read failures**. Investigate the named category before any new ceremony or worker activation.

If the panel reports the migration store as invalid, stop all ceremonies and run the standalone read-only \`migration-admin verify\` command from the operator runbook. The dashboard error means its strict redacted projection was rejected; it does not by itself prove the database schema or audit chain is corrupt. Never bypass the check or loosen its accepted blocker codes.

Opening Issues refreshes the authenticated local digest once per minute and warms the public health cache. Public health never opens the database: it reports unavailable before that first authenticated refresh and stale after five minutes without another refresh. This is not an automatic monitor or alert.

The panel and health cache contain aggregate counts only. They perform no provider read or write, send no notification, and expose no order IDs, SKUs, customer data, credentials, or database paths. The daily write buckets are one prior-UTC-day attempt cohort and always satisfy succeeded + failed + unresolved = performed; a resolution after midnight leaves that completed-day attempt unresolved. Skipped-write counts remain unavailable until separately approved G18 workers add a run journal. The digest identifies the redacted aggregate snapshot; it is not external provider proof. See \`docs/OPERATIONAL_MONITORING.md\`.`,
  },
];

/**
 * Seed help articles into the help_questions table.
 * Uses INSERT OR IGNORE so existing articles are never overwritten.
 * Safe to call on every server startup.
 */
export function seedHelpArticles(db: InstanceType<typeof Database>): void {
  // Ensure sort_order column exists (migration guard)
  const cols = (db.prepare('PRAGMA table_info(help_questions)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  if (!cols.includes('sort_order')) {
    db.exec('ALTER TABLE help_questions ADD COLUMN sort_order INTEGER DEFAULT 0');
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO help_questions
      (question, answer, status, answered_by, category, sort_order)
    VALUES (?, ?, 'published', 'System', ?, ?)
  `);

  let inserted = 0;
  for (const article of articles) {
    const result = insert.run(article.question, article.answer, article.category, article.sort_order);
    if (result.changes > 0) inserted++;
  }

  if (inserted > 0) {
    console.info(`[Help] Seeded ${inserted} new help article(s)`);
  }
}
