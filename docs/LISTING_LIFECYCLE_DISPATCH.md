# Listing-Lifecycle Dispatch (Create and End Slice)

The isolated `listing-lifecycle-admin` CLI performs exactly one listing
CREATE (publish a new eBay listing from an approved local draft of a
not-listed Shopify item, Inventory/Offer model — the pattern proven by the
CAN3570-U119 canary) or exactly one listing END (end an active listing,
either management model), with a server-independent one-action, exact-target
operator approval at execution time, durable idempotent dispatch through the
migration-state store (schema v5), immediate post-action reconciliation, an
observation window, and a defined recovery path (including the
`recover-create` residue-cleanup ceremony below).

**Building this slice authorizes no dispatch.** Every actual dispatch is a
separate operator decision executed through the ceremonies below. Price and
inventory ownership never move: a create takes its initial price and quantity
from the draft revision's Shopify source values (a new listing needs them and
Marketplace Connect has no claim on a listing it never knew), and after
publish those responsibilities remain with the incumbent exactly as for every
other listing. **Relist is not a separate code path**: relisting an ended
item is a re-run of the create ceremony once the item is a clean not-listed
workspace row.

## Boundary

- The CLI is a standalone compiled entrypoint
  (`node dist/listing-lifecycle-admin/index.js`). The server never imports or
  mounts it; the web workspace keeps `apply: false, publish: false`.
- Provider writes exist only in the bounded dispatch adapters:
  - create: exactly `PUT /sell/inventory/v1/inventory_item/{sku}`,
    `POST /sell/inventory/v1/offer`, and
    `POST /sell/inventory/v1/offer/{offerId}/publish` on `api.ebay.com`;
  - end (inventory model): exactly
    `POST /sell/inventory/v1/offer/{offerId}/withdraw`;
  - end (trading model): exactly one `POST https://api.ebay.com/ws/api.dll`
    with call name `EndFixedPriceItem`, carrying only the ItemID and the
    fixed `EndingReason` `NotAvailable`, structurally asserted to contain no
    StartPrice or Quantity element.
  Each is dispatched only from inside a reserved migration-store job under a
  live approval. Requests/responses are bounded (2 MB / 20 s), redirects are
  errors, and failures are fixed redacted codes.
- The dispatch token is the same transient in-memory user token as the
  listing-revise slice, minted from the existing eBay refresh grant
  (`sell.inventory` covers all inventory calls; the Trading call uses the IAF
  header); it is never persisted, logged, or returned.
- The migration store (schema v5) enforces durably: production intents for
  `create_ebay_listing`, `end_or_relist_ebay_listing`, and the
  recovery-cleanup `recover_create_ebay_listing`, Class-A
  paused-genesis ownership chains for `listingCreate` and `listingEndRelist`,
  a single-use exact-target approval expiring in at most 10 minutes, one job
  per intent, one dispatch attempt, and a resolution that must match a
  recorded `target_effect_observations` row. See `docs/MIGRATION_STATE.md`.
- Required-or-deny create fields: title, category, condition, description, canonical
  item-specifics JSON, price,
  quantity ≥ 1, all three policy IDs, merchant location, and at least one
  image (`CREATE_REQUIRED_FIELD_MISSING` names the field; values stay
  redacted). The draft's numeric eBay condition ID maps through a fixed
  table (1000→NEW … 7000→FOR_PARTS_OR_NOT_WORKING); any other value is
  `CREATE_CONDITION_UNSUPPORTED`.

## Prerequisites (once)

1. A verified schema-v5 migration store for the exact production scope
   (`migration-admin init`, or `migration-admin upgrade` for an existing
   v1–v4 store, each with the exact `--confirm-scope` digest, after an
   off-volume backup — see L13).
2. The ownership chain for each lifecycle responsibility you will use:

   ```
   node dist/listing-lifecycle-admin/index.js establish-ownership \
     --migration-store <path> --confirm-scope <exact scope key> \
     --evidence-digest <sha256 of the reviewed single-writer evidence> \
     --responsibility listingCreate   # and/or listingEndRelist
   ```

   This records the `paused` genesis and the `product_pipeline` transfer for
   that responsibility only — it transfers no price, inventory, or order
   ownership, which remain Marketplace Connect's.
