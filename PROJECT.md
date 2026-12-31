# ProductPipeline — PROJECT.md

> **Last updated: 2026-12-31. Any agent working on this project MUST update this file before finishing.**
>
> **Current direction:** `PROJECT_BRAIN.md` is the canonical project orientation and safety boundary. This file retains detailed architecture, historical intent, decisions, and changelog context. Where they conflict, follow the brain and verify current source.

## 1. Project Overview

**ProductPipeline** (formerly “ebay-sync-app” and “Product Bridge”) manages the Used Camera Gear Shopify–eBay integration. The [project brain](PROJECT_BRAIN.md#current-handoff) records which responsibilities the deployed service reports, the evidence for the current release and open checks. Use the [team onboarding guide](docs/TEAM_ONBOARDING.md) for developer setup.

The earlier architecture and feature inventory below document the system that preceded the migration. Use the dated evidence in the brain and current source when working on a live responsibility.

**Historical feature inventory**

- Watches a StyleShoots network drive for new product photos → auto-uploads to Shopify
- Generates AI product descriptions via OpenAI GPT
- Processes product images (background removal, templates) via self-hosted service or PhotoRoom API
- Syncs products, inventory, prices, and orders between Shopify and eBay
- Provides a web dashboard for review, approval, and management
- Integrates TradeInManager condition data into listings
- Draft/staging system with review queue before publishing

**Business context:** Pictureline photographs used camera gear on a StyleShoots machine. Products flow from Lightspeed POS → Shopify → need AI descriptions + processed photos → eBay listings. This app automates that entire pipeline.

**Current eBay seller:** usedcameragear (https://www.ebay.com/usr/usedcameragear). The older `usedcam-0` label is retained only in dated historical evidence and must not be used as the current API identity pin.
**Shopify store:** usedcameragear.myshopify.com

## 2. Architecture

### Tech Stack

| Layer | Technology |
|-------|-----------|
| **Server** | Express 5 + TypeScript (ESM) |
| **Frontend** | React 19 + Vite 7, Shopify Polaris, TailwindCSS 4, Zustand, React Query |
| **Database** | SQLite via better-sqlite3 + Drizzle ORM |
| **AI** | OpenAI API (GPT for descriptions, category suggestions) |
| **Image Processing** | Self-hosted Python service (FastAPI) OR PhotoRoom API (factory pattern) |
| **CLI** | Commander.js (`ebaysync` binary) |
| **Deployment** | Railway |

### Directory Structure

```
src/
├── cli/            # CLI commands (ebaysync)
├── config/         # Credential loading (~/.clawdbot/credentials/)
├── db/             # SQLite database + Drizzle schema
├── evidence-capture/ # Isolated exact-account Shopify/eBay reads + signed local evidence
├── ebay/           # eBay API clients (REST: fulfillment, inventory, browse, trading)
├── migration-store/ # Explicit, separate migration control-plane persistence (unwired)
├── operator-cli/   # Isolated local preflight, ownership, reconciliation, audit
├── safety/         # Immutable incumbent policy and writer quarantine
├── shadow-read/    # Fixture-only GET/HEAD and bounded-read contract (unwired)
├── server/         # Express server + routes + middleware
│   ├── routes/     # API endpoints (15+ route modules)
│   ├── middleware/  # Auth (API key + rate limiting)
│   └── capabilities.ts  # Auto-discovery registry for chat + UI
├── services/       # Business logic services
│   ├── image-service-factory.ts  # Factory: self-hosted vs PhotoRoom
│   ├── local-photoroom.ts        # Self-hosted image service client
│   ├── photoroom.ts              # PhotoRoom API client
│   ├── draft-service.ts          # Draft/staging/approval workflow
│   ├── tim-service.ts            # TradeInManager API client
│   ├── tim-matching.ts           # Match TIM items to Shopify products
│   ├── tim-tagging.ts            # Auto-tag products with TIM conditions
│   ├── photo-templates.ts        # Photo processing templates
│   └── image-processor.ts        # Image processing orchestration
├── shopify/        # Shopify API (GraphQL + REST)
├── sync/           # Sync engines (orders, products, inventory, prices, fulfillment)
│   ├── auto-listing-pipeline.ts  # Main pipeline: AI desc + images + eBay category
│   ├── category-mapper.ts        # Shopify → eBay category mapping
│   ├── listing-manager.ts        # eBay listing CRUD
│   └── pipeline-status.ts        # Job tracking
├── utils/          # Logger, retry with backoff
├── watcher/        # StyleShoots folder watcher (chokidar)
│   ├── index.ts         # Main watcher loop
│   ├── folder-parser.ts # Parse folder names for product info
│   ├── stabilizer.ts    # Wait for folder to stop changing (30s)
│   ├── shopify-matcher.ts # Fuzzy match folders → Shopify products
│   ├── shopify-uploader.ts # Upload images to Shopify
│   ├── drive-search.ts  # Search StyleShoots drive for product photos
│   └── watcher-db.ts    # Watch log persistence
└── web/            # React frontend
    ├── pages/      # Dashboard, Pipeline, ReviewQueue, ReviewDetail, Listings,
    │               # ShopifyProducts, EbayOrders, Orders, ImageProcessor,
    │               # CategoryMapping, Analytics, Settings, Help*, Feature*
    ├── components/ # PhotoGallery, ChatWidget, TemplateManager, etc.
    └── store/      # Zustand state management
```

### Self-Hosted Image Service

Located at `~/projects/product-pipeline/image-service/` — a separate Python FastAPI app:
- Background removal (rembg or similar)
- Image processing (resize, pad, shadow)
- Template rendering
- Docker-based deployment
- Concurrency-controlled with semaphores
- Health/metrics endpoints

### Database Schema (SQLite)

| Table | Purpose |
|-------|---------|
| `auth_tokens` | OAuth tokens for Shopify + eBay |
| `product_mappings` | Shopify ↔ eBay listing links, cached prices/SKUs |
| `order_mappings` | eBay → Shopify order dedup |
| `sync_log` | Audit trail of all sync operations |
| `product_pipeline_status` | AI description + image processing status per product |
| `pipeline_jobs` | Pipeline job queue with step tracking |
| `product_drafts` | Draft/staging system for review before publish |
| `auto_publish_settings` | Per-product-type auto-publish rules |
| `styleshoot_watch_log` | Folder watcher activity log |
| `field_mappings` | Category, condition, field mappings (Shopify ↔ eBay) |
| `photo_templates` | Saved image processing parameter templates |
| `image_processing_log` | Per-image processing status and results |

DB location: `src/db/product-pipeline.db` (development); `/data/ebaysync.db` is the current Railway Production legacy-database contract. The older `~/.clawdbot/ebaysync.db` path is stale local-era documentation, not a Production target.

## 3. Historical Feature State

### Feature Status

> Historical implementation inventory, not proof of current production fitness, ownership, or parity. External mutation features marked “Working” below are legacy code paths currently blocked by the hard writer quarantine; the scheduler/watcher are not mounted, webhooks dispatch no work, and the legacy CLI registers only `status`. The enforced behavior and 2026-08-11 live walkthrough are recorded in `PROJECT_BRAIN.md` and `docs/WRITER_QUARANTINE.md`.

| Feature | Status | Notes |
|---------|--------|-------|
| **StyleShoots Watcher** | ✅ Working | Watches `/Volumes/StyleShootsDrive/UsedCameraGear/`, auto-uploads to Shopify |
| **AI Descriptions** | ✅ Working | OpenAI GPT generates product descriptions with TIM condition data |
| **Image Processing** | ✅ Working | Factory pattern: self-hosted (preferred) or PhotoRoom fallback |
| **Draft/Review System** | ✅ Working | Full approval workflow with review queue UI |
| **eBay Order Import** | ✅ Working | eBay → Shopify with dedup (DB + tag-based) |
| **Product Sync (→ eBay)** | ✅ Working | Shopify → eBay listing creation |
| **Draft → eBay Listing** | ✅ Working | Approve draft → create live eBay listing from review queue |
| **Inventory Sync** | ✅ Working | Shopify → eBay quantity sync |
| **Price Sync** | ✅ Working | Shopify → eBay price sync |
| **Fulfillment Sync** | ✅ Working | Shopify → eBay shipping updates |
| **TIM Integration** | ✅ Working | Fetches condition data, auto-tags Shopify products |
| **Photo Templates** | ✅ Working | Saveable processing presets per category |
| **Chat Widget** | ✅ Working | AI-powered help chat with capability awareness |
| **Category Mapping UI** | ✅ Working | StyleShoots preset → Shopify/eBay category mapping |
| **Manual Pipeline Trigger** | ✅ Working | Drive search + draft product support |
| **Web Dashboard** | ✅ Working | Full React UI with Polaris components |
| **Help Center** | ✅ Working | Built-in help system with admin |
| **Feature Requests** | ✅ Working | User-facing feature request/voting system |
| **eBay Notifications** | ✅ Implemented | Webhook endpoint for eBay platform notifications |
| **Analytics** | ✅ Basic | Recharts-based analytics page |

### Recent Work (git log)

1. **Self-hosted image processing** — Factory pattern for local vs PhotoRoom (latest)
2. **Manual pipeline trigger** — Drive search + draft product support
3. **TIM condition tags** — Auto-tag Shopify products with trade-in condition data
4. **TIM integration** — Fetch condition data from trades.pictureline.com
5. **Review queue redesign** — Full-page Shopify-style review detail
6. **Product dedup fix** — 105 duplicate products from Shopify API
7. **eBay Orders import** — Browse + import eBay orders
8. **Product Notes** — Notes feature for products
9. **Pipeline review modal** — Inline approve description, photos, eBay listing

### Known Issues

- CORS still references old Railway domain (`ebay-sync-app-production.up.railway.app`)
- Logs page disabled (`.tsx.bak`)
- GitHub repo not yet renamed from original name

## 4. Key Integrations

### Shopify API
- **Client:** `@shopify/shopify-api` (GraphQL + REST)
- **Store:** usedcameragear.myshopify.com
- **Auth:** OAuth flow via `/auth/shopify` routes, tokens stored in DB
- **Operations:** Products CRUD, image upload, order creation, inventory management, metafields
- **Webhooks:** Product create/update/delete at `/webhooks/shopify`

### eBay API
- **Auth:** OAuth2 with token auto-refresh (`token-manager.ts`)
- **APIs used:** Fulfillment (orders), Inventory (items + offers), Browse (search), Trading (account/policies)
- **Current seller:** usedcameragear (`usedcam-0` was a prior/stale Marketplace Connect display label)
- **Webhooks:** Platform notifications at `/webhooks/ebay`

### Image Processing
- **Primary:** Self-hosted FastAPI service (`image-service/`) — background removal, processing, templates
  - URL configurable via `IMAGE_SERVICE_URL` (default: `http://localhost:8100`)
  - Docker-based, concurrency-controlled
- **Fallback:** PhotoRoom API (requires `PHOTOROOM_API_KEY`)
- **Selection:** `IMAGE_PROCESSOR` env var: `self-hosted` | `photoroom` | `auto` (default)
- **Factory:** `image-service-factory.ts` handles provider selection with health checks

### StyleShoots Drive
- **Watch path:** `/Volumes/StyleShootsDrive/UsedCameraGear/`
- **Flow:** Folder appears → stabilize 30s → parse folder name → fuzzy match Shopify product → upload images
- **Preset folders** map to product categories (e.g. "Trade-Ins - Small Lenses")
- **SMB mount** with reconnect handling

### TradeInManager (TIM)
- **URL:** https://trades.pictureline.com
- **Auth:** Legacy session-based login; service identity and password must be supplied outside the repository
- **Data:** Condition grades, grader notes, serial numbers, pricing
- **Matching:** SKU-based matching between TIM items and Shopify products
- **Auto-tagging:** Applies condition tags to Shopify products

### OpenAI
- **Purpose:** Generate product descriptions, suggest eBay categories
- **Model:** GPT (via `openai` npm package)
- **Context:** Includes product title, vendor, TIM condition data, product notes

## 5. Configuration & Environment

### Credentials

Legacy local development may read `~/.clawdbot/credentials/` only when `NODE_ENV` is explicitly `development` or `test`. Production and ambiguous environments require Shopify credentials from protected environment variables and never fall back to a file.

| File | Contents |
|------|----------|
| `ebay-api.txt` | App ID, Dev ID, Cert ID, RuName |
| `shopify-usedcameragear-api.txt` | Client ID, Client Secret |
| `tradeinmanager.txt` | TIM login password |

### Environment Variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `PORT` | Server port | `3000` |
| `OPENAI_API_KEY` | OpenAI API for AI descriptions | Required |
| `PHOTOROOM_API_KEY` | PhotoRoom API key (fallback image processor) | Optional |
| `IMAGE_PROCESSOR` / `IMAGE_SERVICE` | Image provider: `self-hosted`, `photoroom`, `auto` | `auto` |
| `IMAGE_SERVICE_URL` | Self-hosted image service URL | `http://localhost:8100` |
| `EBAY_APP_ID` | eBay App ID (overrides credential file) | From file |
| `EBAY_DEV_ID` | eBay Dev ID | From file |
| `EBAY_CERT_ID` | eBay Cert ID | From file |
| `EBAY_RU_NAME` | eBay Redirect URI Name | From file |
| `SHOPIFY_CLIENT_ID` | Exact ProductPipeline Shopify client ID | Required outside explicit development/test |
| `SHOPIFY_CLIENT_SECRET` | Current/primary Shopify client secret | Required outside explicit development/test |
| `SHOPIFY_PREVIOUS_CLIENT_SECRET` | Optional previous secret for bounded inbound verification only | Unset |
| `SHOPIFY_PREVIOUS_CLIENT_SECRET_EXPIRES_AT_UTC` | Canonical previous-secret cutoff, at most one hour | Unset |
| `SAFETY_MODE` | Order sync safety: `safe` (rate-limited) or `off` | `safe` |
| `LISTING_CONTROL_DATABASE_PATH` | Absolute path to the explicitly initialized local-draft store | Unset; draft unavailable |
| `LISTING_CONTROL_SINGLE_WRITER_ACK` | Exact local-draft single-writer assertion `product-pipeline-local-draft-v1` | Unset; save denied |

### Deployment (Railway)

- Server runs `npm run build && npm start`
- Build: `tsc` (server) + `vite build` (frontend)
- Static frontend served by Express from `dist/web/`
- Domain: `ebay-sync-app-production.up.railway.app` (needs rename)
- SQLite DB persists on Railway volume

## 6. How to Continue

### Historical local setup

Use the [team onboarding guide](docs/TEAM_ONBOARDING.md) for current setup and CI commands. The examples below refer to the earlier application.

```bash
cd ~/projects/product-pipeline
npm install

# Start dev server (auto-reloads)
npm run dev          # Server at http://localhost:3000

# Or run server + web separately:
npm run dev:server   # Express API
npm run dev:web      # Vite dev server (HMR)

# For image processing, also start the image service:
cd image-service
docker compose up    # or: python server.py
```

### CLI Usage

```bash
npm run cli -- status

npm run operator -- preflight --config config/operator-shadow.example.json
npm run operator -- ownership --config config/operator-shadow.example.json
npm run operator -- reconcile --config config/operator-shadow.example.json --snapshot .local/operator-reconciliation/snapshot.json
npm run operator -- audit verify --file .local/operator-audit/operator-cli.jsonl
```

The legacy CLI exposes no authentication, sync, import, publish, republish, watcher, pipeline, image, settings, or other action command in the current source. Operator reconciliation is strict, local-snapshot-only evidence and never proves live parity.

### Deploy

```bash
# Railway auto-deploys from git push
git push origin main

# Manual: Railway CLI
railway up
```

### Adding New Features

1. Start from the responsibility owner and the immutable policy in `src/safety/writer-quarantine.ts`.
2. Keep new observation or reconciliation routes read-only and return redacted, source-labeled evidence.
3. Add operator controls only to the five-page control plane: Overview, Listings, Orders, Reconciliation, and Settings.
4. Do not add chat-generated internal calls, generic mutation endpoints, or writer-enabling settings.
5. Treat database schema changes, external adapters, and any responsibility-specific writer as separate reviewed stages with idempotency, audit, canary, and rollback evidence.

### Testing

```bash
npm test              # vitest run
npm run test:watch    # vitest watch mode
```

Test files: `src/services/__tests__/`

## 7. Decision Log

| Decision | Rationale |
|----------|-----------|
| **SQLite over Postgres** | Single-user app, Railway volume support, zero-config, fast |
| **Drizzle ORM** | Type-safe, lightweight, great SQLite support |
| **Express 5** | Familiar, async route support, serves both API + static frontend |
| **Factory pattern for images** | Self-hosted service saves PhotoRoom API costs; factory enables seamless fallback |
| **Environment-only Production Shopify credentials** | Local files predate env vars and remain available only in explicit development/test; Production and ambiguous environments fail closed without protected environment credentials |
| **Draft/staging system** | Chris wanted to review AI descriptions before publishing to Shopify |
| **Capability registry** | Chat widget and UI auto-discover features; no manual prompt maintenance |
| **Chokidar watcher** | Reliable cross-platform file watching with debounce/stabilization |
| **Rename from "ebay-sync-app"** | Scope grew far beyond eBay sync; now a full product pipeline |
| **TIM integration** | Condition data from trade-ins improves AI description quality |
| **Replace Marketplace Connect through staged cutover (2026-08-11)** | ProductPipeline is the intended eBay-integration replacement, but Marketplace Connect stays incumbent until each responsibility has parity, single-writer proof, canary, reconciliation, rollback, and operator approval; AI/enrichment is legacy scope |
| **Hard-coded incumbent writer quarantine (2026-08-11)** | Marketplace Connect remains production owner for order import, price, and inventory; ProductPipeline external writes fail closed with no runtime override, no historical backfill, and no cutover watermark until a separately authorized transfer |
| **Dedicated authoritative-read boundary (2026-08-11)** | Live source evidence must use a separate clean-build, exact-account, no-refresh collector with bounded recent order windows and signed private artifacts; it is never a path through the mounted app or legacy integration clients |

## 8. Next Steps

> Historical backlog retained for context. Do not execute this list as current direction; use the staged plan in `PROJECT_BRAIN.md`.

**Prioritized remaining work:**

1. **Rename Railway domain** — Still using `ebay-sync-app-production.up.railway.app`
2. **Rename GitHub repo** — Match new ProductPipeline name
3. **Re-enable Logs page** — Currently `.tsx.bak`, needs fix
4. **eBay listing creation** — Full automated Shopify → eBay listing push (partially implemented in `listing-manager.ts`)
5. **Image service deployment** — Deploy self-hosted image service to Railway alongside main app
6. **Auto-pipeline trigger** — Automatically run pipeline when StyleShoots watcher detects + uploads photos
7. **Batch operations** — Process multiple products through pipeline at once
8. **eBay category mapping improvements** — Better auto-suggestion, more category coverage
9. **Webhook reliability** — Retry/queue for failed Shopify/eBay webhooks
10. **Complete the parity evidence chain** — Run the reviewed local collector only after exact ephemeral read authority and signing context are supplied; obtain a fresh independently signed Marketplace Connect attestation/export; then translate all three source artifacts into reconciliation v2 with an archival verification context

## Recent Changes

### 2026-12-31: Fill Model and Type for camera accessories (incident #320)

Publish All skipped `ATOMACCKT4-UB66`, an Atomos 5-inch accessory kit, with "Required by eBay: Type, Model." No eBay call was made. Root cause: `sourceFacts` in `src/server/photo-specifics.ts` sent every non-lens category to `cameraTitleFacts`, which only handles camera categories (31388, 11724, 15230) and returns nothing for everything else. The live publisher deliberately has no model-based aspect agent (removed in 08a0640e), and the catalog lookup rejects "kit" titles. So an accessory in a category that requires Model and Type could never pass review. The new `src/server/accessory-source-facts.ts` handles categories outside the camera and lens parsers using explicit store evidence only. Model comes from a single labeled `Model:` description row, otherwise from the manufacturer part number before the `-U` unit suffix, the same value the app already publishes as MPN. A selection-only Model must match a listed value. Type comes from a single labeled `Type:` row, otherwise from the most specific listed eBay value named in the title before any for/with/compatible clause. A free-text Type with no listed match uses a short accessory vocabulary. If the evidence is ambiguous or conflicting, nothing is filled and the item stays blocked. Regression test: `src/server/accessory-source-facts.test.ts`. Checks: `npx tsc --noEmit` clean. `npx vitest run` passed 1832 tests; the only 9 failures are in `src/credential-admin` (known environmental, L6). No provider calls were made, and the fix is not verified live: the SKU's actual eBay category and Type values were not read. If the next run still reports `Required by eBay: Type.`, the category's Type list has no value the title names. Enter the Type in the draft.

### 2026-12-31: Research missing eBay fields, verify live publishes and stop a running batch

New drafts can fill supported model specifications from a matching eBay US Catalog record. A valid barcode or manufacturer part, brand, model, category and compatible edition must agree. The approved draft freezes the result. Added evidence for two Canon 70–200 lenses, Mamiya M645 bodies and the separate PD prism finder. See [verified specifics](docs/PHOTO_SPECIFICS.md).

Incident #316 exposed a gap in post-publish verification. A missing Brand or MPN can now be verified against the same response's exact identifier. The app separates live listings needing review from uncertain attempts, shows which fields need attention, and avoids duplicate batch warnings. Armed schedules check aging live attempts through the original reconciliation command without cleanup, absence approval or another publish. Signed-in staff can choose **Stop this run** to cancel the remaining queue while the current eBay request and its verification finish.

### 2026-12-31: Stop the operator's running Publish All batch

The previous release had no cancellation endpoint. Redeploying the unchanged application stopped the in-memory queue. Any already submitted item requires normal verification before retrying. Closing the browser does not stop a server-side run.

### 2026-12-31: Restore required camera and lens specifics for Publish All

Six warnings covered 14 drafts without a reviewed model match. Shared draft preparation now recognizes camera body designations and cinema types, lens ranges and mounts, and explicit lens specifications in Shopify's structured lists. A verified barcode distinguishes the original Sigma 30mm EX Nikon F edition. Catalog checks, manual overrides, complete category validation and saved-listing verification remain in place. Tests cover the affected product families, conflicting evidence and saved revisions on both publish paths. See [how to review skipped drafts](docs/PHOTO_SPECIFICS.md#when-publish-all-reports-missing-specifics).

### 2026-12-30: Use exact ShipStation shipping names for new eBay orders

The [order importer](docs/ORDER_IMPORT.md) sets the Shopify shipping title and code to `2 Day Air`, `3 Day Ground` or `next day air` for matching services. The operator included ordinary UPS Ground in the three-day rule. Matching free USD shipments get a zero-priced line. Additional details retain the original service. The import tests cover carrier conflicts, exact casing, discounts, free delivery, payment and duplicate protection. No existing orders are rewritten.

### 2026-12-29: Verify photographic item specifics before and after publication

The shared new-listing draft path checks exact identity against 31 reviewed camera, kit, lens and battery records. The full eBay category schema filters required and recommended additions. Explicit unit facts and operator values take priority. Publish All stops guessing missing fields. Both create paths require a fresh listing and Inventory item comparison before reporting success. Added a [read-only backfill preview](docs/PHOTO_SPECIFICS.md), operator guidance and regression fixtures. No backfill was applied.

### 2026-12-29: Confirm a changed price when relisting a return

When the previous unpublished offer still has an old eBay price, Listings shows both amounts and lets the operator choose **Use Shopify price and relist**. A separate confirmation authorizes that one price change and relist. The CLI rechecks the exact offer, stock, price and seller policies, verifies the new price before publishing and checks the live result. Scheduled restocks still stop on a mismatch. See [relisting steps](docs/PRICE_INVENTORY_DISPATCH.md#relisting-after-stock-returns).

### 2026-12-29: Restore stock on an unpublished eBay offer

Relist now checks the exact retained offer and restores only the stock levels that need a change. For unpublished offers it updates the inventory item separately, preserves the original offer terms and verifies both quantities before publishing. Published out-of-stock offers stay on the quantity-only path. The app distinguishes a busy publisher or failed initial read from a possible write. **Verify previous relist** can reconcile a stale attempt after two successful reads with no eBay changes. A new relist requires separate confirmation. See [restocking steps](docs/PRICE_INVENTORY_DISPATCH.md#relisting-after-stock-returns).

### 2026-12-28: Show the selected eBay shipping method in Shopify

New imports name the buyer's shipping service on the existing Shopify shipping line. For free or fully discounted shipping, a known method appears in Additional details. Unrecognized or conflicting services retain the generic title. The existing order creation request carries the label without changing the shipping calculation, transaction or duplicate checks. Existing orders stay untouched.

### 2026-12-23: Resync eBay prices from Shopify

Home and Listings now offer **Resync eBay prices**. A signed-in operator can check linked active listings as soon as Lightspeed changes reach Shopify. The action shares the existing price queue and respects the configured limit, including rejected updates. It reports confirmed changes, matching prices, failures, unconfirmed changes and listings still to check. Price sweeps now capture a fresh catalog and verify the result directly against the same eBay listing. Inventory, publishing and order operations are unchanged. See the [operator steps](docs/PRICE_INVENTORY_DISPATCH.md#resync-ebay-prices).

### 2026-12-21: Keep SKU mismatches out of Ready to list

After repricing, an active eBay item appeared ready to publish because the Shopify SKU contained a slash absent from the eBay custom label. The catalog now flags possible slash differences for review when there is no exact active match. It keeps the two records separate and prevents publication or relisting on that evidence. The catalog and batch publisher also apply the same SKU requirements to new listings. Exact live matches, including sold-out items, retain their normal processing.

### 2026-12-18: Enable Allow offers for new eBay listings

Single and batch publishing now request Best Offer on new fixed-price listings. ProductPipeline leaves acceptance and decline prices unset for manual review. The create preview and approval include the setting. Both prior fulfillment policy formats remain available for duplicate prevention and reconciliation. Existing listings and retained offers are unchanged.

Tests cover the exact offer body, branded descriptions, both shipping policies, invalid approvals and replay protection. The first eligible live listing still needs a Best Offer readback.

### 2026-12-15: Verify incomplete eBay offer responses before relisting

A retained, ended offer failed ProductPipeline’s second check with a generic message. The initial SKU search must still prove there is only one offer. The inventory CLI checks the US listing history when omitted and reads that exact offer ID for missing details. It rejects conflicting identities, statuses, holds and actual price differences. A different valid page capacity or extra zeros on a USD amount no longer prevent verification. Specific messages identify why a relist stopped. A confirmed refusal before any write allows a fresh review after a successful read-only status check. Unknown outcomes remain locked.

Tests cover sparse and contradictory replies, price differences, incomplete updates, read-only refresh and an eBay relist under a new item number. The original eBay response was unavailable, so the exact field that stopped the first live attempt is unknown.

### 2026-12-15: Relist a retained eBay offer after a cancellation

A signed-in operator can confirm **Relist on eBay** on a restocked item even when eBay ended the listing and the inventory sweep has no record of ending it. The existing Publish endpoint accepts a distinct single-offer approval. The armed inventory CLI recaptures both catalogs, checks ownership, stock, price, SKU, offer and listing history, and verifies the active offer and quantities after dispatch. Published out-of-stock offers need a quantity update only. Unpublished historical offers need a verified quantity update followed by publication of that same offer. A prior unresolved attempt blocks another write across users and restarts. Scheduled cleanup skips retained restock candidates. No order or refund processing changed.

The network-free tests cover both paths, delayed eBay reads, stale approvals, ambiguous records, a paused writer and uncertain outcomes. See [the operator procedure](docs/PRICE_INVENTORY_DISPATCH.md#relisting-after-stock-returns). An actual cancellation and relist still needs provider verification.

### 2026-12-15 — Separate publish progress from earlier attempts

An archived, zero-stock item appeared as “Publishing 1 of 0” because scheduled cleanup and the ready queue shared a progress field. **Publish all ready** now processes ready items only. Scheduled runs retain the existing catalog-wide checks for unresolved attempts and leftover offers, with their own progress label. The two-check verification and fresh preflight for an approved ready item are unchanged.

### 2026-12-15 — Verify old unconfirmed eBay publishes in Shopify

Incident #289 showed both lenses still blocked after #288. A regular check can prove that a listing exists but cannot close an absent attempt without explicit authority. **Publish all ready** now shows the eligible SKUs and asks the signed-in operator to confirm. Each approval binds the operator, variant, SKU, revision and prior job. Two distinct live checks must confirm no eBay listing, offer or inventory record before a new draft and preflight. The first check omits `--accept-absent`. Only the second can use it after at least an hour since dispatch. The same confirmation can resume an interrupted dispatch in the standalone CLI. No maintenance command, provider deletion, schema migration or change to scheduled approval is required. Skipped items now produce a warning banner.

### 2026-12-15 — Recover from used listing drafts and Shopify session rejections

Publish All checks the exact SKU in the dispatch ledger when a previous attempt used the draft. An open attempt can only be checked via create reconciliation, without eBay writes. The app stops on uncertainty, an existing listing or an unresolved offer. A closed attempt can receive one new draft revision with the existing overrides and a fresh preflight. The individual listing page requires the operator to choose **Update draft & publish again** and uses the exact saved revision.

After the API middleware refuses a request with HTTP 401, Unauthorized and `API_AUTH_REQUIRED`, the app requests a Shopify App Bridge session token and retries once. Other errors and ambiguous outcomes do not qualify for that retry. If the session cannot be verified, reopen ProductPipeline inside Shopify Admin.

### 2026-12-14: Record eBay payments when importing new paid orders

Include one successful external eBay sale in the Shopify order creation request and bind it to the version 4 import manifest. Derive the amount from net merchandise and shipping in USD, accounting for discounts and multi-unit lines. Shopify derives the paid status from the transaction. Other statuses retain the previous pending behavior. The existing order identity, duplicate checks and single dispatch still apply. No existing orders are changed. See [order import](docs/ORDER_IMPORT.md).

### 2026-12-14: Include buyer-paid shipping on new eBay imports

The order importer previously sent item prices and a shipping address but omitted the delivery charge. The proposed fix adds one net shipping line to Shopify and the approved import manifest. Fixture tests cover paid, discounted, free, missing, multi-line and invalid delivery amounts. This applies to new imports only. Existing orders and payment transactions require separate accounting review.

### 2026-12-09: Publish All recovery proposal (incident #278)

PR #279 identified two reasons an already-used draft could stall. The refresh stopped on the first stale save or catalog failure, and the batch could skip an earlier open attempt outside the bounded startup sweep. The proposed change added a bounded retry, a check of the earlier attempt and regression tests with a temporary draft store.

### 2026-12-01: Select the fulfillment policy by eBay listing price

New eBay listings priced at $100 USD or less use fulfillment policy `297085894011`. Prices above $100 use `300881104011`. Preflight and dispatch bind the selected policy to the exact Shopify price in the publish manifest. Reconciliation still verifies older jobs against their original approval digest.

### 2026-12-01: Clear aging publish warnings for verified retained offers

The watchdog now clears aging publish warnings when a fresh catalog confirms the exact SKU has a retained sold-out eBay offer. The publish attempt stays in the audit ledger. Warnings remain available for genuine drafts, stale catalog observations, and items that need review after restock.

### 2026-12-01: Refuse an empty eBay active catalog contradicted by Inventory

During verification, eBay Trading briefly returned zero active listings while Inventory still reported published active offers. Shopify displayed 148 reviews and 44 ready-to-list products from that snapshot. ProductPipeline now retries the Trading read once if Inventory provides a concrete active listing. If the retry gives the same contradiction, the catalog reports a failed refresh and blocks publishing from that observation.

### 2026-12-01: Bind failed-publish recovery to the observed unpublished offer

The catalog now surfaces the exact offer ID when it observes one unambiguous unpublished draft with no prior listing. Recovery can verify that ID against the failed publish and checks the exact eBay offer for a prior listing before deleting it. When the recovery ceremony reports both jobs closed, the app uses that result immediately. A published offer also qualifies as retained when eBay explicitly reports it out of stock, Shopify has no stock, and neither the SKU nor its listing ID is present in eBay’s active listings.

### 2026-12-01: Keep retained sold-out eBay offers out of listing review

The signed-in catalog reported unpublished Inventory offers with ended and out-of-stock listing states on sold-out products. ProductPipeline now shows a sold-out state for an unambiguous zero-stock SKU with a single Inventory item, a single unpublished offer bound to a historical listing, and no live listing. It preserves the offer for restock. A newly unpublished offer with no historical listing, unknown stock, conflicting identity, or a stocked product still needs review.

### 2026-12-01: Show eBay inventory and offer evidence in listing review

The signed-in Listings queue showed 456 review rows after the bulk inventory verification release. Of those, 405 displayed leftover eBay data and zero Shopify stock, 10 displayed leftover data at other stock levels, and 41 were inactive Shopify products. Listing review now reports the exact-SKU inventory and offer counts and the offer states from the existing catalog read. This makes it possible to identify retained offers and item-only records before deciding which cleanup is appropriate.

### 2026-12-01: Verify more sold-out eBay inventory entries and reconcile interrupted publishes

The catalog can now check up to 500 eligible sold-out SKUs per scan using eBay’s read-only bulk inventory lookup. Each SKU needs a matching not-found result before the app drops its stale bulk entry. Offer-backed, present, and inconclusive rows stay visible. Both publish entry points now reconcile an interrupted create even if eBay returned no offer ID, using the same ledger-bound recovery and zero-offer checks. The single-item route also recognizes the current CLI success status, preventing a verified publish from showing a cleanup error.

### 2026-12-01: Recheck sold-out eBay inventory entries by SKU

The Listings page could show leftover eBay draft data on a sold-out SKU even when the cleanup route could find no unresolved create. The catalog now checks eligible sold-out SKUs against eBay’s exact item endpoint after ruling out offers and active listings, keeping the existing probe limit and priority for in-stock items. An exact 404 clears the stale bulk entry. Confirmed items and uncertain reads still require attention. The cleanup error now points to operator verification when the route lacks a matching publish attempt.

### 2026-12-01: Codex Cloud setup for the incoming maintainer

Added the [cloud handoff](docs/TEAM_ONBOARDING.md#codex-cloud-maintainer-setup) for the shared repository. It includes the CI setup prompt, the first read-only task, and named-account checks for Shopify, Seller Hub and Railway. The brain’s task router points maintainers to these steps.

### 2026-12-01: Started the eBay catalog and available-stock API migration

Added the [dated migration plan](docs/EBAY_API_MIGRATION.md) and an isolated Sandbox catalog comparison and stock preview. It compares seller-pinned, paginated GraphQL active listing identities and available quantities with an independent reference. A matching Trading single-SKU fixed-price target can yield one positive-quantity mutation preview. The reader never sends a mutation. The fixtures cover partially sold inventory, the 501st listing, partial reads, stock discrepancies, model selection, sell-out and ambiguous targets. Sandbox provider parity and a stock canary are pending.

### 2026-11-30: Send Shopify available stock in Trading quantity revisions

For `LEICAHIST-DLX`, Shopify had 12 available and eBay showed 18 total with 3 sold, leaving 15 available. The Trading writer was adding past sales to the approved quantity. It now sends the manifest’s available stock directly in `ReviseInventoryStatus`. Regression tests take the quantity from the outgoing XML, preserve sales on the subsequent simulated eBay read, and require the original job to reconcile.

### 2026-11-30: Shared project brain and teammate onboarding

Reconciled the current handoff against GitHub and the public Railway health response, labeled earlier migration snapshots and recorded the outstanding operational health checks. Brain §12 describes how contributors maintain dated evidence, resolve simultaneous edits and hand off through Git. Added the [teammate setup and access guide](docs/TEAM_ONBOARDING.md) and linked it from the README and brain task router.

### 2026-11-30: Restore catalog refresh for inventories above 500 SKUs

The last complete snapshot was November 27 at 22:15 UTC and contained 500 offer pages. On November 30, production eBay returned 501 inventory items across three pages. ProductPipeline stopped after 500 offer lookups, so the Listings page could only serve its last saved catalog and inventory alignment could not complete. The reader now makes one required offer lookup per enumerated SKU and allows up to 500 additional pages shared across the catalog. Regression tests cover the 501st SKU and exhaustion of the shared continuation limit.

### 2026-11-24: Publish All Re-Reads and Retries a Stale First-Draft Save (L134, incident #261)

Publish All skipped `DSCRX1RM2B-U794` with "The draft could not be prepared (LISTING_DRAFT_STALE) — open the item and save it once." The prepare step reads the draft (`draftService.get`) and, when no revision exists, saves a pure-inherit first draft. The save re-reads the workspace and refuses with `LISTING_DRAFT_STALE` when the content digests or the latest revision differ from the read it was built from, for example after a webhook refresh or a concurrent save between the two reads. The prepare loop retried only catalog-unavailable refusals (#213), so a stale save ended the item at once. `src/server/publish-all.ts` now re-reads and prepares the draft once more right away (no catalog pause) on `LISTING_DRAFT_STALE`. A revision created in between is reused, and a moved basis is saved fresh. If the retry is stale too, the item fails closed with a reason that names the moving details and says the next run retries it. It no longer tells the operator to save by hand. No ceremony, preflight or dispatch runs before a draft is prepared. Regression: `src/server/publish-all-draft-stale.test.ts` uses the real reader, draft service and a temporary store. One stale save leads to a retry that publishes the item; repeated stale saves skip with no preflight.

### 2026-11-24: The Sell-Out Sweep Ends a Live Listing Beside Leftover eBay Inventory Data (L133, incident #259)

The watchdog reported `KFNIKFGFX-UNSN` at 0 in Shopify while eBay listing `147695941538` stayed buyable. The catalog row was `attention` with `ebay_unpublished_artifact`: Inventory API data for the SKU (an item-only residue and/or an offer not bound to the live listing) sat beside the one live listing, and the `--end-at-zero` sweep scans only `active` rows, so it never tried to end the listing. `src/server/live-listing-catalog.ts` now omits that reason when the SKU is sold out everywhere and has exactly one live listing (the same `ambiguityBlocksNothing` condition L104 introduced). The counts are not changed: `inventoryItemCount`, `offerCount` and `unpublishedArtifactCount` still report the leftover data. `src/server/listing-draft-service.ts` (`eligibleBasis`) relaxes only the artifact COUNT checks for an active row with known stock <= 0 and exactly one live listing. Every exact detail binding (seller, listing, SKU, offer, inventory item, lifecycle alignment) is still required. `src/web/operator-ui.ts` accepts that sold-out active shape, so the Listings page does not reject the whole response. A stocked or uncounted row, or one with a sellable twin, keeps the flag. After the listing ends, the reason comes back and the leftover data is still queued for cleanup. Regression: `src/server/sell-out-unpublished-artifact.test.ts` (real catalog → real sweep → `EndFixedPriceItem`) and `src/web/operator-ui.test.ts`. No protected path, ceremony, or provider call was changed.

### 2026-11-19: Show the scheduled wait for an order import slot

After recovery of the first five orders in incident #256, production showed two eligible orders waiting on the hourly cap. The watchdog now uses the same ordering as the importer for observations received together. A recent rate-limit denial for the head order and five recorded admissions produce a queue warning with the expected wait. Missing evidence, an overdue retry or another failure still raises the critical alarm.

### 2026-11-19: Recover the active eBay order queue

Production reported seven paid, unfulfilled orders during incident #256. The oldest observation had no import intent, job or link. Both Shopify identity searches and the independent legacy mapping and total/date checks found no match for any of the seven. The production ledger verified ProductPipeline as the single order writer. The retry file also contained a September failure. The scheduler now obtains recovery candidates from the current unadvanced page, limited to unresolved post-cutover orders created in the past 24 hours with no link or import intent. The production store serializes admission to five order intents per rolling hour and one per ten seconds. Deferred orders remain on the page for the next poll.

### 2026-11-18: A Denied Order Import Is Retried Automatically; Shopify Order Reads Retry a Throttle (L130, incident #256)

The watchdog reported eBay order `19-15430-77787` blocking the order pipeline. Its import was denied once with `SHOPIFY_READ_FAILED` at 18:57 UTC and never attempted again. There were two defects. (1) `src/order-import-admin/shopify-order-adapter.ts` failed every Shopify read on its first 429, 5xx or `THROTTLED` 200. The dedup, variant and scope reads now retry those answers up to `SHOPIFY_READ_ATTEMPTS` = 3 times with an 8 s pause (L117 pattern). Network errors and timeouts are not retried in-process, so latency stays bounded. `orderCreate` still gets exactly one attempt. (2) This was the reason the pipeline stayed frozen: the poll lists an order as eligible only on the poll that first observes it, and `src/server/order-import-trigger.ts` imported only that list. A denied import was therefore never retried, and the strictly ordered poll blocked every newer page behind it. Each cycle now re-imports every order whose latest recorded denial is in `RETRYABLE_PRE_INTENT_IMPORT_CODES`, oldest first and ahead of fresh orders, including when the poll is blocked. Every one of those codes is raised before the ceremony creates an intent, so no write exists for the order. The re-run starts with the ceremony's own dedup, eligibility and one-intent guards. The failure memory now keeps the latest failure per order. It is cleared once an import gets past the denial. `DEDUP_LINKED_EXISTING` is no longer misreported as `MALFORMED_JOB_IDS`. Tests: trigger retry and ordering, the non-retryable codes, adapter throttle/5xx retry, the attempt bound, and no retry of the write. Each new test was mutation-checked against the old code. Both files are protected paths, so this PR needs a human merge.

### 2026-11-13: Publish-All Retries eBay's Publish-Time "Availability not found" Once (L129, incident #254)

Publish-All failed `5050C002-U444` with eBay 25002 at the `publish_offer` stage: "Seller Inventory Service can not publish the data. Availability not found." The create ceremony sends the inventory-item PUT (with its ship-to quantity, guaranteed >= 1 by the manifest gate), the offer POST and the publish back to back. eBay's publish can run before its inventory service has propagated the item's availability. Publish-All classified the refusal as a permanent payload error and failed the item. `providerFailure` in `src/server/publish-all.ts` now also treats a publish-stage refusal that names "Availability not found" as transient (`availabilityLag`). Like an eBay server error (L105), the item gets one retry: its unpublished offer and item are cleared through the existing recovery chain, it pauses 2 minutes, and a refreshed draft revision (new manifest, new intent) is re-preflighted and re-dispatched. The same guards apply: no retry while the ledger holds an open create, and only one retry per run. Every other 4xx refusal is still not retried. No ceremony, adapter, manifest, approval or protected path changed. Regression tests: `src/server/publish-all-aspect-agent.test.ts` ("eBay availability lag on publish (incident #254)").

### 2026-11-04: Publish-All Fits Over-Long Descriptions Into eBay's 4,000-Character Limit (L128, incident #248)

Preflight refused two items on every run with `CREATE_INVENTORY_PRODUCT_DESCRIPTION_TOO_LARGE`: the create manifest binds the approved draft description to eBay's 4,000-character Inventory `Product.description` (L30), and the draft inherited longer Shopify descriptions with no repair path. Publish-All now fits such a description before any ceremony. It does a lossless markup compaction first and then cuts at the last whole paragraph, list item or heading, keeping the markup balanced and allowlisted. The fit is saved as a new local draft revision (`publish-all-description-fit`), carried by every later Publish-All save, and retried once if preflight still refuses with this code. The published row says how much was shortened. Regression: `src/server/publish-all-description-fit.test.ts` (real draft service and store). No ceremony, manifest, adapter, approval, provider write, or protected path changed.

### 2026-11-04: `condition-new` Publishes as eBay New (L127)

The shared Shopify-condition mapper now recognizes the exact product tag `condition-new` as eBay condition `1000 / NEW`. It deliberately supplies no optional condition description, avoiding used-grade text and unsupported packaging or seal claims. The explicit new tag wins over a retained used-grade tag, while the existing `FOR PARTS` title safety rule still wins over every tag. Regression coverage follows the value through draft defaults, live-catalog readiness, the create manifest, and the final eBay Inventory payload. A new Help article documents the operator workflow. This is repository behavior only: no Shopify/eBay write, ceremony, approval, responsibility, price, quantity, inventory, order, or deployment boundary changed.

### 2026-10-30: The Incident Watchdog Matches Legacy Publish-Block Issues by Cause, Not SKU (L126, incident #243)

`ILCE-7CR/S-U046` was filed as a new incident (#243) although the same slash-SKU cause was already open as #236/#239/#241 for `ILCE6400/B-U641`. Those older issues were filed before L125 added the `incident-id` body marker, and the title fallback required the exact title, which includes the SKU. `matchOpenIncidentIssue` now also matches a publish-block incident to an unmarked open issue whose `Publish All could not publish …` title ends with the same root cause. An issue with a marker is matched by marker only. Regression test: `src/server/incident-watchdog.test.ts`. The publish path itself is unchanged. Slash SKUs still need the L116 alias (PR #240, protected paths, human merge).

### 2026-10-29: The Incident Watchdog Files a Recurring Publish Block Once, Not Once Per Run (L125, incident #241)

The same slash-SKU block for `ILCE6400/B-U641` was filed three times (#236, #239, #241), and each issue started its own fix agent and PR. The cause is in the watchdog: while a new Publish All run is in progress, the last run's blocked items leave the watchdog state, so when the run finishes the same block is treated as new. It was then diagnosed again and a new GitHub issue was opened, once per run. Before diagnosing, the watchdog now looks for an open `incident` issue that already covers the incident. A match is either the hidden `<!-- incident-id: … -->` marker that new issues carry, or the identical title for older issues. If one exists, the watchdog links it and makes no diagnosis call and opens no issue. Once that issue is closed, a recurrence is filed again as normal. The lookup is one GitHub read; it makes no eBay or Shopify call, and no ceremony, publish or protected path changed. The slash-SKU publish itself is fixed by the full L116 alias in PR #240, which is waiting for a human merge because it changes protected ceremony paths.

### 2026-10-28: Publish-All Writes the Item Specific eBay Names in a Refusal (L123, incident #235)

When a create is refused with "The item specific X is missing", Publish-All now treats eBay's named aspect as required: once the failed attempt is cleaned up and the ledger holds no open create, the item-specifics agent writes exactly those aspects (a true value, or "Does not apply" per L93) into a new draft revision, and the item is re-preflighted and dispatched once more in the same run. A value eBay already refused is never re-sent, and the repair happens at most once per item. The named aspect is also remembered for the rest of the run, so later items in the same category get it at the pre-publish gate instead of burning an intent. No ceremony, approval, manifest or provider adapter changed.

### 2026-10-23: Exact-Absent eBay Collection Ghosts No Longer Block Publishing (L122)

The live catalog now verifies only a bounded set of positive-stock Shopify SKUs that eBay's bulk Inventory collection calls artifacts despite having no active listing or offer. When the exact Inventory-item endpoint independently returns not-found, that stale collection row is removed before catalog projection; exact presence, malformed responses and read failures all keep the warning fail-closed. Probes are capped at 20 per capture with four in flight. This makes the already-cleaned `3043370-U017` eligible to become **Ready to list** without weakening catalog completeness or performing a provider write.

### 2026-10-23: Exact eBay Absence Can Settle One Collection Ghost (L121)

The zero-write `recover-reconcile` ceremony can now close one narrowly defined eBay consistency contradiction: the exact SKU has zero offers, its exact Inventory item resource is absent, and the fresh verified catalog sees no listing or offer but still enumerates exactly one Inventory-item ghost. Any live listing, offer, multiple artifact, present exact resource or unverified capture remains unresolved. The provider-writing `recover-create` path does not use this exception; a separate exact-resource reconciliation is still required.

### 2026-10-23: Delayed eBay Cleanup Settles Without a Second Delete (L120)

The residue-recovery wrappers now wait 30 seconds after an eBay cleanup before evaluating the provider-backed catalog, and they report success only when `recover-reconcile` reaches its terminal `recovered-and-reconciled` status. If a prior recovery already removed the artifact but remained unresolved, a read-only exact-SKU migration-store lookup supplies that recovery's job and attempt to the zero-write reconciliation path; the provider delete is not repeated. This closes the `3043370-U017` warning after delayed catalog convergence while preserving the standalone ceremony's exact source, intent, target, provider-absence and reconciliation checks.

### 2026-10-23: Item-Only eBay Residue Uses the Existing Safe Recovery Mode (L119)

The item recovery button now passes the existing `offer-id none` discriminator when exact reconciliation sees a recorded artifact but no offer ID. The standalone ceremony still performs the decisive provider read and refuses if any offer exists; only a positively verified zero-offer SKU can proceed to its exact Inventory-item deletion. This makes the already-tested item-only crash recovery reachable from the UI without changing its approval, target, or provider-write boundaries.

### 2026-10-23: Item Recovery Receives Its Exact Target (L118)

The item-detail **Clear leftover eBay data** action reached its guarded route without a JSON parser in the live server composition, so the handler saw no `catalogId` or `sku` and refused before any ceremony ran. The server now mounts the existing strict parser for exactly `/api/listing-recovery`, after auth/quarantine and before the route. A wiring regression checks the real `src/server/index.ts` composition; the exact-target validation and reconcile → recover-create → recover-reconcile ceremony are unchanged.

### 2026-10-23: Throttled Census Reads Are Retried, Not Fatal (L117, incident #228)

Publish All skipped `L398-U022` and `259969-U557` with `LISTING_DRAFT_UNAVAILABLE: workspace_catalog_stale` because the census failed, and the forced re-read failed too. Every census read treated an explicit throttle as an incomplete census. These reads were: Shopify GraphQL pages, Trading `GetUser`/`GetMyeBaySelling`, and Inventory items/offers. Publish All's ceremony processes run their own censuses against the same Shopify bucket and eBay app, so throttling during a run is routine. Census reads now retry HTTP 429/500–504, and Shopify 200s whose errors are all `THROTTLED`, up to 3 attempts with an 8 s pause. All other answers still fail the whole census closed. Publish All now waits 30 s before its forced re-read after a catalog-side draft refusal. Files: `src/server/live-listing-catalog-source.ts`, `src/server/publish-all.ts`, plus regression tests in `live-listing-catalog.test.ts` and `publish-all-draft-unavailable.test.ts`.

### 2026-10-23: Slash-SKU Publishing Blocker Traced End to End (L116)

The live Publish-All pass correctly refused two Sony SKUs containing `/`. The repository has separate raw-Shopify and eBay-inventory identity fields, but schema v2 and the catalog, create/recovery, alignment and order-import paths still require byte-identical SKUs. Removing the regex alone would risk duplicate listings and orders that cannot resolve back to Shopify. L116 records the required versioned reversible alias design and explicit schema-upgrade boundary; no unsafe partial workaround was shipped.

### 2026-10-23: Legacy eBay Artifacts No Longer Starve Publish-All Recovery (L115)

Publish-All now uses the read-only migration ledger to select executable unresolved-create recoveries before applying its ten-item startup cap. Generic legacy artifacts without an exact ProductPipeline create no longer consume every slot or force a provider census that cannot change them, so the runner proceeds directly to genuinely ready items. Every selected cleanup still uses the unchanged reconcile → recover-create → recover-reconcile ceremony chain and its exact-target remote-state checks.

### 2026-10-23: Operator-Owned Incidents Stay Concise (L114)

Critical incident banners now keep the immediate operator action visible and collapse technical diagnosis by default. An `operatorOnly` incident never renders a stale AI diagnosis or GitHub fix-proposal link, because no code PR can change the merchant's eBay setting. The markdown-sale price-lock message is concise and the watchdog recognizes eBay error `21919248` from both `ReviseInventoryStatus` and the Best Offer `ReviseFixedPriceItem` path. No provider write, promotion setting, ceremony or dependency changed.

### 2026-10-23: Publish-All Inventory Census Runs Four Bounded Offer Reads at a Time (L113)

The full live catalog still proves every Shopify variant, active eBay listing, Inventory item and Offer before a ceremony uses it, but the independent per-SKU eBay Offer reads now run through a fixed four-worker pool instead of serially. Result ordering and the global 500-page, 10,000-offer, duplicate-ID, pagination, SKU/marketplace and exact-empty-response checks remain fail-closed. This changes no write, approval, intent, reconciliation or Publish-All pacing path; it removes the dominant read-only delay repeated by every fresh standalone ceremony process.

### 2026-10-23: A Price-Locking eBay Markdown Sale Is an Operator Setting, Not a Pipeline Incident (L112, #221)

eBay refused three price syncs for listing `147487396129` with error `21919248` ("cannot be updated since it is a part of a sale"): the listing is in a Seller Hub markdown sale whose settings lock its price. The watchdog treated that like a pipeline defect. It sent the incident to the fix agent, and it told the operator to set the price manually on eBay, which the same lock also refuses. `incident-watchdog.ts` now maps known store-state refusal codes (`STORE_STATE_PRICE_REJECTIONS`, starting with `21919248`) to the exact operator step: edit the sale in Marketing > Promotions so price updates are always allowed, or remove the listing from it. Such a `PRICE_SYNC_REJECTED` is marked `operatorOnly`. It is still shown and alerted once (critical while live), but it is never diagnosed or opened as a fix-agent issue. The escalation rule now honours `operatorOnly` for every code, not only publish blocks. A persisted incident takes `operatorOnly` from the current cause, so a listing that eBay later refuses for a fixable reason reaches the fix agent again. The price sync itself is unchanged: it keeps re-deriving the drift and aligns on the first sweep after the operator changes the sale. Regressions cover the classification, the unchanged path for other refusals such as 23004, and the runner (alert yes, diagnosis/issue no). A runner seam `getProviderRejections` was added for the test. No ceremony, protected path, provider adapter, credential handling or dependency changed, and no provider call was made.

### 2026-10-23: Publish-All Reuses a Fresh Catalog Before Its First Item (L111)

Two live Publish-All attempts stopped at "Loading your store" with `LISTING_CATALOG_INVENTORY_CAPTURE_FAILED` even though the Listings page had just loaded a complete snapshot with 19 Ready to list; neither attempt reached a listing or a provider write. The runner unconditionally forced another full catalog census on click, repeating 247 per-SKU eBay offer reads while webhook and alignment traffic was active. The initial batch selection now reuses the catalog cache's still-fresh successful snapshot. Forced refresh remains mandatory after residue recovery and when a draft hits the shared catalog-failure gate. Regressions prove a normal ready batch performs no forced census and the stuck-create recovery path still performs exactly one. No ceremony, migration store, order path, credential handling, dependency, or provider adapter changed.

### 2026-10-23: Empty eBay Inventory Items No Longer Take Down the Live Catalog (L110)

The Listings page became unavailable and Publish-All stopped because eBay's per-SKU `getOffers` read returned HTTP 404 / error 25713 for one valid Inventory item that has no offer. The catalog treated every non-2xx response as a failed census, so that legitimate empty relationship invalidated the complete Shopify/eBay snapshot. `live-listing-catalog-source.ts` now recognizes only the exact fixed envelope (404, one 25713 `API_INVENTORY` request error) on the per-SKU offer read as `total: 0, offers: []`; every near miss still fails closed. A credential- and identifier-free Production-shaped read verified 247 Inventory items, 246 offers, exactly one empty-offer item, complete pagination, and no other failure. Regression coverage proves the exact exception and four fail-closed near misses. No provider write, order path, credential, migration state, ceremony, or dependency changed.

### 2026-10-23: Brain Refreshed for New Agents

`PROJECT_BRAIN.md` now opens with a pointer to a new Section 16, "State of the System — 2026-10-23". It covers what is live (verified on `/health` at `5a6d977`), responsibility ownership, the Publish-All flow, the `no-ebay` tag, the item-specifics agent, the self-healing loop, the merge policy, the Best Offer decision, and open items. The Section 15 task router gained rows for these areas, and Section 13 is marked as the historical August record.

### 2026-10-20: Price-Rejection Incidents Carry eBay's Actual Reason for the Right Listing (L108, incident #209)

`PRICE_SYNC_REJECTED` fired for listing `147521467887` (3 rejected price revises in 24h), but its text ended with "eBay's own reason for the most recent rejection: " and nothing after it. The incident therefore could not say why eBay refused, and neither could the fix agent. Two defects. (1) `src/price-inventory-admin/trading-dispatch-adapter.ts` pulled the reason with `/<Errors>[\s\S]{0,600}?<\/Errors>/`. Any `<Errors>` block longer than 600 characters (a long LongMessage, ErrorParameters, a warning followed by the real error) matched nothing, and the resulting empty string was logged and persisted. The new `describeTradingRejection` reads every error-severity entry from the parsed response (warnings only when there is no error), keeps `[ErrorCode] ShortMessage: LongMessage`, falls back to the raw blocks with no length window, and otherwise says plainly that eBay sent no `<Errors>`. It is never empty. Each ring entry and the `EBAY_TRADING_REJECTED` log line now carry the listing id. (2) `src/server/incident-watchdog.ts` quoted the ring's LAST entry whatever its call or listing, and printed a blank reason as-is. `providerRejectionFor` now returns the latest non-empty `ReviseInventoryStatus` rejection for this listing. When none exists, the detail says the reason was not captured and names the `item=` to grep. Regressions: `src/price-inventory-admin/__tests__/trading-rejection-reason.test.ts` and a new case in `src/server/incident-watchdog.test.ts`. **Protected path:** the adapter lives under `src/price-inventory-admin`, so this PR needs a human merge. Not fixed: eBay's actual reason for refusing `147521467887`'s price is still unknown, because no production data was read. The next rejection after deploy will name it in the incident.

### 2026-10-19: Trading Price Sync Lowers a Colliding Best Offer Floor in the Same Revise (L107, incident #200)

The watchdog raised `PRICE_SYNC_REJECTED` for listing `147436215816` (`AFF050S-700-U029`): eBay refused three price sweeps in 24h with 23004 "The Best Offer Auto Accept Price must be less than the Buy It Now price" (auto-accept 159.95). The Trading price path sent a bare `ReviseInventoryStatus` `StartPrice`, which cannot touch Best Offer settings, and GetItem's `ListingDetails.BestOfferAutoAcceptPrice` / `MinimumBestOfferPrice` were never read, so any Shopify price drop to or below a floor was refused on every sweep forever. Fix: `src/server/enriched-listing-detail.ts` reads both floors into Trading `commerce`; `src/price-inventory-admin/manifest.ts` (`deriveBestOfferFloors`) adds `bestOfferFloors` to a Trading price manifest only when the new price collides (each colliding floor keeps its ratio to the old price, strictly below the new price and the minimum below auto-accept; fails closed on currency mismatch or a non-positive result); `src/price-inventory-admin/trading-dispatch-adapter.ts` dispatches such a manifest as one bounded `ReviseFixedPriceItem` with only `ItemID`, `StartPrice` and the two floors; `program.ts` routes it and `reconcile` accepts `--best-offer-floors`. Manifests without a collision keep their exact digest and call. Regression tests in `src/price-inventory-admin/__tests__/trading-align.test.ts` (the fake eBay enforces 23004) and `src/server/enriched-listing-detail.test.ts`. **Touches a protected path (`src/price-inventory-admin`), so a human merges.** Not verified: the listing's actual floors, because no production data was read. No provider call was made.

### 2026-10-21: Publish-All Re-Reads the Catalog Before Giving Up on a Draft, and LISTING_DRAFT_UNAVAILABLE Names Its Gate (L106, incident #213)

A Publish All run skipped seven ready items (`BIGSTOPPER-U021`, `LEENDSET-U019`, `105MMPOL-U020`, `12309-U023`, `16012-U024`, `NOVOLEIRTOFUJX-U026`, `L398-U022`), all with "The draft could not be prepared (LISTING_DRAFT_UNAVAILABLE) — open the item and save it once". That code covered every refusal in the draft service and workspace reader, so neither the run nor the incident could say which gate fired, and the advice was wrong: a manual save goes through the same gates. The most likely shared cause is in the catalog read. The workspace reader fails closed while the catalog cache records an unresolved refresh failure (the intended "a known refresh failure downgrades the prior snapshot" rule). But the cache's `get()` serves a snapshot younger than its 5-minute TTL without retrying, so one failed background or webhook refresh after the run-start census refused every draft until the TTL ran out. With the 45-second pause after each skip, seven items fit inside that window. Fix: (1) `ListingWorkspaceReaderError` and `ListingDraftServiceError` carry a fixed-vocabulary `detail` (`catalog_refresh_failed`, `catalog_stale`, `draft_ineligible`, `store_<code>`, `writer_not_ready`, …), used for logs and server callers only. The HTTP route still returns the code alone. (2) `src/server/publish-all.ts`: a draft refusal with a `workspace_*` detail forces one catalog refresh (a success clears the failure flag), then prepares the draft again. If the refresh itself fails, the remaining items stop spending census reads for the rest of the run. Each refusal is logged as `[Publish All] draft for <SKU> was refused (CODE: detail)`. The skip reason now names the detail and stops saying "save it once" for an unavailable draft. The fail-closed reader rule is unchanged. Regression test `src/server/publish-all-draft-unavailable.test.ts` drives the real catalog cache, workspace reader and draft service (a temporary local store) through a run, and two of its tests fail on the old code. Not verified: that a catalog refresh failure was the cause in production, because no log or store was read. A recurrence now names its gate in the skip reason. No protected path, ceremony, or provider call changed.

### 2026-10-21: An eBay Server Error on Create Gets One Retry, and a Draft an Earlier Attempt Used Is Refreshed Instead of Skipped (L105, incident #212)

Publish All failed `3043370-U017` with "eBay refused the listing: A system error has occurred. Internal Server Error", which is eBay's generic server-side failure (an HTTP 5xx, eBay error id 25001), not a refusal of the payload. The dispatch path treated every provider failure as final. Worse, the attempt spent the draft: the migration store keys the create intent by manifest digest, the manifest binds the revision id, and an unchanged draft gives the same manifest. Every later run was therefore replay-denied with `CREATE_INTENT_ALREADY_RECORDED` and skipped ("A previous attempt already used this draft — open the item and publish from there"), and nothing could clear that except the operator saving the draft by hand. Fix (`src/server/publish-all.ts`): (1) A dispatch failure that `providerFailure()` classes as transient (HTTP 5xx, or eBay error id 25001) gets ONE more attempt in the same run. The attempt goes ahead only once the first attempt is proven closed: the ceremony reported `dispatch-failed-confirmed-missing`, or the reconcile chain is armed, the failed create has been cleaned up (`cleanupFailedCreate`, then `sweepResidue` for offer-less leftovers), and the ledger shows no open create for the SKU. It then waits 2 minutes, makes a refresh save (new revision, so a new manifest and intent, with every override kept), runs a fresh preflight (which re-proves the item is not on eBay), and dispatches once more. (2) A dispatch denied with `CREATE_INTENT_ALREADY_RECORDED` while the ledger has no open create for the SKU gets one refresh save, a fresh preflight and one more dispatch, instead of the manual-work skip. Reaching the intent check already means the ceremony's fresh capture found nothing of the item on eBay. (3) A provider failure now logs `[Publish All] create for SKU failed at <stage>, HTTP <status>, eBay error <ids>` (digits only, no provider text), and a transient failure's item reason carries the same detail. HTTP 4xx payload refusals are not retried. No protected path changed; the listing-lifecycle ceremony is unchanged. Six regression tests are in `src/server/publish-all-aspect-agent.test.ts`.

### 2026-10-16: The Sell-Out Guard Reaches a Listing Whose SKU Twins Are All Sold Out, and Oversell Incidents Name the Blocking Classification (L104, incident #196)

The watchdog raised `OVERSELL_EXPOSURE` for `4147C002-U303` (eBay `147600048072` live, Shopify 0) with no `END_DISPATCH_REJECTED`, so the END was never attempted. This is the shape of L98's gap (a): the watchdog checks any row with a live listing and stock <= 0, while the `--end-at-zero` sweep scans only `lifecycleStatus === 'active'` rows. Fix (`src/server/live-listing-catalog.ts`): the SKU-ambiguity flags (`shopify_sku_duplicate`, `shopify_sku_near_collision`, `ebay_sku_near_collision`) are no longer added to a row that has exactly one live eBay listing when every sellable Shopify holder of that SKU (exact or case-variant) has known stock <= 0. No twin can sell, so there is nothing to choose between, and the listing must end. Among sold-out exact duplicates only the lowest variant id keeps the eBay join, so the listing is ended once. A twin with stock, or with uncounted stock, still flags. Second fix (`src/server/incident-watchdog.ts`): the oversell incident detail now gives the row's catalog classification and attention reasons, or for an `active` row points at the sweep's per-SKU skip code, so the next one names its own blocker. Regression test `src/server/sell-out-sold-out-twins.test.ts` runs the real catalog builder, then the real sweep and Trading adapter. Three of its tests fail on the old code, and the fixed code sends exactly one `EndFixedPriceItem`. Not verified: that `4147C002-U303` actually had a sold-out twin, because no production data was read. No protected path, ceremony, or provider call changed.

### 2026-10-16: The "No Photos" Gate Trusts the Fresh Photo Read, and Store-Data Skips No Longer Go to the Fix Agent (L103, incident #194)

`SEL100400GM-U665` skipped again, this time with L102's "The item has no photos in Shopify". The message comes from the L102 gate, and that gate looked only at the store sweep's `imageCount` (Shopify `mediaCount`). That count is captured once, when the run starts, and a run can take up to an hour, so it can predate photos the operator added since. Meanwhile the per-item draft read (`draftService.get` → `readShopifyContent`), which is fresh for each item and is where the create manifest actually takes its images from, was ignored. Fix (`src/server/publish-all.ts`): the gate skips only when the run-start count is 0 AND the fresh draft read finds no store photos AND there is no photo override. When the fresh read has photos, the item goes on to preflight. A later `images` refusal uses the "could not be read" reason unless both reads agree there are no photos. Second fix (`src/server/incident-watchdog.ts`): skips that are verified store data only the operator can change (no photos, no title; `OPERATOR_DATA_SKIP_REASONS`) still show as a `PUBLISH_ITEM_BLOCKED` warning, now marked `operatorOnly` with operator wording, but are no longer diagnosed or opened as `incident` issues. Before this, every such run dispatched the fix agent for a case no code can fix. Three regression tests in `src/server/publish-all-aspect-agent.test.ts` and `src/server/incident-watchdog.test.ts` fail on the old code. No protected path, ceremony, or provider call changed.

### 2026-10-15: Publish-All Refreshes a Draft Saved Without the Store's Photos (L102, incident #186)

`SEL100400GM-U665` skipped with "eBay requires images and the item does not have it yet". The create manifest (`deriveListingCreateManifest`) checks every required field, `images` included, BEFORE `assertFreshBasisMatchesCreateRevision` checks freshness. The draft's images come from a best-effort per-product Shopify content read. So a revision saved while that read failed, or before the photos were uploaded, holds no images and is refused as `images` on every run, never as `CREATE_BASE_STALE`. L101's refresh fired only for `title`. A second way to lose photos: `draftPayload` wrote `images` (and category, condition, description and the policy fields) as `null`, so every Publish-All save dropped an operator's override of them. Fix (`src/server/publish-all.ts`): (1) any preflight `CREATE_REQUIRED_FIELD_MISSING` triggers one refresh save from a fresh read, tried twice with the refusal code logged (`[Publish All] <field> repair for … was refused (CODE)`), then preflight checks again. (2) `draftPayload` carries every existing operator override. (3) A product whose store sweep counts zero media skips before any ceremony with "no photos in Shopify" (unless the draft has a photo override). An `images` refusal that survives the refresh says the store photos could not be read, not that they are missing. Four regression tests in `src/server/publish-all-aspect-agent.test.ts` fail on the old code. No protected path, ceremony, or provider call changed.

### 2026-10-14: Publish-All Refreshes a Draft Whose Inherited Title Was Shortened in Shopify (L101, incident #184)

`FUJIEBC180MM-U005` skipped a third time with "the draft title could not be shortened automatically". L100 made the title-fit save durable, but its preflight repair saved only when the FRESH store title was still over 80 characters. The create manifest (`deriveListingCreateManifest`) checks the stored revision's title BEFORE `assertFreshBasisMatchesCreateRevision` checks freshness. So a revision that inherited the long store title, where the title has since been shortened in Shopify (the obvious operator response to #180/#182), is refused as `title`, never as `CREATE_BASE_STALE`. The stale rebase therefore never ran. The fresh read showed a title that fits, so neither the fit save nor the L100 repair saved anything, and the item skipped on every run. Fix (`src/server/publish-all.ts`): a preflight `title` refusal now always triggers one refresh save from a fresh read, tried twice with the refusal code logged (`[Publish All] title repair for … was refused (CODE)`). The refresh re-inherits the current store title, or carries the fit if that title is still long, and then preflight checks again. If the refresh cannot land, the item still skips with the 1–80 characters reason. Regression tests in `src/server/publish-all-aspect-agent.test.ts`; the refresh test fails on the old code. No protected path, ceremony, or provider call changed.

### 2026-10-14: Publish-All's Title Shortening Survives a Refused Save and Every Rebase (L100, incident #182)

`FUJIEBC180MM-U005` still skipped after the L99 fix, this time with "the draft title could not be shortened automatically". The shortening itself worked. What failed was its save: that one save swallowed any refusal (for example a stale-base `LISTING_DRAFT_STALE`), and every other save Publish-All makes (first draft, stale/identity rebase, aspect agent) wrote the title back to "inherit the 80+ character Shopify title". Now the shared draft payload builder always carries the shortened title when there is no operator title. The dedicated save is retried once from a fresh read and logs its refusal code. A preflight `title` refusal triggers one repair save and re-check before the item is skipped. Fix in `src/server/publish-all.ts`. Three new regression tests in `src/server/publish-all-aspect-agent.test.ts` fail on the old code. The ceremony and its 80-character check are unchanged.

### 2026-10-13: Publish-All Shortens Store Titles Longer Than eBay's 80 Characters (L99, incident #180)

`FUJIEBC180MM-U005` was skipped with "eBay requires title and the item does not have it yet". The item does have a title. The create manifest raises the same `CREATE_REQUIRED_FIELD_MISSING: title` both for an empty title and for one over 80 characters (`src/listing-lifecycle-admin/manifest.ts`). The draft inherits the Shopify title verbatim, and Shopify allows 255 characters, so every long store title was refused on every run. Publish-All now checks the inherited title before the aspect gate. A title over 80 characters is shortened (store-only `(#123)` suffixes and `*USED*`-style banners dropped first, then cut at the last whole word) and saved as a local draft override that keeps the operator's other overrides. Preflight then checks it as usual. Titles that already fit, and any operator-set eBay title, are left untouched. A title-less item now skips with "The item has no title in Shopify", and a leftover `title` refusal names the real limit. Fix in `src/server/publish-all.ts`; regression tests in `src/server/publish-all-aspect-agent.test.ts` fail when the fix is reverted. The ceremony and its 80-character check are unchanged.

### 2026-10-09: The Sell-Out Guard Ends Listings Whose Shopify Stock Went Negative (L98, incident #176)

The watchdog raised `OVERSELL_EXPOSURE` for `85M-E-U416`: Shopify at or below 0 while eBay listing `147160471666` stayed live. Shopify's available stock goes negative when an item is oversold, for example by a second sale or by a POS or draft-order sale past zero. The draft basis turned any negative quantity into `null`. The alignment plan then refused the row with `PLAN_SOURCE_VALUE_INVALID`, and the `--end-at-zero` sweep skipped it on every pass. That meant no END dispatch, no ledger row, and no `END_DISPATCH_REJECTED`. The watchdog's `available <= 0` check was correct and paged. Now the Shopify source quantity is clamped to 0 when it is negative, so the sweep ends the listing exactly as it does at zero. Unknown (`null`) stock still fails closed. Fix in `src/server/listing-draft-service.ts`. The regression test `src/server/sell-out-negative-stock.test.ts` runs the real sweep and Trading adapter: at -1 it now sends one `EndFixedPriceItem`, and before the fix it reported `failed: 1`. The ceremonies and the watchdog are unchanged.

### 2026-10-08: Publish-All Re-checks a Refused Dispatch Once (L97, incident #172)

Two items passed preflight, then failed with "The publish did not complete (denied)". Dispatch re-derives the whole target from a fresh store capture about 40 seconds after preflight. It can refuse what preflight accepted when that capture fails or is throttled (`LISTING_LIFECYCLE_DENIED`) or when the item changes in the gap (`CREATE_BASE_STALE` and related codes). Publish-All had no retry for these, and it dropped the refusal code. Now a dispatch refused with one of those codes runs preflight again once (which rebases a stale draft) and dispatches again. Any other refusal, or a SKU with a create still open on the ledger, is not retried. The failure reason now carries the code (`denied: CODE`), so the watchdog groups incidents by the real cause. Publish-All also accepts the ceremony's real success status `dispatched-and-reconciled`, so it no longer needs the reconcile loop to confirm a create that already succeeded. Fix in `src/server/publish-all.ts`; regression tests in `src/server/publish-all-aspect-agent.test.ts`. The ceremonies are unchanged.

### 2026-10-07: Publish-All Rebases Drafts Saved Under an Older SKU (L95, incident #169)

Publish-All reused an item's latest saved draft even when the item's identity had changed since that draft was saved (most likely the Shopify SKU was renamed). The create ceremony compares identity before field values, so preflight refused with `CREATE_IDENTITY_MISMATCH`. Publish-All only auto-rebased on `CREATE_BASE_STALE`, so the item could never publish. Publish-All now rebases once on either code: it saves a new local revision that keeps the operator's overrides and binds to the current identity, then runs preflight again. If the rebase save is refused, the item is skipped with a reason the operator can act on. A mismatch that is still there after the rebase fails the item without looping. Fix in `src/server/publish-all.ts`; regression tests in `src/server/publish-all-aspect-agent.test.ts` fail when the fix is reverted. The ceremony and its identity check are unchanged.

### 2026-10-07: Publish-All Re-checks Stuck Creates (L96)

Each Publish-All run now runs the zero-write reconcile for any create left unresolved over an hour, even when it left nothing on eBay, so "unresolved for over an hour" warnings clear instead of lingering.

### 2026-10-07: Self-Healing Publish Path (L94)

Items Publish-All could not publish now raise a `PUBLISH_ITEM_BLOCKED` incident, grouped by root cause. The incident is diagnosed and opened as a GitHub issue, and the fix agent opens an `incident-fix` PR. That PR auto-merges once CI passes, unless it touches a protected path (safety boundary, ceremonies, credentials, order import, dependencies, policy), which still needs a human merge.

### 2026-10-07: Required Specifics That Don't Fit Publish as "Does not apply" (L93)

The item-specifics agent now answers a required eBay aspect that doesn't exist for the item (e.g. Focal Length on a teleconverter), or that it can't settle, with "Does not apply" instead of leaving it for manual entry. Selection-only aspects use it only when eBay's list offers it.

### 2026-10-07: Publish-All Shows Its Current Step (L92)

The Publish-All banner now shows what the run is doing right now and for how long (agent writing specifics, eBay check, rate-limit pause, publishing, confirming). It no longer shows a finished item as current during the pause between items. The run skips the 60-second pause after the last item.

### 2026-10-07: `no-ebay` Shopify Hold Tag (L90)

Tag a Shopify product `no-ebay` to keep it off eBay: it leaves the ready queue (Publish-All, schedule and box runner skip it), the restock sweep never relists it, and Listings shows a "Held: no-ebay tag" badge. Delete the tag to release it on the next catalog refresh. Items already live on eBay are not ended by the tag.

### 2026-10-07: Item-Specifics Agent for Publish-All; SKU Exclusions (L89)

Publish-All's required-aspect gate now asks an item-specifics agent (`src/server/aspect-filler.ts`, Claude via the Settings → Connections key) to fill the missing required eBay aspects before skipping. Only confident values are kept, and selection-only values must be eBay's own. They are saved as a local draft revision and then go through the unchanged per-item create ceremony; anything still uncertain skips with the remaining names. `PUBLISH_EXCLUDE_SKUS` (comma-separated) keeps chosen SKUs out of in-app Publish-All runs and, via `scripts/publish-ready.sh`, out of the box runner.

### 2026-09-28 → 2026-09-29: Quiet Weekend, Monday Audit, Handoff (L84-L85)

First fully-quiet weekend (3/3 orders imported, zero incidents, agent pipeline correctly idle). Monday audit decoded the 16437396 zombie (2-unit drift, rejection reason now loud-logged, capture pending), published the Hasselblad XCD 45P (147605742950) via the runner after a one-field Mount fill, and identified the sold-before-listing pattern (a7R V entered and left the ready queue within an hour). L85 is the session-close handoff snapshot: working/verified systems, operator-held outstanding items, unproven-live write paths, and the ops laws that bite.

### 2026-09-24 → 2026-09-28: The Order Freeze, the Self-Healing Pipeline, and In-App Connections (L74-L84)

The hardest week yet, and the one that produced the self-healing loop. Order import stopped writing the Shopify Notes field (custom attributes instead, PR #137). The Steel Rim near-oversell (L75) exposed a withdrawOffer missing eBay's required Accept-Language header — rejected silently 34 times over 38 hours until the operator ended the listing by hand; header fixed, rejections made loud. Then the week's biggest incident (L77): a slash-SKU Sony order froze the strictly-ordered import pipeline for 40 hours — seven paid orders unimported, account strikes — fixed by admitting '/' to the SKU grammar and answered structurally with the incident watchdog: OVERSELL_EXPOSURE / END_DISPATCH_REJECTED / ORDER_PIPELINE_BLOCKED / UNRESOLVED_CREATE_AGING / FULFILLMENT_STUCK / PUBLISH_RUN_STOPPED / SNAPSHOT_STALE detection on a 5-minute cadence, a red banner across the app, dependency-free SMTPS email alerts (L78), Claude-written diagnoses, auto-opened GitHub incident issues, and a fix-proposal workflow that opens PRs a human always merges (L76). Settings gained paste-once live-verified Connections for Claude, GitHub, and email — secrets in a dedicated 0600 vault after the legacy ledger proved server-read-only by design (L79). Two live drills proved the loop end-to-end: the agent identified drills as drills, found and fixed a real secret-printing test defect (PR #149, L80), and — given the failure-code enrichment (L80/PR #148) — walked the L77 root cause exactly, pinning it with a mutation-checked regression test (PR #151, L81). Loop-closing hardening followed (L83): inventory-model relist-on-restock via publishOffer (the L64 guard's missing half), sell-out-context gating on critical pages, and email as an in-app connection validated by actually delivering a test message. Monday's audit (L84) found the first fully-quiet weekend and finally decoded the 16437396 zombie — Trading rejections now log eBay's sanitized reason.


### 2026-09-26: Incident #150 — Order-Freeze Triage; L77 Slash-SKU Regression Test (L81)

Issue #150 reported ORDER_PIPELINE_BLOCKED behind order `90-00000-00077`, which last failed with `SHOPIFY_TARGET_INVALID`. The AI diagnosis blamed a repeat of L77's slash SKU. It is not a repeat: the L77 fix is on main, and the SKU it named (`ILCE7RM4/B-U695`) passes it. That SKU was never recorded by the watchdog (`SKU: n/a`); the diagnosis took it from L77. Any order id valid on the import path passes both tag-side deny sites, so only a line SKU outside SAFE_SKU could produce this code for a real order. The order id is synthetic-shaped and appears nowhere, so it is probably a drill; this was not verified, and no provider was contacted. The real gap: PR #140 relaxed SAFE_SKU without an adapter-level regression test. New tests in `src/order-import-admin/__tests__/order-import-admin.test.ts` pin the literal L77 SKU, the #150 order id at the tag and source-id sites, pre-request denial of quote-bearing SKUs, and exact-echo binding. Mutation-checked. Test-only change; no runtime behavior changed.

### 2026-09-26: Incident Drill #147 — Pipeline Proven End-to-End; Hermetic Connections Tests (L80)

Issue #147 (`END_DISPATCH_REJECTED` for SKU `DRILL-TEST`) was the second synthetic self-healing drill (after #146, closed as DRILL COMPLETE). `DRILL-TEST` appears nowhere in source, and the watchdog has no drill or injection path, so there was no production defect to fix and no operator action on eBay. Its value: tier 3 (the fix-proposal workflow) ran for the first time with the repository secret set. That run found a real test defect: `src/server/connections.test.ts` read the runner's ambient `ANTHROPIC_API_KEY` (the workflow exports it), so two vault tests failed and the assertion diff printed the live key. The tests now blank every env override with `vi.stubEnv` and restore with `unstubAllEnvs`, replacing a `finally { delete process.env… }` that also erased the real key for later tests in the worker. Test-only change; no runtime behavior changed.

### 2026-09-18 → 2026-09-23: Publish-All Product Feature and the Starvation Post-Mortem (L72-L73)

Publishing became a product feature: a Publish All button on the Listings page with live per-item progress, and a server-side schedule (PUBLISH_ALL_INTERVAL_MINUTES=300) replacing the laptop cron — every write still per-item through the armed ceremony CLIs (PR #132). Five days later the operator reported 19 unpushed items: scheduled runs had starved behind publish-time aspect refusals whose failed dispatches stranded artifacts that blocked the draft service (and a Focus-Type deriver fix sat unmerged locally the whole time). PR #133 ended the class: a required-aspect gate checks the category's full taxonomy list before any ceremony (one skip message naming every gap), a startup residue sweep auto-recovers wedged rows, unknown failures no longer stop the queue, and derivation now covers camera Model/Type, marker-less Focus Type, and *OPEN BOX*. Ledger backlog closed: 4 residue recoveries, 6 accept-absent closures, one teleconverter recategorized (80390). The runner proved itself end-to-end on its first production drain.


### 2026-09-16 → 2026-09-17: The Self-Publishing Queue and Schema v6 (L69-L70)

The operator converted the last publish bottleneck into app behavior: condition now derives from title markers when tags are missing (*USED*/*FOR PARTS*/*NEW OLD STOCK*), FOR PARTS outranks any tag, and graded condition ids clamp to eBay-safe 3000 with the chart grade preserved in the description (PRs #125-#127). The publisher runner gained auto-rebase on stale bases, failure-path pacing, and a wider retry budget. ~37 items published across the day — the 600mm f/4, both 70-200Ls, the Leica pair and M11, the retitled TAP-in console (eBay policy filter vs doubled title decorations), and the whole overnight Canon queue. Schema v6 shipped the orphaned-artifact recovery ceremony (PR #128): a structurally guarded intent action for cleaning inventory-item/offer pairs orphaned by external Seller Hub relists of RESOLVED creates, proven live by healing the Canon SL3 kit row on first invocation after a verified 5→6 store upgrade. An employee-facing recovery retry route and button (PR #123), proactive title-length warnings, and camera-kit lens-aspect gating landed the day before (L68).


### 2026-09-11 → 2026-09-14: Bulk Publish, the Oversell, and the Self-Running Queue (L59-L65)

Category-specific item specifics landed end-to-end: a Taxonomy-backed `GET /api/ebay-category-aspects` endpoint + editor panel showing eBay's required aspects with one-click add, and deterministic lens-aspect derivation from titles into the source layer (L59-L62 territory: eBay reveals missing lens aspects one 25002 refusal at a time; the taxonomy list kills that loop). The whole prepared queue — ~45 items — was then published live over Sept 11-14 under the L63 pacing laws (40s preflight→dispatch, 60s between items, patient reconcile for eBay read-lag), with the eBay catalog "About this product" blob structurally disabled on all new creates (`includeCatalogProductDetails: false` in create + revise manifests). Saturday's oversell of the EF-S 10-22 was root-caused and fixed the same day (L64): `endListing` had excluded Inventory-model targets, whose quantity-0 offer updates are silent provider no-ops on this account — sell-out is now END for every management model (`withdrawOffer` for Inventory-model), with a regression test. The archived-twin duplicate-SKU fix (PR #120) put the $5k GFX100RF back under automation, and the sweep's relist-on-restock proved itself by relisting its dead MC-era listing within hours. Publishing is now self-running: `scripts/publish-ready.mjs` (+`.sh`) drains the ready queue through the ceremony CLIs on a 5-hour operator-scheduled cadence, skipping known-benign blockers and halting loudly on unknown shapes (L65). Outstanding operator-side: condition tags for ~7 items, one slash-SKU rename, eBay order #52752 buyer resolution.

### 2026-09-10: Publish From the UI, MC-Parity Template v2, and the Trading-Quota Outage (L55-L58)

The operator asked to publish directly from the app and to make the UI "look like Shopify." Shipped: `POST /api/listing-publish` spawning the armed create ceremonies from an authenticated store-session click (L55); a tagless ready-to-list queue; automatic draft defaults (condition from `condition-…` tags + grading-chart text, category suggestion, most-used policies); a plain-language five-page UI with an editor-first listing page; and description template `ucg-branded-v2` at full Marketplace Connect visual parity — CSS-only lightbox gallery, thumbnail strip, clickable tabs, store logo — with the preview's empty-shell fallback bug and the plain-text description flattening both fixed underneath it (L57). Overlay surfaces were removed from the embedded iframe entirely (in-flow cards + App Bridge SaveBar) after both modals washed out unusably, and a commit whose message claimed the sticky save bar was found to have only deleted the old Save button (L56).

Mid-afternoon eBay cut the app off: the 5,000/day AGGREGATE Trading quota was spent (GetUser 2,810 + GetItem 1,670 + GetMyeBaySelling 830 — identity re-checks and uncached detail polls, not the census, were the burners). Listings UI down until the 07:00Z reset; order and inventory automation unaffected on their own quotas. Cadence fixes landed the same day: identity once per 6h with 518-tolerance, census every 5min, 2-minute detail TTL cache, 2-minute client poll — under ~1,000/day worst case (L58). First UI publish (Canon EF 300mm f/2.8L IS II, #596) is armed and waiting on the quota reset.

### 2026-09-08: The Sell-Out Lifecycle, Truthful Counters, and eBay Push (L49-L54)

The operator found sold-out Shopify items still buyable on eBay — the exact oversell the migration exists to prevent. The trail led through six findings in one day, each recorded as a learning: two catalog attention-flags that structurally excluded sold-out and archived rows from the sweep (L49); an eventual-consistency race where the triggering change was invisible to its own sweep, fixed with a one-shot confirmation sweep (L50); a summary counter that reported seventeen provider rejections as "aligned" while the store's ledger said the truth — the underlying rejection being eBay refusing zero-quantity revisions with the out-of-stock option off (L51); the operator deducing from that failure code that Marketplace Connect must have been ENDING listings, adopted as the `--end-at-zero` policy (L52); automatic relist-on-restock with hint-selected, provider-enforced targeting (L53); and eBay Platform Notifications subscribed live — verified read-only receiver in the server, subscription as a standalone ceremony (L54).

End state: the sell-out lifecycle is fully automatic in both directions and event-driven end to end. Total API usage sits near 1,200 calls/day of the 5,000 budget, dropping further once the full sweep is demoted to a twice-daily backstop.

### 2026-09-04: Event-Driven Inventory Sync, and the Once-Ever Idempotency Defect (L42-L48)

Inventory drift between Shopify and eBay was the urgent gap: an item selling in-store or on Shopify did not decrement eBay, so the listing could oversell. Marketplace Connect propagated such a change in about 30 seconds, and that is the bar this work had to meet.

The sync is event-driven rather than polled. A Shopify `inventory_levels/update` webhook refreshes the read-only catalog and then queues a bounded `align-sweep`; the refresh must land BEFORE the sweep, because the sweep compares remembered eBay quantities against the catalog snapshot and a stale snapshot would make the very change that triggered the webhook invisible. A periodic full sweep backstops it, since a webhook cannot see a dropped delivery, an eBay-side ending or relist, or a Seller Hub edit. Provider reads are bounded by a quantity-belief cache that gates the READ and never the WRITE (L45): 156s / 117 reads became 12s / 1 read, which matters against a ~5,000/day eBay call budget. No writer is mounted in the server; the trigger spawns the operator's standalone ceremony command and is inert unless the operator has set its argv.

The defect that made this urgent was not the webhook. Alignment intents were keyed on a digest of `{identity, field, before, after}` and dispatch denied if that key already existed, so **each exact transition on each listing could occur once, for the life of the store** (L42). Used stock oscillates -- `1 -> 0` on a sale, `0 -> 1` on a return -- so the second time any transition repeated, the listing silently stopped syncing forever, visible only as a counter. Two SKUs were already dead from it; left alone it would have spread one SKU at a time. Intents now carry an `occasion`, and dispatch opens the next one when the previous is finished, denying only while a job under it has no terminal resolution and its approval is still actionable. Occasion 0 is omitted from the digest, so every key already recorded hashes byte-for-byte. The never-double-import absolute was strengthened rather than left adjacent to a loosened rule: the derivation now throws on a non-zero occasion for `import_shopify_order`.

Three supporting corrections: a batch sweep is judged by its summary and not its exit code (L44, which had been re-running the full sweep every 15 minutes at ~11,900 reads/day); Trading `Quantity` is TOTAL and needs the sold count added back or the drift can never close (L43); and a failure reason must survive every layer or the bug stays invisible (L48 -- four failures in one session were each chased blind because a reason was captured at one layer and dropped by the next).

Separately recorded: Marketplace Connect's inventory sync was still enabled from 2026-09-01 to 2026-09-03, so two live writers existed for the `inventory` responsibility during that window (L47). The bound ownership evidence is deliberately not re-issued; the correction stands beside the append-only chain.

Verified in production on SKU `9199A001` across four consecutive changes, the last clean and first-try: `status=swept candidates=2 aligned=2 skippedNoDrift=0 failed=0`. The long-stranded `16437396` converged in the same sweep. Full suite 96 files / 1059 tests green. Still open: the recurring `LISTING_CATALOG_SHOPIFY_CAPTURE_FAILED` / `LISTING_CATALOG_INVENTORY_CAPTURE_FAILED` reads, which retry absorbs but does not explain, and which are the remaining distance to the 30-second bar.

### 2026-08-27: Drill-Down eBay Category Browser in the Listing Editor (L41)

The category picker was search-only: `get_category_suggestions` answers "what matches this text" and cannot answer "what is under this node", so the UI had no data for a hierarchy and the merchant had to already know a search term. The only browsable element was the "Your categories" shortcut, which is sparse and frequently unnamed because the bulk Trading census omits `PrimaryCategory`.

Adds top-down browsing: 34 top-level categories, drill-in, breadcrumb unwind, selectable leaves. The data strategy is one fetch, not per-level calls. eBay returns the entire EBAY_US tree in a single response on the same host, prefix, and token — measured in Production at 4.12 MB / 17,105 nodes / depth 6 in ~190ms — so it is fetched once, projected to a compact id/name/parent/leaf index, cached in-process like the tree id, and every subsequent level is served from memory at zero provider cost. `get_category_subtree` was rejected because it has no depth limit and a single large top-level branch can exceed the adapter's 2 MB bound. The raised 16 MB cap is scoped to the full-tree path only; suggestions keep 2 MB and a test pins the separation. Parsing was validated against the live tree, not the docs.

Server adds `buildBrowseIndex` and `createEbayCategoryBrowse` reusing the existing bounded fetch, token provider, and redacted failure codes; the route is `GET /api/ebay-category-browse?parent=<id>`, allowlisted and in the capabilities projection. The web layer adds a `useEbayCategoryBrowse` hook and a Browse section in `CategoryPicker`. Search, used-category metadata, numeric-ID entry, and the degraded plain-text fallback are unchanged. 15 new tests; full suite 89 files / 976 tests green.

### 2026-08-27: `recover-create` Found Structurally Unsatisfiable in Production (L40)

The zero-write `reconcile` resolved why the recovery ceremony denied, and the answer is a code defect rather than an operator or state error. `recover-create`'s residue guard (`program.ts:1581-1584`) denies unless the live capture's `observedOfferId` equals the passed offer id, and that value resolves to `workspace.catalog.ebay.offerId`. The live catalog only populates that field when an active published listing exists (`live-listing-catalog.ts:420-431`, where `matchingOffer` is computed solely inside the `activeListing ? ... : null` branch). An unpublished offer has no active listing, so the field is structurally null for precisely the residue class the ceremony exists to remove; the guard compares null against the real offer id and always denies `RECOVER_RESIDUE_STATE_MISMATCH`.

Live evidence, zero external writes: the Production catalog row for variant `55519196250403` reports `activeMatchCount: 0`, `inventoryItemCount: 1`, `offerCount: 1`, `unpublishedArtifactCount: 2`, `offerId: null`, and a zero-write `reconcile` returns `offer_unpublished` / `CREATE_OFFER_UNPUBLISHED` with `offerId: null`. The residue is still present; only its id is unobservable through the capture. The unit tests missed this because `listing-create-recovery.test.ts` builds `offerPendingWorkspace` with `listingId: null`, `activeMatchCount: 0` and a populated `offerId` — a DTO the real capture cannot emit.

Proposed fix, not implemented pending review because it relaxes a safety guard on a destructive ceremony: require the live capture to prove residue presence only (`kind === 'artifact'`, unpublished artifacts present, exact SKU bound), and take the offer id from the store's recorded `CREATE_OFFER_UNPUBLISHED` reconciliation evidence as the runbook already describes, with the adapter's bounded `GET offer` independently confirming UNPUBLISHED and exact SKU before any DELETE. G16 cannot close and Phase 1 cannot exit until this lands.

### 2026-08-27: Phase 1 Executed From a Local Terminal — Steps 1, 2, 5, 6 Done; Recovery Denies on Changed Residue (L39)

Teleported the cloud session into a local terminal (L38 path 1) and executed Phase 1 against Production. Transport confirmed: port 22 reachable, SSH negotiating, `npx -y @railway/cli@latest` giving v5.45.3 with no sudo and no global install; a dedicated ed25519 key was registered rather than reusing an unrelated vendor key. **Completed:** off-volume backup (remote/local sha256 identical `7faec83e...3160`, `integrity_check ok`, and no `-wal`/`-shm` on the volume so the copy was consistent); schema v4 to v5 upgrade under the exact scope digest, returning `fromVersion 4 / toVersion 5` with the post-upgrade `verify` reporting `verified`, schemaVersion 5 and a valid audit chain over 42 records; G10 listing `147232036779` confirmed publicly at `US $164.95` / `5 available` so Marketplace Connect price/quantity sync still behaves; and the first fully clean post-fix `shadow-poll` into a fresh mode-0700 `/data/shadow-reports/` — 7 observed, 7 matched by `source_identifier`, zero unmatched, blocked, ambiguous, and zero external writes, which is clean day 1 of the required 7 to 14.

**Recovery ceremony ran once and denied safely with `RECOVER_RESIDUE_STATE_MISMATCH`, performing zero provider calls.** The denial is a state finding: it fires after the exact-target gate, so the catalog id `shopify-variant:gid://shopify/ProductVariant/55519196250403` and SKU `PIPELINE-TEST-20260826` are proven correct, and it fails where a fresh capture must still show the unpublished artifact bound to offer `247267392011`. It no longer does, and the listing-control store holds no eBay artifact binding for that offer. The next action is the zero-write `reconcile` to establish current truth; `--accept-absent` must not be used to force closure. The L34 intentKey gap is closed by method — a verified off-volume backup is a queryable read-only replica, so `intent_attempts` yields the intent key, `external_identities` the raw SKU, and the catalog row id is mechanically `shopify-variant:<variant gid>`. Also corrected: the pre-upgrade `verify` prints the generic `Migration-state operation denied`, not `SCHEMA_MISMATCH` as `docs/MIGRATION_ADMIN.md` implies, because `safeError` masks non-config errors; confirm the cause by comparing deployed `CURRENT_SCHEMA_VERSION` against the store `user_version` before upgrading.

### 2026-08-27: Correction — "Full" Network Access Does Not Unblock Railway SSH (L38)

Corrected the resolution path recorded in L36/L37. Both said Phase 1 could be unblocked by running the agent session in an environment whose network policy allows all outbound traffic. That is wrong for Anthropic-hosted cloud environments, and this session was already running under exactly that setting. Cloud environment network access levels (`None`, `Trusted`, `Full`, `Custom`) are a **domain** dimension only; all Anthropic-hosted outbound traffic passes through an HTTP/HTTPS security proxy, and that proxy carries no WebSocket upgrades, no non-443 ports, and no raw TCP. `Full` widens which hosts are reachable, never which protocols or ports, so raw SSH on port 22 cannot traverse it at any level. Confirmed empirically: the `Default` environment reached `example.com`, `www.wikipedia.org`, `ebay.com`, `railway.com`, and `1.1.1.1:443` — none on the Trusted allowlist, proving it is already `Full` — while `ssh.railway.com:22` still timed out. The viable paths are now running Claude Code locally in a terminal (its own network and files; `claude --teleport <session-id>` carries this session's history across), a self-hosted environment whose egress leaves through the operator's own network boundary, or the prepared Railway Console blocks. `docs/PHASE1_CONSOLE_BLOCKS.md` carries a banner pointing at L38 so no future session repeats the "just switch it to Full" suggestion.

### 2026-08-27: Phase 1 Execution Attempt — SSH Transport Re-Confirmed Blocked; Operator Console Blocks Prepared

A delegated agent session attempted hands-off execution of Phase 1 (backup -> schema v4->v5 upgrade -> `recover-create` for offer `247267392011` -> fresh create proof -> G10 MC-sync confirmation -> shadow-poll). No step ran and no provider write occurred: Railway shell access is unreachable from the remote agent environment, re-confirming Brain L36. Newly pinned mechanics are recorded as L37 — Railway CLI 5.45.3 installs and authenticates normally (browserless login and project link both succeeded over HTTPS), but `railway ssh` is not a WebSocket tunnel; it shells out to OpenSSH against `ssh.railway.com` port 22. DNS resolves and port 443 to that host connects, while port 22 to it (and to any host) times out, so a raw `ssh -v` fails at `connect ... port 22: Connection timed out` before authentication — registering an SSH key would not help. The agent proxy README independently confirms WebSocket upgrades, non-443 ports, and raw TCP are unsupported and must be reported rather than worked around; the L36 deploy-transport channel was not re-attempted. Delivered instead: `docs/PHASE1_CONSOLE_BLOCKS.md`, paste-ready in-order Railway Console blocks for all six steps with the exact v4->v5 scope digest, the bound G16 recovery identifiers, target-selection and failure-branch guidance, and a corrected canonical store path (`docs/ORDER_IMPORT.md` line 61 carries a stale example path). One value only in-container access can supply: the Draft 5 `intentKey` required by `recover-create` was never recorded in the repo and must come from the saved dispatch output or the store's intent row; future dispatch runs must record the printed intentKey here at the time of the run.

### 2026-08-27: G16 Production Recovery-Cleanup Ceremony (schema v5) and Pre-Publish Validation

Built the separately approved Production recovery-cleanup ceremony for the unpublished Draft 5 residue. Migration-store schema v5 admits exactly one new production action, `recover_create_ebay_listing`, structurally bound to an outstanding unresolved create job on the identical inventory-SKU target, and adds the truthful terminal vocabulary `resolved_residue_removed` / `effect_residue_removed` (listingCreate only, paired exclusively, reachable only from `reconciliation_required`); every other denial is recreated with identical predicates and the immutable v1 SQL checksums are untouched. The standalone `listing-lifecycle-admin recover-create` command binds the exact source job, attempt, intent key, approval evidence digest (L29), SKU, and the exact offer id re-derived from the recorded `CREATE_OFFER_UNPUBLISHED` reconciliation evidence; its bounded adapter can reach only GET/DELETE offer and GET/DELETE inventory-item on api.ebay.com (publish/create are structurally impossible), refuses a published offer, verifies each deletion gone, and resolves the recovery job and the original job as removed residue — never a fabricated `confirmed_missing`. A zero-write `recover-reconcile` completes a delayed capture, and an explicitly chained retry (`--prior-recovery-job-id`) is the only path past a failed delete. The create path now also prevalidates eBay's documented publish prerequisites locally with fixed `CREATE_PREVALIDATION_*` codes (category shape, condition mapping, policy ids, merchant location key, aspects, GTC, split description bounds) before any provider write. Nothing dispatched: the Production store remains v4 until the operator backs up and runs `migration-admin upgrade`, and the incident job/attempt remain unresolved until the operator executes the reviewed ceremony.

### 2026-08-27: G16 Publish Failure Contained and Handed Off

Recorded the third exact Production create result after PR #46 deployed. The corrected Draft 5 request successfully created the eBay Inventory item and unpublished offer `247267392011`, but Publish Offer returned HTTP 400 / error `25019`. A later zero-write reconciliation confirmed `offer_unpublished` / `CREATE_OFFER_UNPUBLISHED`; no public listing exists, the original job remains unresolved, and the consumed create intent cannot replay. The next implementation is a separately approved Production recovery-cleanup ceremony bound to the exact source evidence, followed by a policy-compliant create/end target. Price and inventory takeover testing has not started; Marketplace Connect remains their writer.

### 2026-08-27: G16 Bounded Provider-Rejection Diagnostics

Added a diagnostic-only refinement for listing-create provider rejections. A known non-2xx response can now expose only a fixed HTTP family, a bounded numeric status, and the first five sorted unique validated positive eBay REST `errorId` values; messages, parameters, response bodies, URLs, tokens, and exception text remain inaccessible. Only a first-PUT 4xx can be `definite_no_effect`; 5xx and ambiguous transport outcomes remain reconciliation-required. Corrected the outbound `Accept-Language` header spelling. The draft editor now explicitly distinguishes inheriting from omitting the optional condition description, preserves that provenance across later saves, and omits the field from the provider payload. This does not reopen the terminal v2 production intent: the next attempt requires the genuinely corrected draft with its unrelated test instruction omitted, never an identical draft re-save or blind version bump.

### 2026-08-27: G16 Create Description and Publish-Prerequisite Repair

Replaced the listing-create manifest with schema v2 after the first production create safely failed and reconciled absent. The exact approved base description is now bounded and serialized to Inventory product description, while the complete branded HTML remains intact in Offer listing description; reviewed canonical item specifics and fixed `GTC` duration are also digest-bound and serialized. Dispatch failures now report only fixed redacted stage/code values and use a truthful terminal status when fresh reconciliation confirms no artifact. The local draft editor can review and save canonical item-specifics JSON. The prior terminal v1 intent remains non-replayable.

The dispatch boundary also distinguishes `definite_no_effect` from `outcome_unknown`. Only a local pre-request denial or known Inventory PUT HTTP rejection may auto-confirm a fresh absent result; response loss, timeout, network/read failure, oversized or ambiguous responses remain reconciliation-required and non-replayable.

### 2026-08-26: G19 Production Migration Projection Contract Repair

- Replaced dynamically interpolated camel-case ownership blocker codes with an exhaustive responsibility-to-lower-kebab mapping while preserving the server's strict redacted-code allowlist unchanged.
- Brought the read-only Production projection in line with schema v4 by recognizing `fulfillment` as the fourth Class-B responsibility alongside order import, price, and inventory.
- Added a real-store request-path regression shaped like the resolved G10 history (listing-revise ownership v2, one attempt and resolution, three reconciliation observations, and no order watermark), plus configured-fulfillment coverage. No migration data, provider state, deployment, or runtime wiring changed.

### 2026-08-26: G18 Inert Automation Policy Foundation

Added a schema-neutral, unwired G18 contract for exactly inventory, price, new-order import, and
fulfillment automation. It defines deterministic policy bytes and SHA-256 digests, conservative
compiled cadence/write ceilings, explicit Lightspeed-cascade acceptance for order automation, and
one exact global environment gate that defaults to stopped. Exhaustive tests cover the allowlist,
policy shape, digest determinism, every ceiling, authorization lifetime, fail-closed flag parsing,
forbidden imports, and import-time side effects. No worker, schedule, migration-store schema, server
wiring, credential read, provider adapter, runtime authority, or external write was added or enabled.

### 2026-08-26: G20 Off-Volume Backup and Restore-Rehearsal Tooling
Added the standalone, deploy-inert `control-state-backup-admin` CLI for consistent SQLite online
snapshots of the app, listing-control, and migration databases plus bounded shadow reports. It
requires a private destination on a different filesystem device, writes deterministic SHA-256
manifests without exposing contents, refuses overwrite/symlink/hard-link substitution, and supports
only an isolated new-directory restore rehearsal with digest and SQLite-integrity verification.
Production storage, scheduling, retention, and the first real rehearsal remain operator-gated; no
Production backup, restore, deployment, credential access, provider call, or commerce write occurred.

### 2026-08-26: G19 Read-Only Operational Monitoring and Daily Digest

- Added aggregate-only monitoring over the verified migration database: current job states and one prior-completed-UTC-day dispatch-attempt cohort whose successful, failed, and unresolved buckets exactly sum to performed even when resolution crosses midnight. No identity, target, order, SKU, exception detail, credential, or path is projected.
- Added a descriptor-bound, size-bounded summary reader for the latest exact 24-hour order shadow report and generic catalog-read health from the existing in-memory cache status. The shadow directory must be absolute, service-owned, non-symlinked, and exact mode `0700`; each report remains `0600`. Monitoring never refreshes the catalog cache or calls a provider; malformed, inconsistent, wrong-window, swapped, symlinked, oversized, missing, and stale report evidence fails visibly, and filesystem time is exposed only as `arrivedAtUtc`. Generic cache failures are counted as `catalogReadFailures`, never misdiagnosed as authentication failures.
- Added authenticated `GET /api/monitoring/digest`, a bounded redacted health cache, and an Issues-page daily digest. Public `/health` never inspects SQLite or the filesystem and reports unavailable before authenticated warm-up or stale after five minutes. The digest records skipped writes as unavailable until G18 has a worker run journal; no scheduler, worker, notification, external write, or automatic persistence was enabled.
- Added focused store/projection/API/health tests, operator documentation and Help, and rebuilt tracked distribution artifacts. Source/build proof is separate from deployment and live digest observation.

### 2026-08-26: Branded Description Support for Listing Create

- Added opt-in \`--description-template ucg-branded-v1\` support to listing-lifecycle create preflight, dispatch, and recovery reconciliation. The rendered HTML replaces only the approved description before the deterministic manifest digest is computed; untemplated creates retain their prior bytes and digest behavior.
- Create reconciliation now verifies the fresh provider's raw description HTML exactly, normalizing only XML line endings, and binds a raw-description digest into its evidence. Missing or one-byte-different markup remains unresolved; the template flag is rejected for end reconciliation.
- Added fixture-backed CLI coverage for digest/flag binding, exact Inventory and Offer payload parity, raw-HTML success and drift rejection, absent-description pass-through, unsupported-template denial, and the unchanged server/provider isolation boundary. The slice remains operator-only and inert on deploy.

### 2026-08-26: Complete Price/Inventory Ceremony Regression Matrix

Added full successful ceremony coverage for the two previously missing
management-model/field combinations: Inventory-API quantity alignment and
Trading-API price alignment. Both regressions use isolated on-disk control
stores and fake provider transports, prove the exact responsibility ownership
chain and durable reconciliation outcome, and assert that the serialized
single-field request cannot contaminate the untouched price or quantity field.
No runtime path, provider authority, or automation flag changed.

### 2026-08-26: Reusable Operator-Gated eBay Sandbox Canary

- Replaced the unmerged, hardcoded historical `pptest` concept with a standalone `sandbox-listing-canary-admin` CLI whose exact Shopify product GID, variant GID, and SKU are required on every command.
- Compiled the adapter to only eBay Sandbox API/identity hosts, denied redirects and Production hosts, bounded every request/response, required fresh seller/Inventory/Offer/Trading reads, and accepted short-lived credentials only through bounded stdin. Raw credentials and the private Sandbox seller identity are never logged or persisted; state uses an opaque seller pseudonym.
- Added a separate durable migration-store ceremony for create and cleanup: deterministic manifest/cleanup digests, distinct human-invoked approval commands, dispatches that can only consume exact short-lived approvals, idempotent intents, jobs/attempts recorded before provider calls, zero-write recovery reconciliation, and a retained hash-chained audit. Nothing is imported by the server or executes on deploy.
- Added adversarial tests for the fixed $1 marker manifest, production-host isolation, ambiguity denial, state permissions, read-before-write ordering, create/reconcile/cleanup, replay denial, and secret/seller redaction; added the operator runbook and Help article. No provider write or deployment occurred.
- Hardened the lane after review: the exact action digest is now required from approval through recovery; an expired unused approval can be replaced on the same intent without clock rollback, while any attempted intent remains terminally one-shot. Create reconciliation exact-compares all approved Inventory/Offer fields and Trading ItemID/SKU/content/commerce/status, and drift remains unresolved. Cleanup requires same-store reconciled-create provenance and proves the exact Trading listing ended while Inventory artifacts are absent. Manifest reads use one owner-bound, mode-0600, single-link, no-follow descriptor; offer payloads include `GTC`; preflight verifies the enabled Sandbox location and exact business policies. No provider write or deployment occurred.
- Added unknown-outcome recovery without create replay: `recover-create` discovers response-lost offer/listing IDs and resolves only an exact complete effect; fixed partial stages flow through a new separately preflighted/approved recovery-cleanup ceremony bound to the original source job/attempt/intent. Partial cleanup uses the same chained recovery instead of repeating a consumed dispatch. Manifest mode is now exactly `0600`, offer reads bind `FIXED_PRICE` and `GTC`, and preflight truthfully reports `prerequisites-partial` because category-condition compatibility is final-provider validated. No provider write or deployment occurred.
- Bound every reconciliation to the reserved job's exact immutable `approvalEvidenceDigest` before provider evidence can be appended. Recovery-cleanup now requires and digest-binds the source job's approval evidence, so a wrong action, cleanup, or recovery digest cannot cross an otherwise matching job/attempt/intent/target seam. Added adversarial wrong-digest replay coverage and reformatted the recovery commands to the established readable TypeScript style. No provider write or deployment occurred.
- Rebuilt the complete tracked distribution from a clean `npm ci` install after the final rebase. Two consecutive builds produced the identical declaration and web-asset diff, so the source-consistent TypeScript union ordering and hashed frontend bundles replace the stale pre-rebase artifacts.

### 2026-08-26: G10 Reconciled and G13 Production Identity Repaired

- Completed G10's first live listing-revise ceremony for eBay listing `147232036779`: the approved branded description is live, price and quantity were preserved, and the original job/attempt is durably `revised_state_observed` / `resolved_existing`. Exactly one provider write occurred; the recovery reconciliation performed zero external writes and the migration-store audit chain verifies.
- Added a terminal replay guard so re-running `reconcile` for an already-resolved attempt fails as `REVISE_ATTEMPT_ALREADY_RESOLVED` before another reconciliation run or target observation can be recorded. Regression coverage proves migration-store counts and the audit head remain unchanged.
- Remaining G10 gate is observation-only: confirm Marketplace Connect leaves the listing's price and quantity correct for 24 hours.
- Ran G13's zero-write 24-hour production shadow check: 11 eBay orders were observed, but the tag-only join falsely marked all unmatched. A signed-in Shopify spot check proved Marketplace Connect stores the exact eBay Order ID as Shopify's `sourceIdentifier` and uses only generic tags.
- Shadow parity, import dedup, and post-dispatch verification now exact-check both Shopify `source_identifier:<orderId>` and ProductPipeline's durable `eBay-<orderId>` tag. Fuzzy echoes, unexpected pagination, lookup failures, or conflicting GIDs block the run; ProductPipeline-created orders carry both markers. No watermark, ownership, order observation, order link, Shopify order, or historical import was created during the live check.
- Deployed merge `88ff33a5c4c7c94fc5b0abd7d5bd56a8e62aff77` passed health and the corrected zero-write report: 10 of 11 orders matched exactly, one remained unmatched, and zero lookups were blocked or ambiguous. A same-SKU/time eBay-channel Shopify order lacks the exact eBay external ID, so it remains an investigation item and the report does not start the clean-day count.

### 2026-08-26: Exact Raw-HTML Listing Reconciliation

- Corrected the first production G10 revise's reconciliation defect: the approved branded manifest contains raw HTML, while the draft/editor basis intentionally contains plain text. Listing-revise reconciliation now compares descriptions against the fresh provider's exact raw HTML with XML line-ending normalization only, and binds the raw-description digest into its result evidence.
- Strengthened all changed-field classification to distinguish exact after-state, provable before-state, and unknown drift. Any value matching neither approved state is now `partial`, so even `--accept-absent` cannot terminalize one-byte markup drift. Missing/non-provable raw description state fails closed.
- Added Inventory and Trading end-to-end branded-description reconciliation regressions, XML entity round-trip coverage through the real Trading serializer, one-byte HTML drift coverage, and explicit proof that partial drift remains unresolved. Production recovery reuses the existing job and attempt; it must never redispatch.

### 2026-08-26: Railway-Safe Schema-v4 Activation Path

- Packaged the existing reviewed migration-admin root marker in the Railway Docker image and added one strict nonsecret production configuration pinned to `/data/migration-state/product-pipeline-migration-v1.sqlite`, `usedcameragear.myshopify.com`, seller `usedcameragear`, and `EBAY_US`. The authenticated read-only migration projection now receives that exact config path; server startup still never opens or upgrades the store.
- Preserved every existing configuration, exact-scope confirmation, durable-path, permission, schema/catalog, audit-chain, and provider-isolation check. Added focused coverage for the shipped production config/root marker and for a populated schema-v3 → v4 upgrade that preserves order ownership, watermark, cursor, observation, resolution, link, intent/job/attempt/reconciliation, and target-effect state while retaining the one-hour clamp, strictly-greater eligibility, duplicate denials, and failure atomicity.
- Corrected the migration/order runbooks for schema v4 and documented the Railway backup → verify → exact-scope upgrade → verify ceremony. G10 Draft 1 and its exact branded-description preflight are complete with zero writes; live dispatch remains a separate human operator action after the production store is backed up and verified at v4.
- Verification: focused migration-admin/schema-upgrade tests passed (26/26), `tsc --noEmit` passed, the complete Vitest suite passed (76 files / 832 tests), and the tracked production build completed successfully.

### 2026-08-25: Inert G17 Fulfillment/Tracking Ceremony

- Added explicit migration-store schema v4, widening Production for exactly the Class-B `fulfillment` responsibility while `mapping` and `feedback` remain denied. Fulfillment requires the durable Marketplace Connect → paused → ProductPipeline evidence chain; target-effect observations and attempt resolution now bind fulfillment reconciliation.
- Added standalone `fulfillment-tracking-admin` (`establish-ownership`, `preflight`, `dispatch`, `reconcile`). It reads one exact Shopify order and eBay order, accepts only one successful complete-order Shopify fulfillment with one tracking number, and can issue exactly one eBay `createShippingFulfillment`. Partial/split shipments, pagination, stale or replayed manifests, existing eBay fulfillments, and absent ownership fail closed.
- The CLI is not mounted by the server, webhook, scheduler, worker, or legacy CLI. Tracking remains process-only and is never printed or stored raw. No provider write or Marketplace Connect change was performed. Operator runbook: `docs/FULFILLMENT_TRACKING_DISPATCH.md`; remaining gates include G10 if still pending, schema-v4 Production upgrade, MC fulfillment-off evidence, ownership, and supervised real shipments.
- Verification: focused G17/migration matrix 7 files / 65 tests passed; TypeScript no-emit and production build passed; compiled exact-target CLI help/redaction and source/dist parity passed; independent final safety review returned GO with no P0/P1/P2. Full suite: 820 passed / 9 failed, all in the known environmental `credential-admin` filesystem/permission class (no G17 regression). Preflight, dispatch, and reconcile require the exact Shopify order GID, Shopify fulfillment GID, and eBay order ID. The hardened dispatch and migration-store intent boundary both require the existing durable Shopify/eBay order link; schema v4 admits only one fulfillment intent per exact linked order pair. Deterministic job/attempt IDs make interrupted dispatches recoverable, and reconciliation binds the complete observed eBay effect rather than mutable Shopify tracking.

### 2026-08-24: Replacement Roadmap and Gap-Audit Goals G16–G21

- Audited the goal board against Marketplace Connect's full behavior; three unscoped gaps became goals: **G17 fulfillment/tracking sync** (Shopify shipment → eBay tracking; not built; hard prerequisite for MC removal), **G18 steady-state automation with guardrails** (the explicit policy decision to relax ceremony-per-write for routine ops, per-responsibility user approval, kill switch), and **G16 first production create + end/relist dispatches**. Also added **G19 monitoring/daily digest**, **G20 backups/restore rehearsal**, **G21 MC decommission with preconditions and explicit non-goals**; **G6** folded (parity evidence now accrues from operational artifacts).
- New `docs/REPLACEMENT_ROADMAP.md`: the ordered six-phase master path (listing proof → price/inventory takeover → order shadow/cutover → fulfillment → automation/ops → uninstall MC) with per-phase exit checks and USER/AGENT ownership labels; router entry added. Documentation-only change.

### 2026-08-24: Goal Board Refresh — G10–G15 Added, Stale Statuses Corrected

- `PROJECT_BRAIN.md` Section 14 gained the 2026-08-24 update: G3/G4 marked done (production save exercised, slices deployed), G7/G8 folded into the new activation goals, G1 re-confirmed open with the 2026-08-20 auth-repair evidence noted.
- New directed goals with statuses and authorization boundaries: **G10** first production listing-revise dispatch (ready, operator-gated), **G11** price takeover (ready, user-gated), **G12** inventory takeover (ready, user-gated), **G13** order takeover — shadow phase active, cutover sequence defined, L11 absolute governs, **G14** eBay Business Policy slice (deferred to 2026-09-01, reminder scheduled), **G15** branded description rollout (per-dispatch adoption; versioned template immutability rule).
- Priority order recorded: G10 → G11 → G12 → G13-cutover, G1 when the user can participate. Documentation-only change.

### 2026-08-20: Project Brain v2 — Task Router, State Snapshot, Learnings Log, Per-Agent Entry Files

- `PROJECT_BRAIN.md` gained Section 15 (task router index — agents read only what a task needs, plus the mandatory self-building duty), Section 16 (state of the system as of 2026-08-20), and Section 17 (append-only learnings log L1–L11: auth-secret rotation trap, Railway volume/ephemerality, census facet gaps, eBay active-content rules, `eBay-<id>` dedup key, environmental test failures, agent worktree base-drift, token scopes, shared HTML allowlist, deploy-queue diagnosis, and the structural no-historical-orders guarantee).
- New thin entry files pointing every coding agent into the brain: `CLAUDE.md` (Claude), `GROK.md` (Grok), `.cursorrules` (Cursor); `AGENTS.md` (OpenAI convention) §0 now routes through Section 15 and carries the self-building duty. Identical substance: protocol pointer, four safety absolutes, conventions, self-building rule.
- Documentation-only change; no runtime behavior touched.

### 2026-08-19: Marketplace Connect Replacement Waves 1–2 — Schema v3, Full Writer-Slice Build-Out, Activation Runbook

User authorization (2026-08-19): bring ProductPipeline to complete Marketplace Connect capability — listing management, price sync, inventory sync, and eBay→Shopify order import — with exactly one absolute prohibition: never import or backfill historical orders. All work merged and deployed via PR #21 (wave 1) and PR #22 (wave 2); `main` = `2bcadc9`. **Zero provider dispatches executed; every writer remains behind execution-time operator ceremonies; the HTTP writer quarantine is untouched.**

- **Wave 1 — migration-store schema v3 (`marketplace_connect_replacement_v3`).** Production allowances widened to exactly six actions (`revise_ebay_listing`, `create_ebay_listing`, `end_or_relist_ebay_listing`, `update_ebay_price`, `update_ebay_inventory`, `import_shopify_order`). Class A listing responsibilities (create/revise/end-relist) keep truthful paused genesis with a marketplace_connect genesis permanently rejected; Class B responsibilities (orderImport/price/inventory) require staged marketplace_connect→paused→product_pipeline ownership transitions carrying MC-disabled evidence digests. The no-old-orders prohibition is structural: the production order watermark is valid only within one hour of establishment (enforced in both the SQL trigger and the TypeScript guard), eligibility is strictly-greater, and there is one watermark per scope forever. New append-only `target_effect_observations` table binds attempt resolutions for the four non-order writer responsibilities; mapping/fulfillment/feedback denials unchanged; explicit `migration-admin upgrade` path with catalog-digest confirmation; dist-parity and root-boundary regressions updated deliberately.
- **Wave 1 — Trading-model revise adapter.** `listing-revise-admin` extended with a bounded ReviseFixedPriceItem adapter (IAF token, compat 1349, SITEID 0) carrying a structural no-StartPrice/no-Quantity assertion, extending G4 coverage to the 107 legacy Trading-model listings per the G5 strategy; `--offer-id none` denotes offer-less Trading targets. Transient in-memory eBay user-token providers (refresh-grant exchange, exact-scope-echo, fail-closed) added for all dispatch CLIs.
- **Wave 2 — `src/listing-lifecycle-admin/`.** Create ceremony (inventory item PUT → offer POST → publish POST) with durable `CREATE_OFFER_UNPUBLISHED` artifact handling so an interrupted create is resumed, never re-created blind; end/relist ceremony (Trading EndFixedPriceItem or inventory withdraw by listing model). Runbook: `docs/LISTING_LIFECYCLE_DISPATCH.md`.
- **Wave 2 — `src/price-inventory-admin/`.** `establish-ownership` requires `--baseline-evidence` plus `--mc-disabled-evidence`; `plan` emits a deterministic drift manifest (`{field, before, after}`) whose digest the operator must echo at dispatch; adapters are `bulk_update_price_quantity` (Inventory model) and ReviseInventoryStatus (Trading model) with structural price↔quantity cross-contamination assertions. Runbook: `docs/PRICE_INVENTORY_DISPATCH.md`.
- **Wave 2 — `src/order-import-admin/`.** Ownership and clamped-watermark ceremonies; `poll` uses its own token exchange scoped to exactly `api_scope + sell.fulfillment`, caps at 3 pages / 50 orders, and records PII-free observations only; `import` handles one order per invocation, pre-checks the Shopify `eBay-<id>` dedup tag (linking instead of creating on a hit), preflights the `write_orders` app scope fail-closed (`IMPORT_SHOPIFY_WRITE_SCOPE_MISSING` — the current app version `productpipeline-read-only-8` is read-only), and post-verifies before recording the order link; `confirmed_missing` is never automatic for orders. Runbook: `docs/ORDER_IMPORT.md`.
- **Activation.** New `docs/ACTIVATION_RUNBOOK.md`: the single ordered operator sequence for taking over each responsibility (store init/upgrade to v3, the G3 one-click signed-in save, listing ceremonies, MC toggle-off evidence → price/inventory takeovers, `write_orders` app release + MC order-import-off → watermark within the one-hour clamp → per-order import) and the checklist of user-only steps. All ceremonies run on the Railway box; this repo and agent containers hold no credentials.
- Verification: TypeScript `--noEmit` clean; full suite 66 files, 714 passed / 11 failed, where the 11 are the known pre-existing environmental `src/credential-admin` failures reproduced on the clean base. `PROJECT_BRAIN.md` Section 14 updated with the 2026-08-19 authorization and goal-status changes.

### 2026-08-14: Listings-Management Track — G3 Save-Path Proof, G4 Listing-Revise Dispatch Slice, G5 Management-Model Strategy

Goal-board track G3 → G4 with G5 alongside (user priority: push and manage eBay listings from ProductPipeline). All work is source, local-test, and documentation only: **no provider dispatch executed, no deployment, no Marketplace Connect change, and zero external writes.**

- **G3 — local draft save path exercised end to end.** New committed regression `src/server/routes/listing-draft-save-exercise.test.ts` drives the exact mounted middleware chain (real rate limiter, real HS256 App Bridge session verification for the pinned store using a locally-minted signing secret, real writer-quarantine middleware, real bounded JSON parser, real service) against a real on-disk listing-control store initialized and verified by the real `listing-control-admin`. Proven and recorded in `docs/LISTING_DRAFT_SAVE_EXERCISE.md`: 401 for missing/forged/wrong-audience tokens, one bounded authenticated append (revision 1, server-derived actor, matching store row), `409` stale rejections for both replay and remote-drift-with-correct-CAS, revision-2 CAS chain, `423` for noncanonical siblings, and a clean admin `verify` plus valid audit chain. The only substituted dependency is the live workspace read (provider credentials never enter tests). The one-click signed-in Production save remains a documented operator step.
- **G5 — Trading-vs-Inventory strategy (`docs/LISTING_MANAGEMENT_MODEL_STRATEGY.md`).** 107 of 112 active listings are legacy Trading-model objects with no Inventory-API surface, and no Trading write call exists anywhere in source. Recommendation: hybrid with migration deferred — manage `inventory_offer` listings now (G4 scope), keep Trading listings untouched under the incumbent (migration is irreversible and Marketplace Connect's behavior against a migrated listing is unverified), and gate any migration behind a per-listing risk classification, re-verified platform constraints, and a one-listing canary; an interim Trading revise adapter is a separate future slice if business need demands it.
- **G4 — listing-revise dispatch slice built (not dispatched).** Migration-store **schema v2** narrows exactly four production denials to admit only the reviewed slice: `revise_ebay_listing` intents; a `listingRevise` ownership chain with truthful `paused` genesis (a Marketplace Connect owner for listingRevise is permanently rejected — it was never verified); `production_canary` zero-write post-dispatch reconciliation runs for listingRevise; and a listingRevise attempt-resolution predicate bound to the new append-only `listing_revise_observations` table. Order watermark/backfill/creation and price/inventory/mapping/fulfillment/feedback denials are unchanged, mirrored in TS guards, SQL triggers, the read-only projection, and the server migration-state reader. Upgrading a v1 store is explicit-operator-only via new `migration-admin upgrade` (exact scope-digest confirmation; verified v1 history and catalog digest required; one immediate transaction; full re-verification; tamper-detection regressions). See `docs/MIGRATION_STATE.md`.
- New isolated `src/listing-revise-admin/` CLI (standalone compiled entrypoint, never imported by the server): `preflight` prints the deterministic manifest (field-level before/after, preserved price/quantity, manifest digest) derived purely from the stored draft revision; `establish-ownership` records the paused→product_pipeline listingRevise chain once with an operator evidence digest; `dispatch` is the one action — exact catalog row, SKU, listing id, offer id, revision digest, and manifest digest must all match — running fresh staleness gates, durable intent/single-use approval/job/attempt records, a raw-resource round-trip with binding and byte-exact price/quantity preservation assertions, at most two bounded PUTs (`inventory_item/{sku}`, `offer/{offerId}` on `api.ebay.com` only), an immediate post-action verification read, a reconciliation run + target observation, and terminal resolution; `reconcile` re-runs verification for an outstanding job and never records `confirmed_missing` from mere propagation delay (explicit `--accept-absent` only; provider-reported failure is the one auto-confirm path). Dispatchable fields exclude `condition` (enum mapping unreviewed) and can never include price/quantity/item-specifics/identifiers. Runbook: `docs/LISTING_REVISE_DISPATCH.md`; Help Center article added.
- Verification: new suites `src/migration-store/__tests__/listing-revise-slice.test.ts` (production lifecycle end-to-end, every-other-surface-still-denied matrix, observation/resolution mismatch rejection, v1→v2 upgrade + tamper refusal) and `src/listing-revise-admin/__tests__/listing-revise-admin.test.ts` (happy-path dispatch with payload assertions, stale/wrong-target/no-ownership denials, both replay-denial layers, provider-failure `confirmed_missing`, boundary-import regressions) plus the G3 exercise. Full run in this container: 58 files, 626 passed / 9 failed — the 9 failures are **pre-existing** `credential-admin` failures reproduced identically on clean `f0ca053` (environmental to this container's filesystem; that code is untouched by this work). TypeScript `--noEmit` and the production build pass. Not merged, not deployed; the first live dispatch requires the operator ceremony in the runbook.

### 2026-08-14: Coordinator Goal Board Added to Project Brain

- Added `PROJECT_BRAIN.md` Section 14: a coordinator-facing goal board (G1–G9) synthesizing the 2026-08-11 coordinator/agent session log with the current repository state (updated through `main` = `f0ca053`).
- Recorded stale-record corrections: incident `SCR-2026-08-14-001` (goal G1) has advanced — the merged diagnostic was deployed on `63bce306-5455-4c77-af7e-f441f4684b0b` and returned only `file-permissions-denied` with every database/provider/credential/commerce effect counter zero; reviewed repair commit `c7835a4` is on PR #19 awaiting integration, merge, deployment, and one live run, so the incident remains open. The eBay Sandbox `pptest` Test Lane's final state is unknown in this repository and needs reconciliation or formal retirement (goal G2).
- Recorded the user's stated priority — using ProductPipeline to push and manage eBay listings. G4 (provider listing-revise slice) is authorized to build with the priority track G3 → G4 plus G5; each actual eBay dispatch still requires a one-action exact-target operator approval, and order-responsibility goals remain gated and last.
- Each goal carries its own status, prerequisites, and authorization boundary; the board authorizes no execution by itself. Documentation-only change — no application code, runtime behavior, provider system, or deployment was touched.

### 2026-08-14: Fixed-Purpose Shopify Database Permission Repair Candidate

- Added one direct-only, option-free `repair-shopify-credential-database-permissions` command for the exact Production Railway project/environment/service, ProductPipeline app, and `/data/ebaysync.db`. It remains unmounted and fails before filesystem access unless listing-control and rotation acknowledgements plus the rotation refresh token are absent and exact operator-supplied one-replica/one-volume assertions are both `1`.
- The repair binds the fixed target with `lstat`, one `O_RDONLY`/`O_NOFOLLOW` descriptor, and exact device/inode/type/link/UID/GID/size proof; separately binds and validates the private parent; and denies SQLite sidecars. A source/runtime fence proves the current Dockerfile has no `USER` override and Railway runs the same image directly; the command therefore requires the release's exact effective-UID-`0` contract and keeps file/parent UID/GID stable. It privately retains only the original mode, bounded size, content digest, and mtime.
- Its only intended state change is descriptor-bound `fchmod(0600)`, followed by database and parent descriptor sync. It proves the same identity/owner/size, unchanged content digest/mtime, fixed-path identity, mode `0600`, and sidecar absence before close. It has no raw/path chmod, shell/spawn, SQL/token-value, provider/network, credential, database-content, or commerce-write capability.
- Any pre-change failure reports zero permission metadata writes. The implementation contains exactly one metadata-write call, the descriptor-bound `fchmod(0600)`, and has no automatic rollback or restore path. After that call is invoked, every error, close ambiguity, concurrent mode/owner/group/identity change, growth, content drift, or other boundary change reports an unknown outcome with one or unknown effect truth and leaves later state untouched. Classification requires the option-free read-only diagnostic, health, and an expected DB-backed read; the repair is never blindly retried.
- Added adversarial exact-binding/topology/no-authority, target and parent identity, atomic substitution, UID/GID/effective-UID, concurrent `0666`/`0400` modes, group-bit ownership drift, bounded growth/no-extra-read, sidecar timing, sole-fchmod, fsync, fstat, read/digest/mtime, close, no-rollback, redaction, no-wrapper, import, process, and capability-boundary coverage. Added the operator runbook, incident truth, writer-quarantine statement, and Settings help.
- Independent review returned HOLD on frozen manifest `9dea1b13eb22b65bfe79eb72a7f245af4e94c51168dd30bf54892223e85779c0` because rollback omitted a mode CAS and GID and could hash concurrent growth. The revised `337381468d3d316b940624e9d94c2f1eafce04f7634a978a11f6a394b298bd37` manifest was also HOLD: its userspace `fstat` then `fchmod` restore sequence was still non-atomic and could overwrite a concurrent third mode. The final revision removes every automatic rollback metadata write and state. Both fresh independent reviewers returned GO with no P0/P1 on exact frozen manifest `fed26023563a49c1f8b4be10dce5d6ea41bad8a5bbf2c7958150af522d073f4c`; all prior verdicts remain bound only to their older bytes.
- Local verification passes the complete 6-file / 142-test credential-admin matrix, the full 56-file / 667-test repository suite, TypeScript no-emit, the Production build, independent temporary TypeScript compile parity for credential-admin and Help output, clean direct compiled help and malformed-argv redaction, absent npm wrapper, one-fchmod/no-rollback and no-shell/network/token/SQL/path-chmod/import scans, post-build focused regressions, and whitespace checks. These are local source/build proofs only; earlier snapshot reviews do not apply.
- The independently reviewed candidate was committed and pushed as `c7835a47deae1cc46cb598fadedd06f0d4d26200` on PR #19. Its rebase integration, merge, deployment, repair-only topology variables, one live repair invocation, and post-repair diagnostic/health/DB-backed-read proof remain pending. No provider, Railway, Production database, credential, token, proposal, listing, order, price, inventory, Marketplace Connect, or Lightspeed mutation was performed by this implementation work.

### 2026-08-14: Read-Only Shopify Credential Database Diagnostic Candidate

- Added one option-free `credential-admin diagnose-shopify-credential-database` command for the exact Production Railway project/environment/service, ProductPipeline Shopify app, and fixed legacy database. It requires `NODE_ENV=production`, the exact nonsecret runtime pins, and an absent listing-control writer acknowledgement; it accepts no path, identity, credential, or repair option.
- The diagnostic opens no provider connection and never queries, selects, serializes, or outputs token values. It keeps the fixed file open through one verified `O_RDONLY`/`O_NOFOLLOW` descriptor, copies a bounded snapshot into private memory, and gives SQLite only that memory snapshot rather than a path. It proves source-content, descriptor/path identity, and sidecar stability again after SQLite closes, then closes the descriptor and clears its explicit buffers. A clean WAL-header main database is inspected without filesystem sidecar creation by changing only the private snapshot header.
- The diagnostic and rotation store now share one exact mutation-compatible `auth_tokens` verifier and the exact compare-and-swap SQL. The verifier checks normalized canonical `sqlite_schema.sql`, ordinary rowid/non-STRICT storage, exact `table_xinfo` columns/defaults/visibility, the full ascending `BINARY` unique-platform autoindex shape, no triggers/foreign keys, and compilation of that shared CAS. Token-blocking CHECK constraints, generated/hidden columns, STRICT/rowid changes, and index collation/order changes fail before any provider credential request.
- Output is one frozen redacted object containing booleans, a fixed first-failing stage, and explicit zero database writes, provider network requests, provider credential mutations, and external commerce writes. It returns a nonzero exit for a denied stage and never emits a path, token, secret, row value, digest, provider body, driver error, filename, or sidecar suffix. The command remains standalone and unmounted.
- Removed the unsafe `credential-admin` npm script because npm reflects raw malformed argv before the compiled entrypoint can redact it. The runbook supports only direct option-free compiled `node dist/credential-admin/index.js ...` invocation. Added package-wrapper sentinel coverage alongside direct compiled parser/redaction tests.
- An initial independent review returned HOLD with five P1 findings: path-open SQLite created WAL sidecars, descriptor/path substitution could change the inspected inode, mutation-blocking noncanonical schema could verify, npm reflected raw argv, and descriptor failures used conflated stages. This revision remediates all five with deterministic clean-WAL, atomic-substitution, CHECK/generated/STRICT/index-shape, exact open/fstat/close, package argv, redaction, and no-mutation regressions. Fresh independent adversarial review returned GO with no P0/P1 on frozen 29-path manifest `c0a55f38073ca52c138c83635464f168e9245cd7a8c2fc58821ff0a31bf26e28`.
- Local remediation verification passed the complete 5-file / 98-test credential-admin matrix, the full 55-file / 623-test repository suite, TypeScript no-emit, the Production build, compiled direct-entrypoint help/malformed-argv redaction, absent npm-wrapper sentinel, and whitespace checks. Independent review confirmed those gates plus source/dist parity. The diagnostic was then merged as `a50ecfaa0e06cd4d215aba37c0858bf116b8f17c` and deployed on `63bce306-5455-4c77-af7e-f441f4684b0b`, one replica.
- Public health at `2026-08-14T21:40:06.140Z` reported `ok`, `shadow-read-only`, external writes false, and historical backfill false. A direct Production diagnostic run shortly afterward returned only `file-permissions-denied`: target present, regular, non-symlink, single-link, nonempty, bounded, and not mode `0600`; all later checks were unperformed and every database/provider/credential/commerce effect counter was zero. No exact command timestamp was separately captured. The result identifies only the first local boundary and authorizes neither repair nor token rotation.
- Shopify app version `productpipeline-read-only-8` (`1090140569601`) was released with exact `read_products`, `read_orders`, `read_inventory`, and `read_fulfillments` scopes; the merchant approved Update and the signed-in embedded app loaded. No Shopify access-token rotation, Production database write, proposal activation, listing/order/price/inventory write, Marketplace Connect change, or Lightspeed effect occurred.

### 2026-08-14: Shopify Already-Staged Credential-Recovery Decision

- Recorded the incident-only recovery exception for `SCR-2026-08-14-001`: a clean Shopify secondary secret and protected Railway new-primary/old-previous values were already committed while active deployment `259f4262-0943-4c26-a47b-6b722f73fc75` still runs revision `234e0cb4de8aeafe494492f7039317915969b9aa` with its old-primary snapshot.
- This documentation authorizes no execution. A direct candidate deployment is permitted only after draft PR #15's incident-state documentation is independently reviewed and a fresh canonical cutoff no more than one hour ahead satisfies the exact release, authentication, webhook, topology, quarantine, and dispatch-window gates.
- Rollback to deployment `259f4262-0943-4c26-a47b-6b722f73fc75` is allowed only before the provider token-rotation request. At or after that request, or after old-secret revocation, the runbook requires forward reconciliation rather than rollback, restore, or blind retry.
- Runtime source, compiled output, and package metadata remain unchanged from `3309dfd`; this documentation amendment performed no provider, Railway, database, or commerce mutation.

### 2026-08-14: Shopify Credential-Rotation Safety Candidate

- Added exact-store inbound Shopify request verification with canonical HS256 App Bridge JWT validation and webhook HMAC validation across the primary secret plus one distinct optional previous secret. The previous-secret window is canonical, hard-capped at one hour, and ignored at cutoff without disrupting primary verification. Production and ambiguous environments now use environment credentials only; token acquisition remains primary-only and uses fixed redacted bounded transport.
- Added the standalone compiled `credential-admin` with option-free preflight, rotate, and verify commands pinned to the exact Production Railway project/environment/service, Used Camera Gear store/app, `/data/ebaysync.db`, and the canonical four read-only scopes. It is never imported or mounted by the server and has no provider commerce-write adapter.
- Rotation requires an active dual-verifier overlap and dedicated single-writer acknowledgement with at least 15 minutes remaining at the one no-retry provider dispatch. It verifies the current authority, creates a complete private mode-`0600` SQLite backup with bounded logical whole-database content proof, verifies the fresh authority, compare-and-swaps only the exact Shopify row in an `IMMEDIATE` transaction, reopens read-only, and verifies the committed token. The temporary dashboard refresh token is never persisted to the database or token row; its protected Railway variable remains operator-managed until explicit cleanup.
- Added fixed value-free failure codes, explicit output truth for one provider credential mutation versus zero external commerce writes, adversarial source/compiled tests, the operator runbook, release-maintenance incident `SCR-2026-08-14-001`, and concise Settings help that keeps credential controls out of the app.
- Local verification passed the focused 8-file / 88-test security suite, full 54-file / 582-test suite, TypeScript no-emit check, Production build, compiled command help and malformed-argument redaction checks, and whitespace checks. The source/build candidate was committed and pushed as `3309dfd` on draft PR #15 and independently source-reviewed GO; it is not merged, deployed, or live-verified. The source work performed no provider, Railway, Production database, Marketplace Connect, or Lightspeed mutation.

### 2026-08-14: Local Draft Production Initialization and Description-Cap Incident Closure

- PR #10 merged the local listing-draft workspace to `main` as `e0d59cd904209c30e815f6cf6a2e4e784208efc5`. Railway deployed that exact revision, and public `/health` served it at `2026-08-14T15:55:08.152Z` with `shadow-read-only`, external writes disabled, historical backfill disabled, and a null order watermark.
- On the existing one-replica Railway service, the `/data/product-pipeline` parent was created mode `0700`; `/data/product-pipeline/listing-control.sqlite` was explicitly initialized and verified as schema version 2, `local_draft_only`, mode `0600`, with `externalWritesPerformed: 0`. Runtime did not initialize, migrate, or repair it.
- Created and verified the pre-draft baseline backup `/data/product-pipeline/backups/listing-control-initial-e0d59cd.sqlite` (mode `0600`, 114,688 bytes, SHA-256 `40c89f9e9beeac1ac36c33822ca59b3cc9057b99d062811b79cb00c6e88b4fc7`). This proves a verified local-store baseline only, not Shopify/eBay state.
- Live signed-in verification then found an open read-path incident: the exact listing workspace returned `503` after successful eBay reads because a local artificial 100,000-byte description validator rejected valid Production descriptions of 147,595 and 144,209 bytes. The failure occurred during local response parsing; it performed zero provider writes and did not change the initialized draft store.
- Local repair candidate is complete and independently reviewed: description parsing and store validation now share an exact 500,000-Unicode-code-point / 2,000,000-UTF-8-byte limit while the separate total-response bound remains fail-closed. Regressions preserve a 150 KiB description, accept the exact 500,000-code-point boundary, reject overflow/control input, preserve a 300 KB inherited description through save/reopen/audit/integrity checks, and retain the smaller non-description caps. The full 48-file / 504-test suite, `npm run build`, and `git diff --check` pass.
- PR #11 committed the repair as `bab71a5` and merged it to `main` as `789dc7782cea5da33a5fddd8617d1c364cbb783e` at `2026-08-14T16:11:47Z`. Railway deployment `623f7eca-74ae-4ff8-8bec-99a761767793` succeeded with one replica and the `/data` volume; public `/health` served the exact merge at `2026-08-14T16:13:06.046Z` with shadow read-only mode, external writes false, and historical backfill false.
- Post-deploy admin verification returned schema version 2, `local_draft_only`, and `externalWritesPerformed: 0`. In the signed-in app, Aputure variant `gid://shopify/ProductVariant/54881767358755` / SKU `APD0170A3B-OB` / eBay listing `147232036779` opened a complete Mapping, Listing, Content, and Delivery workspace with a description summary and Edit control. No Save was clicked and no provider write occurred. LWI-2026-08-14-001 is closed; the closure evidence and bounded next-task handoff are in `docs/LISTING_WORKSPACE_INCIDENTS.md`.
- Continue from the clean worktree `/Users/chrismaxwell/Documents/Codex/2026-08-11/project-pipeline/work/product-pipeline-modern`, fetch `origin/main`, and inspect status before editing. The sibling `work/product-pipeline` checkout contains unrelated dirty work and must not be reset, cleaned, or staged into this release line.

### 2026-08-13: Authenticated Local Listing Draft Workspace (Source Candidate)

- Added authenticated `GET /api/listing-draft?id=...` and exact `POST /api/listing-draft` for an append-only local-draft workspace. The server derives trusted Shopify/eBay identity from a fresh exact-account workspace, binds saves to semantic source/eBay digests plus the latest revision, and records the verified Shopify-session actor. Stale facts or concurrent revisions require reopening the item.
- Added concise Edit, Preview, and Save draft controls for title, category, condition, condition description, plain-text description, bounded image URLs, fulfillment/payment/return policy IDs, and merchant location. Price and quantity remain visible but read-only under Marketplace Connect; item specifics and identifiers remain comparison-only.
- Kept Apply, Approve, Publish, provider writes, mapping writes, price/inventory/order sync, token persistence, Marketplace Connect changes, and automatic actions absent. Exact local append is the sole non-read quarantine exception; every other non-read API request remains denied.
- Upgraded the dedicated listing-control store contract to canonical schema version 2 with immutable revision provenance. Runtime requires an existing exact-scope regular `0600` store, never creates/migrates/repairs it, and enables saves only with the explicit single-writer assertion.
- Added explicit `listing-control-admin init|verify` operations and `docs/LISTING_CONTROL_ADMIN.md` for the intended Railway `/data/product-pipeline/listing-control.sqlite` path, private-parent permissions, single-replica/one-volume topology, backup/restore, and fail-closed recovery gates. A read-only Production preflight found the intended parent and database absent and the new environment variables unset; this entry therefore makes no deployment/configuration/UI claim.
- Updated the writer-quarantine, listing-control model, project brain, and Help content to distinguish local draft persistence from external commerce writes. Source/build/tests/deployment and signed-in embedded behavior remain separate release evidence.

### 2026-08-13: Continuous Listing Reconciliation and Mapping Workspace

- Expanded Listings from a positive-stock intersection into a union reconciliation view: positive-stock Shopify variants, zero/unknown-stock Shopify variants with eBay state, and unmatched or SKU-less active eBay listings all remain visible. Blank, duplicate, and near-collision SKUs do not auto-map.
- Added a server background refresh every 60 seconds, verified Shopify webhook invalidation, browser polling every 30 seconds, and a five-minute fail-closed freshness limit. A known refresh failure downgrades the prior snapshot to **Unknown** immediately. The UI now says **Active**, **Not listed**, **Needs attention**, or **Unknown**; stale or failed evidence cannot remain Active or Not listed.
- At that release, added an exact GET-only listing workspace that verifies current eBay Trading detail and, where applicable, the Inventory item and Offer. It shows the Shopify variant -> exact SKU -> management model -> offer -> public listing mapping and current listing/content/delivery fields. Price and inventory identify Marketplace Connect as their verified writer; listing and mapping ownership remain explicitly unverified.
- The live audit found 112 active Trading listings but only five Inventory items and five Offers, so the control model explicitly supports both legacy Trading and Inventory/Offer listings.
- At that release, added a separate, explicitly initialized, append-only listing-control draft store with immutable revisions for the initial bounded field set and audit verification. It was deliberately unwired from routes, credentials, providers, approvals, and commerce writers; no application runtime path could use it to authorize a publish.
- At that release, kept Marketplace Connect as the price, inventory, and order writer and quarantined every non-read `/api` request. The newer source candidate preserves those external-writer boundaries while adding only the exact local-draft append described above.
- PR #8 merged to `main` as `6a8918677478f919aead632b8d885c23cb6ab738`; Railway reported success and `/health` served that exact commit with shadow read-only mode, external writes disabled, historical backfill disabled, and the full writer quarantine enabled at `2026-08-13T23:20:16.302Z`. Signed-in embedded-app data rendering remains a separate operator verification after reload.

### 2026-08-13: eBay Seller Identity Pin Incident and Repair

- During the first complete live-catalog audit, the reader stopped at fixed phase `LISTING_CATALOG_TRADING_CAPTURE_FAILED`: its stale expected seller was `usedcam-0`, while strict Production Trading `GetUser` observed `usedcameragear`. The catalog failed closed before projection, returned no partial status, performed zero external writes, and did not log, return, or persist credential material.
- Independent signed-in eBay evidence resolved the contradiction: item `147502608418` showed **Your item is for sale** and **Revise listing**, the public store was **Used Camera Gear**, and the seller messaging URL identified `requested=usedcameragear`. That proof matches Trading `GetUser`; the earlier `usedcam-0` Marketplace Connect label is now explicitly historical/stale evidence.
- Updated the exact seller pin to `usedcameragear` without weakening the gate. Focused regressions require the corrected seller and explicitly reject both the stale `usedcam-0` identity and an unrelated seller before any catalog result can be published.
- The corrected same-source predeployment audit then completed in 7,515 ms with zero external writes: Shopify captured 2,026 variants across 21 pages and retained 176 positive-stock variants; the exact join classified 111 Active, 44 Not listed, and 21 Needs attention. eBay captured 112 active entries in one Trading page, five Inventory items in one page, and five Offers across five per-SKU pages. These are point-in-time read counts, not deployment or ownership-transfer proof.

### 2026-08-13: Complete Live In-Stock Listing Catalog

- Added an authenticated, read-only catalog that captures a complete timestamped Shopify variant inventory and includes only variants with available inventory above zero.
- Joined exact raw SKUs against complete eBay Trading active listings plus Inventory API items and offers. `Not listed` is returned only when all complete sources prove no active or unpublished eBay artifact; missing, duplicate, near-collision, non-active-product, and ambiguous artifact states require attention.
- Added strict store/seller identity checks, bounded pagination and response limits, short-lived in-memory-only eBay authority, a 60-second single-flight snapshot cache, independent summary/coverage counts, exact-ID lookup, generic redacted failures, and no commerce mutation capability.
- Final predeployment verification passed 39 test files / 393 tests, TypeScript, the production build, and whitespace checks.

### 2026-08-13: Minimal Verified Listings App

- Added a credential-free, digest-bound snapshot of the verified Canon `CAN3570-U119` eBay canary and an authenticated read-only listings API. The API reports that the record is a historical verified snapshot, not a current remote read.
- Replaced the operator shell with five focused pages: Overview, Listings, Orders, Issues, and Settings. Listing rows and detail remain concise, keyboard accessible, responsive, and fail closed when the snapshot is unavailable.
- Kept all commerce writers quarantined. No order import, inventory or price sync, Marketplace Connect change, OAuth storage, or listing mutation is part of this release.
- Verified the complete 38-file / 355-test suite, TypeScript, and production web build before release. Added a concise Listings help entry.

### 2026-08-11: Isolated Authoritative-Read Capture Foundation

- Added an operator-run evidence-capture CLI with exactly `preflight`, `collect`, and `verify`. It requires a fixed ignored exact-identity configuration, an exact scope digest, a clean matching source revision, recent half-open order bounds, ephemeral environment-only read authority, and a pinned Ed25519 signing key.
- Added a pinned Shopify Admin GraphQL `2026-07` reader using three compiled query documents only. It verifies store/app identity and least-privilege scopes, traverses variants/inventory locations and recent orders, retains `Order.app` attribution, and strips customer/order-detail data.
- Added exact eBay identity, Inventory-item/offer, and bounded Fulfillment `GET` readers with no OAuth acquisition or refresh. Evidence explicitly covers Inventory-model records only and never claims a complete all-listings census.
- Added canonical signed mode-`0600` local artifacts, exact source-schema verification, streaming response caps, PII/secret rejection, and a strict independently signed Marketplace Connect attestation verifier. Marketplace Connect UI settings remain configuration evidence; price/inventory ownership requires stronger evidence, and order ownership requires Shopify creator attribution or support evidence.
- No collector configuration, ephemeral authority, or signing key was available in the task environment, so no live Shopify/eBay/Marketplace Connect capture occurred. No runtime route, commerce writer, order import, historical backfill, watermark, or cutover behavior changed. Historical artifact verification still needs an archived original configuration/public-key/build context.
- PR #4 merged as `57001ed777e5a75076cb159e306706eb7efd7d68`; GitHub reported the Railway deployment successful and the public health endpoint served that exact revision with the existing shadow-read-only/no-backfill/null-watermark policy. This is deployment identity and policy evidence, not source connectivity or parity proof.

### 2026-08-11: Inert Migration Administration and Read-Only Projection

- Added a separate `migration-admin` CLI with exactly `init` and `verify`: initialization previews without writing, requires exact account-scope digest confirmation, creates only inert scope/genesis state, and refuses replacement, unsafe paths, sidecars, placeholders, credentials, or non-null cutover intent.
- Added a redacted migration-store projection and request-time status reader. The mounted API/UI can show local control-plane counts and audit state only when explicitly configured; application startup still does not open or create the store, and no platform or writer capability was added.
- Preserved production denial: zero eligible orders, no historical backfill, no watermark, no ProductPipeline ownership transfer, no canary/cutover authorization, and no external-write support. Local verification remains separate from Shopify/eBay/Marketplace Connect parity.

### 2026-08-11: Inert Durable Migration-State and Fixture Read Contracts

- Added a dedicated, explicitly initialized migration-state persistence boundary separate from the legacy application ledger. It models exact platform/account identities, canonical responsibilities, versioned ownership, immutable exclusive order watermarks, separate monotonic cursors, stable idempotency intents, single-use approvals, execution jobs/attempts, reconciliation evidence, and a verified hash-chained audit.
- Made the production-scoped foundation deliberately inert: it may retain the accepted Marketplace Connect incumbent baseline and shadow evidence, but cannot establish a ProductPipeline order watermark, transfer ownership to ProductPipeline, consume an execution approval, reserve a writer job, or authorize an external write.
- Added incident-specific SQL and repository invariants for no historical backfill, one intent per account-scoped eBay order, atomic reservation, linked-order denial, post-dispatch outcome-unknown reconciliation, and tamper-detecting reopen checks. The store remains unwired from server startup, webhooks, schedulers, legacy CLI, credentials, and commerce adapters.
- Added a fixture-only shadow-read contract with exact account/host/path/query policy, HTTPS GET/HEAD-only requests, bounded pages/records/bytes, opaque seven-day order windows, redaction checks, and completeness proof. It has no default network transport or credential source and can never produce live or production-parity evidence.
- Added `docs/MIGRATION_STATE.md`, canonical shared responsibility names, and matching policy/evidence/UI projections. No live Shopify/eBay/Marketplace Connect access, production-data change, order import, listing mutation, watermark, cutover, or writer activation is part of this slice.

### 2026-08-11: Provenance-Bearing Parity Workflow and Shadow API Reduction

- Replaced the single-timestamp offline snapshot with a strict version-2 evidence contract carrying independent ProductPipeline, Shopify, eBay, and Marketplace Connect subjects, collection method, bounded query window, pagination/count proof, capture/as-of time, normalization/redaction versions, and dataset digest. Partial or unavailable evidence parses as a blocker rather than being inferred away.
- Added per-source and per-responsibility readiness, duplicate Shopify/eBay SKU blockers, stable-ID/status comparisons, and a pure unwired canary-readiness evaluator. The evaluator can describe prerequisites but can never authorize or execute a write.
- Reduced the mounted runtime API to authenticated migration status, projected local listings, and capability metadata. Production now requires a verified Shopify App Bridge session JWT for the exact app/store; Referer, Origin, query keys, and production API keys cannot authorize. Legacy order/customer/log/settings/test/remote-reader GETs are unmounted.
- Removed application-database initialization, migrations, settings/help/template seeds, and webhook receipt persistence from the mounted shadow server. Local status/listing views open only an existing SQLite ledger in file-must-exist, read-only, query-only mode.
- Updated the five-page UI to separate accepted ownership policy, source evidence, response time, and parity. Missing/partial/stale evidence is critical; local counts remain non-authoritative; no action beyond GET refresh is mounted.
- Redacted a legacy committed API key from current mapping files, made the former live mapping test network-inert, and reduced the checked-in Shopify app scope request to reads only. History still contains the former key and rotation remains an external owner decision.
- Added `docs/READ_ONLY_PARITY.md`. No live Shopify/eBay evidence collector, database migration, platform write, order import, historical backfill, Marketplace Connect change, credential rotation, or canary is part of this slice.

### 2026-08-11: Hard Writer Quarantine and Offline Reconciliation

- Added an immutable Marketplace Connect incumbent policy: ProductPipeline is hard-coded to shadow read-only, with no runtime override, no historical backfill, no order cutover watermark, and no external commerce writes.
- At that 2026-08-11 release, denied every non-read `/api` request, unmounted the legacy scheduler/cloud watcher, removed webhook dispatch and payload persistence, and reduced the legacy CLI to `status`.
- Gated low-level eBay non-read requests plus Shopify order/inventory adapters and legacy mutation services so direct imports cannot bypass the route and startup controls.
- Added read-only Overview, Listings, Orders, Reconciliation, and Settings migration surfaces with explicit Marketplace Connect ownership, quarantine status, proof limits, and operator-safe refresh/review actions.
- Added strict local snapshot reconciliation and hash-chained audit evidence. It uses no credentials, remote clients, or application database; always records zero external writes/no historical backfill/no order eligibility; and cannot establish live parity.
- Added focused tests and operator/help documentation. The merged application revision and public Railway health evidence are recorded in `PROJECT_BRAIN.md`; remote parity and every responsibility cutover remain separate evidence gates.

### 2026-08-11: Local-Only Operator CLI Foundation

- Added a separate operator entrypoint for local preflight, ownership reporting, and audit verification without importing the legacy CLI, credentials, database, server, platform clients, sync modules, schedulers, or watchers.
- Added strict shadow/read-only configuration validation that rejects writes, order import, historical backfill, an active cutover watermark, ProductPipeline writer ownership, wildcard allowlists, unknown fields, unsafe paths, and credential-like material.
- Added an append-only-by-tool, hash-chained local audit with lock, filesystem sync, full-chain verification, and explicit local immutability limitations.
- Added focused tests and operator documentation. The foundation commit by itself was not deployment, production-parity, or cutover evidence.

### 2026-08-11: Marketplace Connect Replacement Target and Test Lane

- Revised the canonical target from listing-only coexistence to a staged, operator-approved replacement for Marketplace Connect's Used Camera Gear eBay integration.
- Recorded the read-only Shopify walkthrough: Marketplace Connect currently imports all complete eBay orders and syncs price/inventory; ProductPipeline is reachable but exposes overlapping controls, historical local orders, AI/pipeline activity, and conflicting eBay status indicators.
- Added the ownership matrix, explicit order watermark, durable external-ID idempotency, single-writer, audit, reconciliation, canary, break-glass, and rollback gates.
- Defined separate sandbox/development and live-canary Test Lanes, with no historical backfill and no real Shopify-order writes in the current phase.
- Defined the simple five-page operator control plane and staged replacement plan. No application code, configuration, credential, deployment, or commerce-system mutation was made.

### 2026-08-11: Durable Project Brain and Narrowed Product Direction

- Added `PROJECT_BRAIN.md` as the canonical repository-local orientation and handoff document.
- Recorded the narrowed Marketplace Connect-style eBay listing-management purpose.
- Distinguished verified source behavior from deployment and live-system unknowns.
- Inventoried listing capabilities, order-sync safeguards and residual risks, and legacy AI/enrichment scope.
- Defined non-negotiable order-ownership, no-backfill, cursor, idempotency, approval, reconciliation, webhook, and audit safeguards.
- Added a staged architecture and decommission plan; no application code, configuration, runtime behavior, deployment, or commerce system was changed.

### 2026-02-25: End-to-End UI Fixes — Voting, Orders Filters, Sync Status
Improved end-to-end functionality to eliminate dead interactions and mismatches:
- **Feature Requests voting**: added vote tracking and API support; UI now shows vote counts and allows one vote per browser.
- **Orders page accuracy**: orders API now supports search/status/date filters and surfaces totals via eBay order data; UI status filters align with actual sync states.
- **Sync reliability**: order sync trigger now accepts body-provided dates, inventory status can be queried via GET, and background sync uses explicit `confirm=true`.

### 2026-02-24: Help Center — Seed Articles for All Shipped Features

Added a dedicated seed script for Help Center articles covering every shipped feature.

**What changed:**
- **`src/server/seeds/help-articles.ts`** (new): Standalone seed module with 16 articles across 5 categories (Getting Started, Products, eBay, Pipeline, Settings). Uses `INSERT OR IGNORE` so it's safe to run on every startup.
- **`src/server/index.ts`**: Calls `seedHelpArticles(rawDb)` on startup after other seeds.
- **`AGENTS.md`**: Added "Help Documentation Rule" — agents must add a help article whenever shipping a new feature.

**Articles added:**
- Getting Started: What is ProductPipeline?, How do I get started?
- Products: Review Queue workflow, drag-and-drop photo reordering, bulk photo editing, photo editor, image processing pipeline trigger
- eBay: List a product, change eBay category (searchable dropdown), condition descriptions (auto-populated from grades), eBay order sync + safety guards
- Pipeline: Automated pipeline (StyleShoots → Shopify → eBay), AI descriptions, pipeline settings
- Settings: Connect Shopify, connect eBay, edit condition descriptions

### 2026-02-23: eBay Listing Prep Page — Full Visibility Before Listing

Redesigned the "Approve & List on eBay" flow to give full visibility and control before creating a listing.

**What changed:**
- **`src/web/pages/EbayListingPrep.tsx`** (new): Full-page eBay listing preparation view.
  - Fetches system-generated preview data on load (calls existing `preview-ebay-listing` endpoint)
  - **All fields are editable before listing:** eBay title (with 80-char limit badge), price, category ID, condition dropdown (New/Like New/Excellent/Very Good/Good/Acceptable/For Parts), item specifics as key-value pairs (add/remove), condition description, photos (reorder with ↑↓, remove), description (textarea, HTML-aware)
  - **Business policies** displayed with IDs (not editable here — managed in eBay seller account)
  - **Real eBay-style preview:** Mimics the eBay listing page layout (title, price, photo gallery with thumbnail strip, condition badge, item specifics table, description, seller info)
  - **Photo management:** Thumbnail grid with #1 marked as MAIN, reorder/remove controls
  - **Sticky sidebar** with summary of all settings + two action buttons
  - **"List on eBay"** (primary) — sends all edited values as overrides to the API
  - **"Save as Draft"** — saves title/description to draft API + stores eBay-specific overrides (category, condition, aspects, price, image order) in localStorage, keyed by draftId; restored on next visit
  - **"Reload from System"** secondary action — re-fetches system defaults, discarding manual edits
  - Returns to review detail after listing or saving
- **`src/web/pages/ReviewDetail.tsx`**: "Approve & List on eBay" button now navigates to `/review/:id/ebay-prep` (no more small modal). Removed old modal and preview mutation code.
- **`src/web/App.tsx`**: Added route `/review/:id/ebay-prep` → `<EbayListingPrep />`
- **`src/services/ebay-draft-lister.ts`**: `listDraftOnEbay()` now accepts optional `overrides: ListingOverrides` — any field supplied overrides the system-generated value. New `ListingOverrides` export type.
- **`src/server/routes/drafts.ts`**: `POST /api/drafts/:id/list-on-ebay` now accepts optional body `{ title, price, categoryId, condition, aspects, description, imageUrls }` and passes them as overrides to the service.

**Safety:** Still single product, explicit click only. No auto-publish. No batch.

### 2026-02-23: Order Sync Safety Guards

Added multiple layers of protection to prevent duplicate Shopify orders from cascading into Lightspeed POS (repeat of the 2026-02-11 incident):

- **`src/sync/order-safety.ts`** (new): Central safety module — `SAFETY_MODE` rate limiter (default `"safe"`: max 5/hr, min 10s between creations), `findDuplicateByTotalDateBuyer()` third-layer duplicate detection, custom error types.
- **`src/sync/order-sync.ts`**: Dry-run is now the default (`confirm=true` required to create real orders). Three duplicate-detection layers applied before any creation. `SyncResult` now includes `dryRun` flag and `safetyBlocks[]` array.
- **`src/server/sync-helper.ts`**: `confirm` parameter added; dry run documented as default.
- **`src/server/routes/api.ts`**: `POST /api/sync/trigger` requires `?confirm=true` for live runs.
- **`src/server/routes/ebay-orders.ts`**: Safety comments on import endpoint; new `POST /api/ebay/orders/sync-to-shopify` requires `{ confirm: true }`.
- **`src/web/pages/EbayOrders.tsx`**: Critical warning banner about Lightspeed POS downstream impact.
- **`AGENTS.md`** (new at project root): Complete rules for agents/developers working on this codebase.

### 2026-02-23: Approve Draft → Create eBay Listing Flow

Built the end-to-end "list on eBay" workflow from the draft review queue:

**Backend:**
- New service: `src/services/ebay-draft-lister.ts` — single-product eBay lister
  - Builds eBay inventory item from draft content (title, description, images) with Shopify fallback
  - Ensures Pictureline inventory location exists (idempotent)
  - Fetches business policies, maps condition/category/aspects using existing mappers
  - Creates eBay inventory item → offer → publishes → saves `product_mappings` record
  - Updates `product_drafts.status` to `'listed'`, saves `ebay_listing_id` + `ebay_offer_id`
  - Logs success/failure to `sync_log`
  - Dry-run preview mode: builds full payload without calling eBay publish
- Two new API routes in `src/server/routes/drafts.ts`:
  - `POST /api/drafts/:id/list-on-ebay` — creates live eBay listing (single product, explicit click only)
  - `POST /api/drafts/:id/preview-ebay-listing` — dry run preview of what would be sent to eBay
- DB schema: added `ebay_listing_id` and `ebay_offer_id` columns to `product_drafts` table (auto-migrated on startup)

**Frontend (`ReviewDetail.tsx`):**
- "🛍️ Approve & List on eBay" button in the Actions sidebar card
- Confirmation modal with safety warning before listing goes live
- "Preview Listing" option loads dry-run payload inline in the modal
- Shows live eBay listing badge + "View on eBay" link after success
- Pipeline Status card updated with eBay listing step (green when listed)
- `statusBadge()` handles new `'listed'` status

**Safety:** NO batch, NO auto-publish. Single product, explicit user action required.

### 2026-02-18: Product Detail Page Redesign
Redesigned `ShopifyProductDetail` in `src/web/pages/ShopifyProducts.tsx` to match ReviewDetail quality:
- **Single CTA**: "Run Pipeline" appears only in page header (removed from Quick Actions and sidebar)
- **Removed Quick Actions card**: External links moved to page `secondaryActions`
- **Status badges in title**: TIM Condition and eBay status shown as compact badges next to product title
- **Pipeline as sidebar hero**: Pipeline progress tracker is now the top sidebar card
- **Beautiful empty states**: Photos section shows a dashed drop-zone with Drive search CTA when empty
- **Conditional cards**: TIM Condition and eBay cards only render when data exists (no empty cards)
- **Consolidated Details card**: Merged product info into a single compact card, tags shown inline
- **Subtle animations**: Fade-in animation on page load
- **Consistent spacing**: `gap="400"` throughout, matching ReviewDetail patterns
- **All functionality preserved**: No features removed, only visual reorganization
