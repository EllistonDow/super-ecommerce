# Super Ecommerce — System Architecture & Engineering Blueprint

> **Design Goal**: Combine **Saleor**'s channel-first financial rigor, **Medusa v2**'s durable Saga workflows, **Vendure**'s type-safe gateway patterns, **Magento 2**'s multi-source inventory (MSI) and B2B depth, and **Shopify Functions**' WebAssembly sandbox isolation — running natively on **Node.js 22**, a **Rust (N-API + WASM) deterministic kernel**, and **PostgreSQL 16/17**.

---

## 1. Architectural Invariants

1. **Zero-Float Financial Determinism**: JavaScript `number` arithmetic is prohibited for money. All prices, taxes, discounts, and shipping amounts use integer minor units (`BigInt` in memory, decimal strings in JSON/RPC, `BIGINT` in PostgreSQL). Multi-line discount allocation and partial RMA refunds execute via the **Hare-Niemeyer largest-remainder** algorithm in pure Rust (`crates/commerce-kernel`).
2. **Channel-First Domain Scoping**: Every catalog listing, effective price, tax policy, currency, voucher, and checkout flow belongs to an explicit `Channel` (`channels.slug`).
3. **Single-PostgreSQL Bootstrap**: `1 x PostgreSQL 16/17 + 1 x Node.js 22 process` provides ACID persistence, `PgWorkflowStateStore` durable sagas, `SELECT ... FOR UPDATE SKIP LOCKED` outbox/inventory queues, `jsonb_path_ops` GIN facet filtering, and hybrid search (Okapi BM25 + 64D semantic cosine + RRF `k=60`) with no mandatory Redis or message broker.
4. **In-Process WASM Extensibility (No Blocking Sync Webhooks)**: Synchronous pricing/shipping extensions run in a zero-host-import WASM worker sandbox (`packages/plugin-sdk`) with `< 5ms` timeout preemption. Asynchronous integrations use the Transactional Outbox with HMAC-SHA256 webhook delivery.
5. **Isomorphic Core + AI/GitOps Operability**: The same Rust crate compiles to `commerce_kernel.node` (server N-API) and `commerce_kernel.wasm` (edge/browser). Store topology and catalog sync are driven declaratively via `packages/configurator` and diagnosed via `packages/mcp-server`.

---

## 2. High-Level System Topology

```mermaid
flowchart TB
    subgraph L1["Layer 1: Presentation & External Interfaces"]
        Storefront["Production Storefront (GET /)<br/>apps/storefront/src/production-storefront.ts<br/>SSR PDP/Checkout/RMA (pdp-checkout-rma.ts)"]
        AdminSpa["Admin Studio SPA (/admin-spa)<br/>apps/admin-spa (React 19 + TanStack)<br/>9 Operational Routes + Zero-Float Money"]
        LegacyAdmin["Legacy SSR Admin (/admin)<br/>apps/admin"]
        External["Stripe Webhooks • PIM Webhooks<br/>MCP Clients • Configurator CLI"]
    end

    subgraph L2["Layer 2: Unified API Gateway, Auth & Worker (apps/api)"]
        Gateway["Dual-Protocol Gateway (index.ts)<br/>/rpc/* • /graphql • /mcp • /openapi.json • /healthz"]
        ProdAccess["Production Access Guard (production-access.ts)<br/>Admin/Customer Bearer & Cookie Sessions<br/>RBAC Enforcement • PIM Bearer Check"]
        ProdCheckout["Production Checkout (production-checkout.ts)<br/>Quote Freeze • Atomic Voucher • Manual Capture"]
        Telemetry["Observability (telemetry.ts)<br/>/metrics (Prometheus) • /api/admin/events (SSE)"]
        BgWorker["Background Worker (worker.ts)<br/>SagaRecoveryWorker • OutboxRelayWorker"]
    end

    subgraph L3["Layer 3: TypeScript Domain & Platform Packages"]
        Core["packages/core<br/>Catalog • Slotted MSI • Carts • Orders/OMS/RMA<br/>Discounts/Vouchers • Double-Entry Ledger<br/>B2B Orgs/POs • PG RBAC • Stripe"]
        Workflow["packages/workflow<br/>PgWorkflowStateStore • Leases • LIFO Compensation"]
        Configurator["packages/configurator<br/>YAML DAG Diff/Deploy • PIM Ingestion & Postgres"]
        McpServer["packages/mcp-server<br/>JSON-RPC 2.0 HTTP & Stdio Diagnostic Tools"]
        PluginSdk["packages/plugin-sdk<br/>Isolated WASM Worker Sandbox Host"]
    end

    subgraph L4["Layer 4: Rust Deterministic Calculation Engine"]
        KernelPkg["packages/kernel (TS Bridge & Benchmark)"]
        RustCore["crates/commerce-kernel<br/>Money • Pricing • AST Rules • B2B • MSI • RMA"]
        Napi["crates/kernel-napi<br/>commerce_kernel.node"]
        Wasm["crates/kernel-wasm<br/>commerce_kernel.wasm"]
        KernelPkg --> Napi
        KernelPkg --> Wasm
        Napi --> RustCore
        Wasm --> RustCore
    end

    subgraph L5["Layer 5: PostgreSQL 16/17 Persistence (packages/db)"]
        Wire["PgWireClient & PgPool<br/>(v3 Wire • SCRAM-SHA-256 • Extended • TLS)"]
        Offline["OfflinePgPool<br/>(Hermetic AST Test Double)"]
        Migrator["Advisory-Locked Migrator<br/>(Migrations 0001–0008)"]
        Store["ACID Tables + CQRS catalog_channel_projections<br/>+ GIN jsonb_path_ops + Hybrid RRF Search"]
    end

    Storefront --> Gateway
    AdminSpa --> Gateway
    LegacyAdmin --> Gateway
    External --> Gateway

    Gateway --> ProdAccess
    Gateway --> ProdCheckout
    Gateway --> Telemetry
    ProdCheckout --> Core
    ProdCheckout --> Workflow
    Gateway --> Core
    Gateway --> Configurator
    Gateway --> McpServer
    BgWorker --> Workflow
    BgWorker --> Core

    Core --> KernelPkg
    Core --> PluginSdk
    Core --> Wire
    Workflow --> Wire
    Configurator --> Wire
    Wire --> Migrator
    Wire --> Store
```