3. For a create: an approved local draft revision saved through the
   workspace (`POST /api/listing-draft`) for the not-listed item, and its
   exact revision digest. An end needs no draft revision.

## Create ceremony (per action)

**Stop this run** in the Listings progress banner requires an authenticated store session and a matching batch start time. The existing exact Publish All POST accepts a stop request with only `stopRun` and an empty `verifyPrevious` array. An older server rejects this body. The runner wakes from a pause and blocks the next dispatch. A request already sent can finish, including receipt verification. The existing schedule remains armed as configured. Stopping does not withdraw published offers.

Armed Publish All schedules also check up to ten aging active attempts after startup and during regular maintenance. Each candidate must have a unique active listing, an in-stock active Shopify variant and exact offer, inventory, SKU, job and revision bindings. Startup yields between checks. This path only invokes `reconcile --action create` without `--accept-absent`. It cannot start a batch, clean up, or publish. The lifecycle command still verifies approval, template, receipt and all fresh evidence. A mismatch or unavailable read leaves the job open. A verified active listing with a changed description reports `CREATE_DESCRIPTION_MISMATCH`.

See [verified item specifics](PHOTO_SPECIFICS.md) for category, identity and saved-value checks. Both create preflight and dispatch use the approved draft. A `CREATE_SPECIFICS_REVIEW` result requires review before any create. A later `CREATE_SPECIFICS_MISMATCH` or `CREATE_SPECIFICS_UNVERIFIED` can refer to an already live listing. Verify it in Seller Hub and reconcile the original attempt without another create.

1. **Preflight** — derive and review the exact manifest:

   ```
   node dist/listing-lifecycle-admin/index.js preflight-create \
     --catalog-id <row id> --sku <sku> --revision-digest <sha256> \
     --description-template ucg-branded-v2
   ```

   The target must be a clean not-listed item: any eBay listing, offer,
   inventory item, or unpublished artifact denies as
   `CREATE_TARGET_ALREADY_LISTED`. The manifest derives from the revision
   alone — every proposed field value, the mapped condition enum, reviewed
   item specifics, fixed `GTC` duration, and the
   Shopify-sourced initial price/quantity. For new eBay listings, the manifest
   sets fulfillment policy `297085894011` through $100 USD and `300881104011`
   above $100 USD, using the same price it sends to eBay.

   Schema v3 includes `bestOfferEnabled: true` in the approved values. The
   Inventory API offer sends `listingPolicies.bestOfferTerms.bestOfferEnabled`
   with no automatic acceptance or decline prices. This enables **Allow offers**
   on eligible new fixed-price listings. Existing offers keep their terms.
   Check **Best offer** in the live listing detail or Seller Hub after publication.
   A published listing alone does not verify the setting. Do not republish
   to change the terms of an existing listing.

   Both v2 fulfillment policy formats remain available for duplicate prevention
   and reconciliation only. Run preflight again for an unused v2 approval.
   Any Shopify or eBay drift
   since the draft was saved denies as `CREATE_BASE_STALE` (reopen and
   re-save the draft). It prints the manifest summary and the
   **manifest digest**. `--description-template ucg-branded-v2` is the only
   supported template and is opt-in. The manifest separately binds the
   exact approved base description (required and at most 4,000 characters) for
   `InventoryItem.product.description` and the complete buyer-facing description
   for `Offer.listingDescription`. The template changes only the latter; it is
   never truncated or copied into the smaller Inventory field. The offer
   description is required, nonempty, and bounded at 500,000 characters. The
   same manifest also binds the approved `product.aspects` object and
   `listingDuration: GTC`. These fields follow eBay's documented publish
   prerequisites: https://developer.ebay.com/api-docs/sell/static/inventory/publishing-offers.html
   `conditionDescription` is optional. If supplied, it must describe only the
   used item's physical condition and must not contain test instructions,
   branding, promotions, shipping, returns, payment, or unrelated text; omit it
   when there is no physical-condition clarification. It must not contradict
   the condition, listing description, or images:
   https://developer.ebay.com/api-docs/sell/inventory/types/slr%3AInventoryItem

