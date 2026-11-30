# ProductPipeline

**Shopify ↔ eBay listing automation for UsedCameraGear.com**

## Start here

- **Setting up a teammate or a new computer?** Follow the [team onboarding guide](docs/TEAM_ONBOARDING.md) for account invitations, a clean clone, the local checks and the first Codex prompt.
- **Working on the project?** Read the root [AGENTS.md](AGENTS.md), the [brain maintenance protocol](PROJECT_BRAIN.md#12-agent-handoff-and-update-protocol) and the [latest dated handoff](PROJECT_BRAIN.md#current-handoff). Find implementation history under [Recent Changes](PROJECT.md#recent-changes).
- **Checking production?** ProductPipeline manages listings, price, inventory, fulfillment and new-order import through scoped operations. See the handoff for deployment evidence and open issues. Historical order backfill is prohibited.

## Earlier migration and CLI reference

The material below preserves the original migration tools and legacy commands. Use the onboarding guide for development and the brain's §15 task router for the runbook that applies to an assigned operator task.

## Safe Operator CLI and Reconciliation

The migration operator CLI is an isolated, local-only foundation for shadow configuration, responsibility ownership, strict offline snapshot reconciliation, and tamper-evident audit checks. It has no Shopify/eBay/Marketplace Connect client, application-database import, sync, publish, or mutation command.

```bash
npm run operator -- preflight --config config/operator-shadow.example.json
npm run operator -- ownership --config config/operator-shadow.example.json
npm run operator -- reconcile --config config/operator-shadow.example.json --snapshot .local/operator-reconciliation/snapshot.json
npm run operator -- audit verify --file .local/operator-audit/operator-cli.jsonl
```

The checked-in example intentionally reports unresolved ownership blockers outside the accepted order/price/inventory baseline. Passing a check proves only the declared local configuration or internally consistent supplied evidence—not remote identity, parity, deployment, or cutover readiness. See [`docs/OPERATOR_CLI.md`](docs/OPERATOR_CLI.md).

## Inert Migration-State Administration

The separate migration-state administrator has exactly `init` and `verify`. Its checked-in example contains an intentionally invalid seller placeholder and must be copied and corrected before use. `init` previews with no write unless the exact scope digest is repeated; `verify` preserves the existing database and never repairs it.

```bash
npm run migration-admin -- init --config config/migration-state.json --created-at <canonical-UTC> --json
npm run migration-admin -- verify --config config/migration-state.json --json
```

This command has no credentials, network, legacy-database, platform, sync, import, ownership, watermark, or execution adapter. See [`docs/MIGRATION_ADMIN.md`](docs/MIGRATION_ADMIN.md).

## Bounded Authoritative-Read Capture

The separate evidence-capture CLI has exactly `preflight`, `collect`, and `verify`. Its checked-in configuration example is deliberately invalid; the real exact-identity configuration and every authority value remain ignored or environment-only.

```bash
npm run evidence-capture -- preflight --repo-root . --json
npm run evidence-capture -- collect --source shopify --confirm-scope sha256:<exact-digest> --orders-start <canonical-UTC> --orders-end <canonical-UTC> --repo-root . --json
npm run evidence-capture -- verify --artifact .local/evidence-capture/<exact-file>.json --repo-root . --json
```

Shopify uses only pinned static Admin GraphQL read queries. eBay uses only exact GET identity, Inventory, offer, and recent Fulfillment endpoints. Artifacts remain local and non-authorizing; Inventory API coverage is not an all-listings census, and a valid signature is not Marketplace Connect parity or cutover evidence. See [`docs/AUTHORITATIVE_READ_CAPTURE.md`](docs/AUTHORITATIVE_READ_CAPTURE.md).

## Features

> The commands below describe historical implementation surfaces, not current CLI commands or approved migration actions. The current-source `ebaysync` entrypoint registers only `status`; former sync, import, publish, republish, and price-drop commands are unmounted.

| Feature | Direction | Command |
|---------|-----------|---------|
| **Order sync** | eBay → Shopify | `ebaysync orders sync` |
| **Product listing** | Shopify → eBay | `ebaysync products sync` |
| **Inventory sync** | Shopify → eBay | `ebaysync inventory sync` |
| **Price sync** | Shopify → eBay | `ebaysync sync` |
| **Fulfillment sync** | Shopify → eBay | `ebaysync sync` |
| **Full sync** | Both directions | `ebaysync sync` |
| **Watch mode** | Continuous polling | `ebaysync sync --watch 10` |

## Historical CLI walkthrough

> These examples document the former application. For a working setup on a new computer, follow the [team onboarding guide](docs/TEAM_ONBOARDING.md).

```bash
# Install dependencies
npm install

# Build
npm run build

# Authenticate
ebaysync auth shopify    # Get Shopify access token
ebaysync auth ebay       # eBay OAuth consent flow (one-time)

# Check status
ebaysync status

# Run full sync
ebaysync sync

# Dry run (preview without changes)
ebaysync sync --dry-run

# Sync only orders since a date
ebaysync orders sync --since 2026-02-01

# Watch mode — poll every 10 minutes
ebaysync sync --watch 10

# --- New Commands (v0.2) ---

# Image Pipeline
ebaysync pipeline trigger <productId>   # Trigger image pipeline
ebaysync pipeline status [jobId]        # Check job status
ebaysync pipeline cancel <jobId>        # Cancel a running job
ebaysync pipeline history               # Recent pipeline runs
ebaysync pipeline clear-stuck           # Clear stuck jobs

# Drafts / Review Queue
ebaysync drafts list                    # List drafts (--status pending|approved|rejected)
ebaysync drafts review                  # Pending count
ebaysync drafts approve <id>            # Approve a draft
ebaysync drafts reject <id>             # Reject (--reason "...")
ebaysync drafts approve-all             # Approve all pending
ebaysync drafts settings                # View auto-publish settings

# Images & Templates
ebaysync images list <productId>        # List product images
ebaysync images process <productId>     # Process images (bg removal)
ebaysync images reprocess <productId>   # Reprocess all images
ebaysync images templates               # List photo templates
ebaysync images set-template <id>       # Set default template
ebaysync images status                  # Image service status

# eBay Listings
ebaysync listings list                  # List listings (--search, --status)
ebaysync listings stale                 # Show stale listings
ebaysync listings health                # Listing health check
ebaysync listings republish             # Republish stale listings
ebaysync listings price-drops           # Apply price drops
ebaysync listings promote               # Promote listings

# Analytics
ebaysync analytics summary              # Sales summary (eBay order stats)
ebaysync analytics orders               # Recent eBay orders

# TIM Integration
ebaysync tim items                      # List TIM items
ebaysync tim condition <productId>      # Get condition data
ebaysync tim tag <productId>            # Apply condition tag

# Health & Config
ebaysync health                         # Full health check
ebaysync config show                    # Show configuration
ebaysync config set <key> <value>       # Update server setting

# Feature Requests
ebaysync features list                  # List feature requests
ebaysync features add "Title"           # Submit a feature request

# Global flags: --json, --dry-run, --verbose
```

## Architecture

```
src/
├── cli/           # CLI commands (commander)
│   ├── index.ts   # Main entry + top-level sync command
│   ├── auth.ts    # auth shopify / auth ebay / auth status
│   ├── products.ts # products list / products sync
│   ├── orders.ts  # orders sync / orders list
│   ├── inventory.ts # inventory sync
│   └── status.ts  # Dashboard with counts + activity
├── ebay/          # eBay API clients
│   ├── client.ts  # Base HTTP client + token exchange
│   ├── auth.ts    # OAuth consent flow (manual + local server)
│   ├── fulfillment.ts # Fulfillment API (orders + shipping)
│   ├── inventory.ts   # Inventory API (items + offers)
│   ├── browse.ts  # Browse API (search listings)
│   ├── trading.ts # Account API (business policies)
│   └── token-manager.ts # Auto-refresh expired tokens
├── shopify/       # Shopify API clients
│   ├── client.ts  # GraphQL + REST client setup
│   ├── products.ts # Product fetching
│   ├── orders.ts  # Order creation + dedup search
│   └── inventory.ts # Inventory levels + locations
├── sync/          # Sync engines
│   ├── order-sync.ts      # eBay → Shopify order import
│   ├── product-sync.ts    # Shopify → eBay listing creation
│   ├── inventory-sync.ts  # Shopify → eBay quantity sync
│   ├── price-sync.ts      # Shopify → eBay price sync
│   ├── fulfillment-sync.ts # Shopify → eBay shipping updates
│   └── mapper.ts          # Field mapping (condition, category, carrier)
├── db/            # SQLite database (better-sqlite3 + drizzle-orm)
│   ├── client.ts  # DB connection + table init
│   └── schema.ts  # Drizzle schema definitions
├── config/        # Credential loading
│   └── credentials.ts
└── utils/
    ├── logger.ts  # Colored logging
    └── retry.ts   # Retry with backoff
```

## Credentials

Stored in `~/.clawdbot/credentials/`:

- `ebay-api.txt` — eBay App ID, Dev ID, Cert ID, RuName
- `shopify-usedcameragear-api.txt` — Shopify Client ID + Secret

## Database

SQLite at `~/.clawdbot/ebaysync.db` with tables:
- `auth_tokens` — OAuth tokens for both platforms
- `product_mappings` — Shopify product ↔ eBay listing links
- `order_mappings` — eBay order ↔ Shopify order links (dedup)
- `sync_log` — Audit trail of all sync operations

## How It Works

### Order Sync (eBay → Shopify)
1. Fetch orders from eBay Fulfillment API
2. Check local DB for existing mapping (fast dedup)
3. Check Shopify for existing order by tag (belt + suspenders)
4. Create Shopify order with eBay details (customer, items, shipping)
5. Tag order with `eBay,eBay-{orderId}` for future dedup
6. Suppress email notifications (no double emails to customer)

### Inventory Sync (Shopify → eBay)
1. Get all product mappings from DB
2. Fetch current Shopify quantities
3. Fetch current eBay quantities
4. Update eBay if different

### Price Sync (Shopify → eBay)
1. Get all product mappings from DB
2. Compare Shopify variant prices with eBay offer prices
3. Update eBay offers where price differs

### Fulfillment Sync (Shopify → eBay)
1. Get synced (unfulfilled) order mappings
2. Check Shopify for fulfillments with tracking
3. Create eBay shipping fulfillment with carrier + tracking number
4. Mark order mapping as fulfilled

## eBay Account

- **Seller:** usedcam-0 (https://www.ebay.com/usr/usedcam-0)
- **Location:** supplied by the approved eBay listing policy; not embedded in this operator guide
- **Current incumbent:** Marketplace Connect (Codisto); ProductPipeline replacement is gated and not yet complete

## Tech Stack

- TypeScript
- Commander (CLI framework)
- better-sqlite3 + drizzle-orm (local state DB)
- @shopify/shopify-api (Shopify client)
- Native fetch (eBay REST APIs)
- ora (spinners), chalk (colors)

## TEST_MODE (Browser Testing)

Set `NODE_ENV=test` (or `development`) together with `TEST_MODE=true` to run the app locally without Shopify authentication or the admin iframe. Test mode fails closed when `NODE_ENV` is missing or `production`.

```bash
NODE_ENV=test TEST_MODE=true npm run dev
```

What it does:
- **Skips API auth locally** — only the explicit shadow-read API allowlist is reachable
- **Injects a mock Shopify session** — routes that expect a session get `test-store.myshopify.com`
- **Allows localhost CORS** — no origin restrictions for local requests
- **Disables App Bridge** — the frontend renders standalone (no Shopify admin iframe required)
- **`GET /api/test-mode`** — returns `{ testMode: true }` so QA tools can verify the mode

Production rejects test mode regardless of `TEST_MODE`. Never rely on that guard as a substitute for correct environment configuration.