---

## 3. Monorepo Workspace Layout

The repository uses **npm workspaces** (`Node.js >= 22.0.0` with `--experimental-strip-types`) alongside a **Cargo workspace**:

| Layer | Workspace / Crate | Responsibility |
| :--- | :--- | :--- |
| **Rust Core** | `crates/commerce-kernel` | Pure, I/O-free financial math, ISO-4217 currency scaling, Hare-Niemeyer allocator, AST promotion rules, gross-margin floor guard, B2B tier pricing, MSI split minimization, multi-wave RMA reconciliation, lossless wire codec. |
| **Rust Bindings** | `crates/kernel-napi`, `crates/kernel-wasm` | Compiles `commerce-kernel` into native `.node` C-ABI bindings for Node.js and `.wasm` for browser/edge execution. |
| **Kernel Bridge** | `packages/kernel` | Loads native `.node` / `.wasm` binaries (`rust-bridge.ts`, `wasm-kernel.ts`) and provides the 5-tier throughput benchmark (`benchmark.ts`). |
| **Database Layer** | `packages/db` | Zero-dependency PostgreSQL v3 wire driver (`pg-wire-driver.ts`), bounded connection pool (`pg-pool.ts`), advisory-locked SQL migrations `0001`–`0008` (`migrator.ts`), `ProductType` JSON schema validator, CQRS projection store, Okapi BM25 + 64D vector RRF search (`hybrid-search.ts`), `OfflinePgPool` (`offline-pg.ts`), and Apple Container bootstrap (`pg-container-bootstrap.ts`). |
| **Workflow Engine** | `packages/workflow` | Durable step execution with `PgWorkflowStateStore`, lease acquisition (`locked_by`, `lease_expires_at`), crash replay, and strict reverse-order LIFO compensation. |
| **Plugin Host** | `packages/plugin-sdk` | Runs untrusted WASM extensions with zero host imports, bounded memory, and worker-thread infinite-loop preemption (`< 5ms` SLA). |
| **Commerce Domain** | `packages/core` | Implements `PgMsiInventoryService`, `PgCustomerAuthAndCartService`, `PgDiscountsAndVouchersService`, `PgDoubleEntryLedgerService`, `PgB2bOrganizationService`, `PgAdminAuthRbacService`, `PgStripePaymentIntentService`, `PgStripeWebhookService`, `PgTransactionalOutboxService`, `PgReservationTtlReaperService`, `OutboxRelayWorker`, and checkout/edit/fulfillment/RMA workflows. |
| **GitOps & PIM** | `packages/configurator` | Topological DAG diff/deploy engine (`cli.ts`, `yaml.ts`) and idempotent PIM catalog ingestion/publication (`pim-adapter.ts`, `pim-postgres.ts`). |
| **AI Copilot** | `packages/mcp-server` | Implements MCP JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`) over HTTP (`POST /mcp`) and stdio (`cli.ts`). |
| **API & Worker** | `apps/api` | Hono HTTP gateway (`index.ts`), `dev-server.ts`, `prod-server.ts`, `production-access.ts`, `production-checkout.ts`, `provision-admin.ts`, `telemetry.ts`, and `worker.ts`. |
| **Storefront** | `apps/storefront` | Production zero-demo storefront (`production-storefront.ts`) mounted at `GET /` plus SSR PDP/checkout/RMA routes (`pdp-checkout-rma.ts`). |
| **Admin Studio SPA** | `apps/admin-spa` | React 19 + TanStack Router/Query/Table backoffice served at `/admin-spa` with zero-float `BigInt` formatting (`src/lib/money.ts`) and typed `AdminRpcClient`. |
| **Legacy Admin** | `apps/admin` | **Deprecated / frozen** multi-route SSR backoffice mounted at `/admin`; retained temporarily for compatibility while all new operations live in `apps/admin-spa`. |

---

## 4. Dual-Protocol API, Security & Production Access (`apps/api`)

### 4.1 HTTP & RPC Surface

- **Storefront & Admin UI**:
  - `GET /` — Production Storefront (with channel switch, hybrid catalog search, PDP variant modal, guest/member cart, saved address book, order history & detail modal with warehouse splits/returns, and Stripe Payment Element checkout)
  - `GET /admin-spa` & `/admin-spa/*` — Static SPA bundle with immutable hashed asset caching and traversal confinement
  - `GET /admin` — Legacy SSR admin routes
- **API & Protocols**:
  - `POST /rpc/<namespace>.<method>` — Typed JSON RPC (`catalog.*`, `channels.*`, `pricing.*`, `inventory.*`, `carts.*`, `checkout.*`, `payments.*`, `orders.*`, `b2b.*`, `customers.*`, `discounts.*`, `rbac.*`, `ledger.*`, `outbox.*`, `pim.*`, `configurator.*`, `mcp.*`)
  - `POST /graphql` — Minimal storefront GraphQL read gateway (`products`, `product(slug)`, `channels`) with AST depth/alias guards and mutation rejection
  - `POST /mcp` — Streamable HTTP Model Context Protocol (JSON-RPC 2.0)
  - `GET /openapi.json` — OpenAPI 3.1.0 contract
- **Webhooks & Observability**:
  - `POST /api/pim/webhook` — Bearer-authenticated PIM ingestion & channel publication
  - `POST /webhooks/stripe` — HMAC-SHA256 verified Stripe webhook receiver (supports active + rotating previous secret)
  - `GET /health` & `GET /healthz` — Readiness probe reporting engine and live PostgreSQL version; returns `503` when PostgreSQL is unavailable
  - `GET /metrics` — Prometheus exposition metrics (`CommerceTelemetryRegistry`)
  - `GET /api/admin/events` — Server-Sent Events stream (`AdminSseEventBus`)

### 4.2 Production Access Control (`production-access.ts`)

In production (`prod-server.ts`), access is fail-closed when credentials are absent (returning `503`), and `prod-server.ts`/`worker.ts`/`PgPool` refuse to start under `NODE_ENV=production` without `SUPER_PG_USE_WIRE=1` and explicit `SUPER_PG_PASSWORD`:
- **Admin Auth & Dynamic RBAC**: `SUPER_ADMIN_SESSION_SECRET` signs admin Bearer tokens and `super_admin_session` cookies; bundled demo accounts are rejected, and bootstrap admins are created once via `npm run admin:provision` (`apps/api/src/provision-admin.ts`). Every admin RPC, `/metrics`, `/api/admin/events`, and `/mcp` call checks live permissions from PostgreSQL `admin_roles` (`cockpit:read`, `msi:route_and_sync`, `mcp:diagnose`, `saga:execute_checkout`, `configurator:deploy_dag`, `chaos:inject_faults`, `finance:audit_webhooks`) and writes an immutable record to `admin_audit_logs`.
- **Shared Rate Limiting & Proxy Trust**: `PgAuthRateLimiter` persists login/registration buckets in PostgreSQL (`auth_rate_limit_buckets`, migration `0009`) for cross-replica enforcement, falling back to an in-memory sliding window only if the DB is transiently unreachable. `X-Forwarded-For` / `X-Real-IP` are honored only when `SUPER_TRUSTED_PROXY=1`; otherwise rate limiting keys on the raw socket address.
- **CORS Allowlist**: Production responses omit wildcard `Access-Control-Allow-Origin: *` and only echo origins listed in `SUPER_CORS_ORIGINS`.
- **Customer Auth & Guest Carts**: `SUPER_CUSTOMER_SESSION_SECRET` signs customer Bearer sessions (`Authorization: Bearer ...`). Unauthenticated shoppers receive a per-cart `guestToken` (`X-Super-Guest-Token`), which merges atomically into their member cart on login.
- **Anti-Forgery Voucher Enforcement**: `carts.applyVoucher` blocks client-supplied discount amounts when running against live PostgreSQL, resolving active vouchers strictly from `PgDiscountsAndVouchersService`.

---

## 5. PostgreSQL Primary Architecture & Migrations (`packages/db`)

### 5.1 Wire Protocol & Hermetic Test Parity

- **Production (`PgWireClient` + `PgPool`)**: Implements PostgreSQL v3 Wire Protocol (`0x00030000`) directly over Node `net`/`tls` sockets with SCRAM-SHA-256 authentication, extended bind/execute parameter queries, `statement_timeout`, bounded pool concurrency, and nested `SAVEPOINT` transactions.
- **Offline Testing (`OfflinePgPool`)**: Executes the same SQL migrations, `CHECK` constraints, `FOR UPDATE` locking, advisory locks, and transaction rollbacks in-memory so all 151 TypeScript tests remain deterministic and hermetic.

### 5.2 Versioned Migrations (`packages/db/migrations`)

`runMigrations(pool)` acquires a PostgreSQL transactional advisory lock (`pg_advisory_xact_lock`) and records SHA-256 checksums so concurrent container boots never race on DDL:

| Migration | Scope |
| :--- | :--- |
| `0001_phase1_core_schema.sql` | Channels, product types, products/variants (`GIN jsonb_path_ops`), `variant_channel_listings`, `catalog_channel_projections`, warehouses, `stock_quants`, `orders`, `order_lines`, `transactional_outbox_events`. |
| `0002_unified_pg_primary_schema.sql` | `admin_roles`, `admin_users`, `admin_audit_logs`, `customers`, `store_credit_ledger` (`CHECK (balance_after >= 0)`), `b2b_*` tables, `workflow_runs`, `workflow_step_logs`, `order_returns`, `inbound_webhook_events`. |
| `0003_b2b_po_expired_ttl_constraint.sql` | Ensures `b2b_purchase_orders.status` allows `EXPIRED_TTL`. |
| `0004_v020_architecture_evolution.sql` | Saga mutual-exclusion leases (`locked_by`, `lease_expires_at`, `attempt_count`), double-entry `ledger_journal_entries` & `ledger_postings`, slotted MSI (`msi_stock_slots`, `msi_stock_shards`, `catalog_availability_hot`, `msi_stock_reservations`). |
| `0005_v030_commercial_checkout_oms.sql` | `customer_credentials`, `customer_addresses`, `carts`, `cart_lines`, `payment_intents`, `order_edits`, `order_fulfillments`, `vouchers`, `promotions`. |
| `0006_pim_catalog_publication.sql` | PIM provenance columns (`pim_source`, `pim_external_id`) and persisted catalog sync audit tables. |
| `0007_production_checkout.sql` | `production_checkouts` immutable server quote and payment/order binding table. |
| `0008_production_checkout_voucher.sql` | Adds `voucher_code` and `voucher_consumed` columns to `production_checkouts` for atomic voucher reservation. |

---

## 6. Durable Checkout, Voucher Atomicity & Background Recovery

```mermaid
flowchart LR
    subgraph SyncCheckout["Production Checkout Path (production-checkout.ts)"]
        Q["1. payments.createIntent<br/>Freeze channel prices + voucher + tax + freight<br/>in production_checkouts (15m TTL)"]
        S["2. Client Stripe Confirmation<br/>3DS2 / Manual Authorization"]
        C["3. checkout.complete<br/>Verify Stripe auth -> Consume voucher usage_limit<br/>-> Allocate MSI slots -> Capture Stripe -> Commit Order + Outbox"]
        Q --> S --> C
    end

    subgraph AsyncWorker["Background Recovery & Outbox (apps/api/src/worker.ts)"]
        REAP["ReservationTtlReaperService<br/>Release expired MSI & B2B PO holds"]
        SAGA["SagaRecoveryWorker<br/>Recover crashed checkout / edit / fulfill / cancel sagas"]
        OUTBOX["OutboxRelayWorker<br/>Claim SKIP LOCKED events -> Sign HMAC-SHA256<br/>-> Deliver to SUPER_OUTBOX_WEBHOOK_URLS"]
    end

    C -->|Writes outbox & workflow rows| AsyncWorker
```

- **LIFO Compensation**: Failures after inventory allocation or store credit deduction compensate completed steps in strict reverse order; failures after payment capture issue automatic refunds/voids (`voidOrRefund`).
- **Stripe Reconciliation**: `PgStripeWebhookService` deduplicates `inbound_webhook_events` and reconciles `charge.refunded` and `charge.dispute.created` events against `payment_intents` and `orders`.

---

## 7. Admin Studio SPA, Storefront & MCP Copilot

### 7.1 Admin Studio SPA (`apps/admin-spa`)

Built with **React 19**, **TanStack Router**, **TanStack Query**, **TanStack Table**, and **Vite 6**, served at `/admin-spa`:
- **Zero-Float Client (`src/lib/money.ts` & `src/api/rpc-client.ts`)**: Formats and parses ISO-4217 0-, 2-, 3-, and 4-decimal currencies (`JPY`, `USD`, `KWD`, `CLF`) exclusively via `BigInt`.
- **9 Modular Routes (`src/routes/*`)**:
  - `OverviewPage.tsx` (`/`): Double-entry trial balance check, engine/DB health, SKU revenue analytics.
  - `OrdersOmsPage.tsx` (`/orders`): Keyset-paginated ledger, pre-fulfillment order edit modal, fulfill/cancel actions, partial RMA refunds.
  - `CartsPaymentsPage.tsx` (`/carts`): Guest/member cart inspector, Stripe 3DS2 completion & manual capture controls.
  - `InventoryOutboxPage.tsx` (`/inventory`): Slotted MSI adjustment, TTL hold reaper, orphaned saga recovery, outbox inspection.
  - `B2bPage.tsx` (`/b2b`): B2B companies, cost centers, credit balances, Net-30 PO approvals.
  - `CustomersRbacPage.tsx` (`/customers`): Customer list/store-credit ledger + dynamic PG role permissions & audit log viewer.
  - `DiscountsPage.tsx` (`/discounts`): Voucher & promotion CRUD, active toggles, channel scoping.
  - `PimIntegrationPage.tsx` (`/pim`): Channel publication snapshot & PIM sync audit history.
  - `McpCopilotPage.tsx` (`/mcp`): Interactive `/mcp` JSON-RPC 2.0 tool explorer.

### 7.2 MCP Diagnostic Tools (`packages/mcp-server`)

1. `diagnose_price_waterfall` — Traces three-pass pricing, suppressed candidate discounts, margin guard clamping, and gift lines.
2. `diagnose_stock_availability_doctor` — Detects channel/warehouse orphan mismatches between catalog purchasability and shipping coverage.
3. `search_catalog_hybrid` — Runs hybrid BM25 + semantic vector RRF search on `catalog_channel_projections`.
4. `preview_store_config_diff` — Computes dependency-ordered DAG diffs against live PostgreSQL state.

---

## 8. Infrastructure, Apple Container & CI/CD

- **Local Development (Apple Container)**: `docker/manage-containers.sh` manages the `super-postgres` Apple Container (`127.0.0.1:5438`, supporting `SUPER_PG_IMAGE` with `--platform linux/arm64` and isolated volumes for PG 16 vs PG 17). `dev.sh` orchestrates startup, schema bootstrap, and API boot.
- **Production Containerization & Reverse Proxy**: Multi-stage `Dockerfile` builds native Rust (`libkernel_napi.so`) and Vite SPA artifacts before copying into a minimal non-root `node:22-bookworm-slim` runtime. `docker-compose.yml` requires an explicit `SUPER_PG_PASSWORD`, binds PostgreSQL to `127.0.0.1:5438` by default, and wires `postgres` (`postgres:17-alpine`), `app` (`prod-server.ts`, internal port `4100` with `1 MiB`/`5 MiB` body limits and auth rate limiting), `worker` (`worker.ts`), and an optional Caddy HTTPS `proxy` (`docker/Caddyfile`, `--profile proxy`) preserving `Host` and flushing `/api/admin/events` SSE streams.
- **Continuous Integration (`.github/workflows/ci.yml`)**:
  1. `Rust Kernel (ubuntu-latest, macos-latest)` — `cargo check` and `cargo test --workspace`
  2. `TypeScript Full-Stack Tests (Node 22.x)` — Builds native N-API/WASM, builds SPA, runs `npm run test:ts`, `npm run bench`, and `npm run configurator diff`
  3. `PostgreSQL 17 Live Integration Tests` — Runs `npm run test:pg-live` against `postgres:17-alpine`
  4. `Docker Build & PostgreSQL 17 Container Smoke` — Builds the production image and verifies `/healthz` against `postgres:17-alpine`