2. **Dispatch** — the one action. Passing the exact target plus the manifest
   digest from preflight *is* the operator approval:

   ```
   node dist/listing-lifecycle-admin/index.js dispatch-create \
     --catalog-id <row id> --sku <sku> --revision-digest <sha256> \
     --description-template ucg-branded-v2 \
     --manifest-digest <sha256> --migration-store <path>
   ```

   One invocation performs: fresh re-preflight, intent creation (idempotent —
   the same manifest can never dispatch twice), approval issue + consume, job
   reservation, the bounded provider sequence (inventory-item PUT → offer
   POST → publish POST, capturing the returned `offerId` and `listingId`),
   the dispatching/attempt record, the reconciliation-required record, an
   immediate post-action verification read (a fresh workspace capture), the
   reconciliation run + target-effect observation, and (when the new listing
   is visible and bound) the terminal resolution. The output includes the
   job id, attempt id, intent key, manifest digest, offerId, and listingId.
   A provider failure prints fixed `dispatchFailureStage`,
   `dispatchFailureCode`, and `dispatchFailureOutcomeClass` values. A known
   non-2xx provider response may additionally print its fixed HTTP family,
   bounded numeric status code, and the first five sorted unique positive
   numeric eBay `errorId` values when the bounded response matches eBay's REST
   `errors` shape. Messages, parameters, provider bodies, URLs, tokens, and
   exception text are never returned. Only a
   `put_inventory_item` failure classified `definite_no_effect` (a local denial
   before the request, or a known 4xx HTTP rejection) may combine with a
   fresh absent capture to produce `dispatch-failed-confirmed-missing`. A timeout,
   5xx response, abort, network/read failure, oversized or ambiguous response, or unexpected
   exception is `outcome_unknown` and stays `dispatched-unresolved` even when the
   immediate capture is absent: the PUT might have committed remotely. No provider
   body, URL, token, or exception text is returned, and neither outcome can be
   redispatched under the same intent. These diagnostics are not retroactive:
   deploying newer diagnostics does not reopen a completed intent or authorize
   another write. A future corrected create must be based on an actual reviewed
   desired-state correction saved as a newly reviewed draft (for the current
   canary, omit the unrelated operational-test condition description), or an actual
   serializer correction bound by a new manifest schema/projection. Re-saving
   identical draft values or bumping a manifest solely to retry the same bytes
   is prohibited.
   The template flag must exactly match the preflight that produced the
   manifest digest. Reconciliation compares the fresh provider's raw
   description HTML byte-for-byte, allowing only CRLF/CR-to-LF normalization;
   missing or altered markup stays unresolved.

3. **Observation window** — during the following hours, view the item in the
   Listings workspace (expect an active listing bound to the returned
   listingId) and confirm Marketplace Connect price/inventory sync behaves
   normally on the new listing.

## End ceremony (per action)

1. **Preflight**:

   ```
   node dist/listing-lifecycle-admin/index.js preflight-end \
     --catalog-id <row id> --sku <sku> --listing-id <id> \
     --offer-id <id|none> --reason not-available
   ```

   The target must be an ACTIVE listing. `--offer-id` follows the
   listing-revise convention: the exact offer id for an Inventory-model
   target, the literal `none` for a Trading-model target (and only then).
   `not-available` is the only supported ending reason. It prints the end
   manifest summary (identity, reason, observed-title digest) and the
   **manifest digest**.

2. **Dispatch**:

   ```
   node dist/listing-lifecycle-admin/index.js dispatch-end \
     --catalog-id <row id> --sku <sku> --listing-id <id> \
     --offer-id <id|none> --reason not-available \
     --manifest-digest <sha256> --migration-store <path>
   ```

   One invocation performs the same store ceremony under
   `listingEndRelist` / `end_or_relist_ebay_listing`, then exactly one
   provider call for the target's model (Trading `EndFixedPriceItem` with
   `EndingReason` `NotAvailable`, or Inventory offer withdraw), followed by
   the fresh post-action verification read: the listing no longer active is
   the observed effect.

3. **Observation window** — confirm the listing stays ended and no incumbent
   behavior regresses. To relist, run a full create ceremony once the item is
   a clean not-listed row.

## Outcomes and recovery

- `dispatched-and-reconciled` / `resolved_existing`: the effect is verified
  on the target. Done.
- Provider dispatch failed (`providerDispatchReported: false`) with
  `confirmed_missing`: nothing durable exists remotely; the intent is spent.
  To retry a create, save a **fresh** draft revision (new revision digest →
  new manifest digest) and run a new ceremony; to retry an end, re-run
  preflight-end (a fresh observed state yields a fresh manifest digest) and a
  new ceremony.
- `dispatched-unresolved` with the effect not yet observed: the job stays in
  `reconciliation_required`. Re-run verification later:

  ```
  node dist/listing-lifecycle-admin/index.js reconcile \
    --action create --catalog-id … --sku … --revision-digest <sha256> \
    --description-template ucg-branded-v2 \
    --migration-store <path> --job-id <id> --attempt-id <id>

  node dist/listing-lifecycle-admin/index.js reconcile \
    --action end --catalog-id … --sku … --listing-id <id> \
    --manifest-digest <sha256> \
    --migration-store <path> --job-id <id> --attempt-id <id>
  ```

  For a templated create, repeat the same `--description-template` flag on
  every reconcile so the CLI derives the original intent and exact expected
  HTML. The flag is rejected for end reconciliation.

  A still-absent effect never auto-terminalizes (propagation delay must not
  fabricate a `confirmed_missing`); after the observation window the operator
  may pass `--accept-absent` to record that terminal outcome explicitly.

  The embedded **Publish all ready** action offers a review for ready SKUs
  with a previous attempt at least one hour old. The authenticated operator
  selects **Verify & publish all ready** to approve checking the displayed
  attempts and publishing the ready batch. The first create reconciliation
  omits `--accept-absent`. Only a matching `CREATED_STATE_NOT_YET_OBSERVED`
  result with no listing or offer allows a second live check 30 seconds
  later, after revalidating the original attempt. This second invocation
  alone carries the explicit acceptance. The CLI can move an interrupted
  dispatch into reconciliation after checking its exact identity and age.
  Unverified state, an artifact or an existing listing blocks new creation.
  A new draft and preflight require `confirmed_missing` from a distinct run
  and a fresh ledger read showing no unresolved create. The review does
  not authorize cleanup or change scheduled runs.

- **Created offer but publish failed** (`unresolvedCode:
  "CREATE_OFFER_UNPUBLISHED"`): the dispatch created the inventory item and
  offer but the publish call failed, so a durable unpublished offer artifact
  exists remotely — the output and every later `reconcile --action create`
  report it with that fixed code, name the `offerId`, and the job stays
  unresolved. `--accept-absent` never applies while the artifact exists: the
  state is not absent. The reviewed cleanup path is the separately approved
  `recover-create` ceremony below, which removes the residue and truthfully
  resolves the job as `resolved_residue_removed`. (If the operator instead
  finishes the publish out of band, a fresh `reconcile` observing the active
  listing resolves the job as `resolved_existing` exactly as before.)
- An ambiguous fresh capture (`CREATE_STATE_UNVERIFIED` /
  `END_STATE_UNVERIFIED`) records a critical exception and stays unresolved —
  investigate before any further action.
- **Rollback**: for a create, the rollback of a published listing is an END
  ceremony for the new listing (its own approval, never automatic). For an
  end, the rollback is a relist — a new CREATE ceremony. Each is a
  first-class dispatch with its own approval.
- **Break-glass**: stop running the CLI. No schedule, webhook, or server
  path can dispatch; with no operator invocation there are zero writes.

## Recovering an unpublished create (`recover-create`)

When a create dispatch stops at `CREATE_OFFER_UNPUBLISHED`, the residue (one
unpublished offer plus one inventory item) is neither a listing nor absence
(Brain L34). `recover-create` is the one-action, exact-target Production
cleanup: it verifies EVERY identity against the durable store state of the
original job, deletes exactly the recorded residue, verifies it gone, and
truthfully resolves the original job/attempt terminally as
`resolved_residue_removed` — never a fabricated `confirmed_missing`, never a
replay, never a publish.

**Prerequisites (once):** the migration store must be schema v5. Per L13,
deploying this slice makes every ordinary store open fail closed until the
operator upgrades: take an off-volume backup, then run `migration-admin
verify` → `migration-admin upgrade --config … --applied-at … --confirm-scope
<exact scope digest>` → `migration-admin verify` on the Production store.

**Binding:** every flag is required and must exactly match the durable state
of the ORIGINAL unresolved create job — the job id, attempt id, intent key,
approval evidence digest (the create's manifest digest, L29), raw SKU, and
the exact offer id whose `CREATE_OFFER_UNPUBLISHED` evidence the store
recorded (the offer id is re-derived from the recorded reconciliation result
digest, not trusted from input). Any mismatch is a fixed `RECOVER_*` denial
before any provider call; a published offer denies as
`RECOVER_OFFER_PUBLISHED` (a listing exists — this ceremony must refuse); a
job no longer `reconciliation_required` denies as `RECOVER_STATE_MISMATCH`,
which is also the idempotent denial after success.

**Provider boundary:** the bounded recover adapter can reach exactly
`GET/DELETE /sell/inventory/v1/offer/{offerId}` and
`GET/DELETE /sell/inventory/v1/inventory_item/{sku}` on `api.ebay.com` —
publish, create, and revise are structurally impossible. One invocation
performs at most: GET offer (verify UNPUBLISHED + exact SKU) → store ceremony
(new `recover_create_ebay_listing` intent bound to the outstanding source
job, single-use approval, job reservation) → DELETE offer → GET offer
(verify gone) → DELETE inventory item → GET inventory item (verify gone) →
fresh workspace capture → two zero-write authoritative reconciliation runs
with `effect_residue_removed` observations → terminal
`resolved_residue_removed` resolutions for the recovery job and the original
job.

**Worked example — the 2026-08-27 G16 incident** (job
`listing-create-job:ec897152-ad2c-43f9-8d8c-a6942503bfa1`, attempt
`listing-create-attempt:214fc4fe-79c3-416e-ad16-9a2c81117285`, Draft 5
manifest
`sha256:567bacafad0421ff0545a70fe35b7a3104b38828704f4959342f8d81bc059dbc`,
unpublished offer `247267392011`). The intent key is the `intentKey` printed
by the original Draft 5 `dispatch-create` output; the catalog id and SKU are
the test item's exact workspace row and raw SKU:

```
node dist/listing-lifecycle-admin/index.js recover-create \
  --migration-store /data/migration-state/product-pipeline-migration-v1.sqlite \
  --confirm-scope <exact production scope key> \
  --catalog-id <the test item's catalog row id> \
  --sku <the test item's raw SKU> \
  --job-id listing-create-job:ec897152-ad2c-43f9-8d8c-a6942503bfa1 \
  --attempt-id listing-create-attempt:214fc4fe-79c3-416e-ad16-9a2c81117285 \
  --intent-key <intentKey printed by the Draft 5 dispatch output> \
  --evidence-digest sha256:567bacafad0421ff0545a70fe35b7a3104b38828704f4959342f8d81bc059dbc \
  --offer-id 247267392011
```

Success prints `recovered-and-reconciled` with both
`resolved_residue_removed` resolutions. Never redispatch the original create,
never pass `--accept-absent` while the artifact exists, and never point the
Sandbox recovery CLI at Production.

**If the capture lags or a delete fails:**

- Deletions succeeded but the fresh capture still shows residue
  (`RECOVER_RESIDUE_STILL_PRESENT`) or was ambiguous: re-run later with
  zero provider writes —

  ```
  node dist/listing-lifecycle-admin/index.js recover-reconcile \
    <the exact same nine flags> \
    --recovery-job-id <id printed by recover-create> \
    --recovery-attempt-id <id printed by recover-create>
  ```

  It re-verifies the offer and inventory item gone with direct reads plus a
  fresh capture before resolving; capture absence alone never terminalizes
  (`RECOVER_REMOVAL_UNVERIFIED`).
- A provider DELETE failed: the recovery job stays unresolved and its intent
  can never replay (`RECOVER_INTENT_ALREADY_RECORDED`). The reviewed retry is
  an explicitly chained ceremony (L29) — re-run `recover-create` with the
  same nine flags plus `--prior-recovery-job-id`/`--prior-recovery-attempt-id`
  naming the failed recovery job/attempt. A successful chained run also
  truthfully closes the abandoned prior recovery job.

## What this slice does not do

No listing revise (that is `listing-revise-admin`), no price or inventory
write, no order path, no Marketplace Connect change, no Trading-to-Inventory
migration, no bulk or wildcard targets, no automatic retry, no separate
relist code path, and no UI Apply/Publish. Each of those remains a
separately gated slice.
