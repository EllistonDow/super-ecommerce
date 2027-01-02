<div align="center">

# Super Ecommerce

**Next-Generation Full-Stack Headless Commerce Engine**  
*Powered by TypeScript (Node.js 22), Rust Commerce Kernel (N-API + WASM), PostgreSQL 16/17, and React 19 + TanStack Admin Studio*

[![CI](https://img.shields.io/github/actions/workflow/status/EllistonDow/super-ecommerce/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/EllistonDow/super-ecommerce/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/EllistonDow/super-ecommerce?color=blue&style=flat-square)](https://github.com/EllistonDow/super-ecommerce/releases)
[![Tests](https://img.shields.io/badge/tests-178%2F178%20passing-brightgreen?style=flat-square)](https://github.com/EllistonDow/super-ecommerce)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%2F17-336791?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Rust](https://img.shields.io/badge/Rust-Kernel%201.85+-orange?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8+-blue?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-green?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-purple?style=flat-square)](LICENSE)

</div>

---

## Overview

**Super Ecommerce** is an enterprise-grade, high-throughput headless commerce engine architected for global DTC retail, B2B wholesale, and multi-channel operations.

It unifies the strongest architectural ideas from leading open-source commerce platforms while eliminating synchronous checkout bottlenecks and cross-table query degradation:

- **Channel-First & Financial Discipline**: Strict multi-channel pricing, taxes, and currencies without synchronous external HTTP webhooks blocking checkout.
- **Durable PostgreSQL Saga Workflows**: Crash-recoverable workflows with mutual-exclusion leases and automatic LIFO compensation, backed directly by PostgreSQL (`workflow_runs`, `workflow_step_logs`).
- **Dual-Protocol, Zero-Magic API Gateway**: Hono HTTP server exposing typed `/rpc/*` endpoints, OpenAPI 3.1 (`/openapi.json`), GraphQL Yoga (`/graphql`), MCP JSON-RPC 2.0 (`/mcp`), Prometheus (`/metrics`), and live Admin SSE (`/api/admin/events`).
- **Slotted MSI & B2B Engine**: Multi-source inventory (`SELECT ... FOR UPDATE SKIP LOCKED`), channel-scoped catalogs via `ProductType` JSON Schema + GIN indexes, and B2B purchase orders with Net-terms credit limits.
- **Sub-5ms Sandboxed Extensibility**: Isolated WebAssembly (WASM) plugin host with memory/timeout enforcement alongside an in-process Rust N-API + WASM deterministic pricing kernel.

For a deep dive into module boundaries, database schemas, and execution flows, see [ARCHITECTURE.md](ARCHITECTURE.md).

---

## System Architecture

```mermaid
flowchart TB
    subgraph Clients["1. Clients & Edge Consumers"]
        SF["Production Storefront<br/>(GET / • Guest Cart & Auth)"]
        SPA["Admin Studio SPA (/admin-spa)<br/>React 19 + TanStack (9 Routes)"]
        ADMIN["Legacy SSR Backoffice<br/>(/admin)"]
        AGENT["AI Agents / GitOps CLI<br/>(MCP Client & Configurator)"]
    end

    subgraph Gateway["2. Dual-Protocol API & Production Runtime (apps/api)"]
        API["Hono Gateway<br/>/rpc/* • /graphql • /mcp • /openapi.json"]
        ACCESS["Production Access & RBAC Gate<br/>(Admin & Customer Sessions, PIM Token)"]
        CHECKOUT["Production Checkout Service<br/>(Quote Freeze + Voucher + Stripe)"]
        TELEM["Telemetry & Event Bus<br/>(/metrics • /api/admin/events SSE)"]
        WORKER["SagaRecoveryWorker & Outbox Relay<br/>(apps/api/src/worker.ts)"]
    end

    subgraph Domain["3. TypeScript Domain & Orchestration (packages/*)"]
        CORE["@super-ecommerce/core<br/>Carts • Ledger • RBAC • B2B • Discounts • MSI • Stripe"]
        WF["@super-ecommerce/workflow<br/>Durable Saga + LIFO Compensation"]
        CFG["@super-ecommerce/configurator<br/>Commerce-as-Code DAG + PIM Ingestion"]
        MCP["@super-ecommerce/mcp-server<br/>4 Diagnostic & Hybrid Search Tools"]
        PSDK["@super-ecommerce/plugin-sdk<br/>WASM Sandbox Host (< 5ms SLA)"]
    end

    subgraph Kernel["4. Deterministic Rust Kernel (crates/*)"]
        CK["commerce-kernel (Pure Rust)<br/>Money • Hare-Niemeyer • AST Rules • MSI Split"]
        NAPI["kernel-napi (.node)<br/>Zero-Copy Server FFI"]
        WASM["kernel-wasm (.wasm)<br/>Edge & Browser Parity"]
        CK --> NAPI
        CK --> WASM
    end

    subgraph Data["5. PostgreSQL 16/17 Backbone (packages/db)"]
        PGPOOL["PgPool (Wire v3 + SCRAM-SHA-256)<br/>& OfflinePgPool AST Double"]
        CQRS["CQRS Read Projections<br/>(catalog_channel_projections + GIN + RRF)"]
        TABLES["ACID Ledger, MSI Slots, Vouchers,<br/>Orders, Outbox & Migrations (0001–0008)"]
    end

    SF --> API
    SPA --> API
    ADMIN --> API
    AGENT --> API

    API --> ACCESS
    API --> CHECKOUT
    API --> TELEM
    API --> CORE
    API --> MCP
    API --> CFG
    CHECKOUT --> WF
    CHECKOUT --> CORE
    WORKER --> WF
    WORKER --> CORE

    CORE --> NAPI
    CORE --> PSDK
    SF -. isomorphic .-> WASM

    CORE --> PGPOOL
    WF --> PGPOOL
    CFG --> PGPOOL
    PGPOOL --> CQRS
    PGPOOL --> TABLES
```

---

## The 5 Architectural Invariants

1. **Zero-Float Financial Determinism**: No `number` floating-point arithmetic is used for money in JavaScript/TypeScript. Monetary values are stored and transmitted as integer minor units (`BigInt` / decimal strings). Pro-rata cart allocation and multi-wave RMA refunds use the **Hare-Niemeyer largest-remainder algorithm** inside `commerce-kernel`.
2. **Channel-First Everything**: Every price, tax policy, currency, inventory view, voucher, and checkout flow is scoped to a `Channel` (e.g., `us-retail` tax-exclusive USD, `eu-flagship` VAT-inclusive EUR, B2B net-terms wholesale).
3. **Single-PG Bootstrap, Scale-Out Ready**: Runs natively on `1 x PostgreSQL 16/17 + 1 x Node.js 22 process` (`PgPool` raw PostgreSQL v3 Wire Protocol with SCRAM-SHA-256). Durable workflows, `SKIP LOCKED` outbox queues, `jsonb_path_ops` GIN filtering, and BM25 + 64D vector hybrid search (RRF `k=60`) operate inside PostgreSQL with zero mandatory broker dependencies.
4. **Sub-5ms Sandboxed Plugins (No Sync Webhooks)**: Synchronous pricing/shipping extensions execute inside an isolated WebAssembly sandbox (`@super-ecommerce/plugin-sdk`) with worker-thread loop preemption. Asynchronous integrations stream via a PostgreSQL Transactional Outbox with HMAC-SHA256 webhook signatures.
5. **AI-Native & Commerce-as-Code**: Exposes a streamable HTTP/stdio MCP Server (`diagnose_price_waterfall`, `diagnose_stock_availability_doctor`, `search_catalog_hybrid`, `preview_store_config_diff`), declarative YAML/DAG store deployment (`configurator`), and idempotent PIM catalog publication.

---

## Monorepo Architecture

```text
super-ecommerce/
├── Cargo.toml / Cargo.lock              # Rust workspace configuration (v0.17.0)
├── package.json / tsconfig.base.json    # Node 22 npm workspaces root
├── Dockerfile / docker-compose.yml      # Multi-stage Rust + SPA + Node runtime & Compose stack
├── dev.sh                               # Apple Container PG + bootstrap + API local launcher
├── docker/
│   ├── Caddyfile                        # Turnkey HTTPS reverse proxy (Host + SSE flush)
│   └── manage-containers.sh             # Apple Container (`container` CLI) PG lifecycle manager
│
├── crates/                              # Rust Deterministic Core
│   ├── commerce-kernel/                 # Money, Hare-Niemeyer allocator, AST rules, B2B, MSI, RMA
│   ├── kernel-napi/                     # Node-API (.node) native binary bindings
│   └── kernel-wasm/                     # WebAssembly (.wasm) edge & browser bindings
│
├── packages/                            # TypeScript Domain & Infrastructure Packages
│   ├── kernel/                          # TypeScript bridge over kernel-napi + kernel-wasm + benchmarks
│   ├── db/                              # PgPool (v3 Wire), OfflinePgPool AST double, migrations 0001–0008, hybrid search
│   ├── workflow/                        # PostgreSQL-backed durable Saga workflow engine & lease recovery
│   ├── plugin-sdk/                      # Zero-import WebAssembly sandbox host with timeout preemption
│   ├── core/                            # Catalog, Inventory, Carts, Checkout, Discounts/Vouchers, Ledger, RBAC, Stripe, B2B, Outbox
│   ├── configurator/                    # Declarative YAML/DAG store configurator & PIM ingestion adapter
│   └── mcp-server/                      # Model Context Protocol (MCP) HTTP JSON-RPC 2.0 & stdio server
│
└── apps/                                # Deployable Full-Stack Applications
    ├── api/                             # Unified Hono gateway, production access/checkout, telemetry (/metrics, SSE), worker
    ├── storefront/                      # Production zero-demo storefront (GET /) + SSR PDP/Checkout/RMA routes
    ├── admin-spa/                       # Modular React 19 + TanStack (Router/Query/Table) 9-route Admin Studio (/admin-spa)
    └── admin/                           # Legacy SSR merchant backoffice (/admin)
```

---

## Benchmark Highlights

Observed on Apple Silicon `arm64` (`npm run bench`):

| Benchmark Tier | Measured Throughput | Latency (`p50` / `p99`) | Notes |
| :--- | :--- | :--- | :--- |
| **Native Rust Batch** (`4-Line Cart + MSI Routing`) | **952,532 ops/sec** | `1.05 us` / `1.24 us` | `10.1x` faster than per-call FFI serialization |
| **Edge WASM Kernel** (`apply_bps + extract_vat_net`) | **12,680,298 ops/sec** | `0.05 us` / `0.48 us` | Browser & edge isomorphic kernel |
| **Node N-API FFI Direct** (`rustApplyBps BigInt ABI`) | **15,586,841 ops/sec** | `0.06 us` / `0.17 us` | Direct native `BigInt` call |
| **Node N-API Full Cart Waterfall** (`4 Lines + Attribution`) | **94,539 ops/sec** | `9.47 us` / `19.13 us` | Full two-pass promotion + attribution |
| **TS BigInt Pro-Rata** (`Hare-Niemeyer, 5 Lines`) | **420,716 ops/sec** | `1.03 us` / `3.45 us` | Exact zero-penny-loss allocation |

---

## Quickstart

### Prerequisites

- **Node.js** >= `22.0.0` (uses native `--experimental-strip-types`)
- **Rust** >= `1.85.0` (`cargo`)
- **PostgreSQL 16/17** (optional for hermetic `npm test`; required for `npm run test:pg-live` and production mode via **Apple Container** or **Docker Compose**)

### 1. Clone & Install Dependencies

```bash
git clone https://github.com/EllistonDow/super-ecommerce.git
cd super-ecommerce
npm install
```

### 2. Build SPA & Run Hermetic Test Suites

Runs Vite + TypeScript build for `apps/admin-spa`, Rust workspace unit tests (`17` tests), and full-stack TypeScript unit/integration tests (`151` tests across 18 suites using `OfflinePgPool`):

```bash
npm test

# Individual suites:
npm run build:spa
npm run test:rust
npm run test:ts
```

### 3. Run Live PostgreSQL Integration Tests

#### Option A: Apple Container (macOS `/opt/homebrew/bin/container`)

```bash
# Start local super-postgres container on 127.0.0.1:5438
./docker/manage-containers.sh start

# Run live PostgreSQL Wire Protocol + Full-Stack HTTP integration tests (9 tests)
npm run test:pg-live

# Optional: inspect bootstrap tables, GIN indexes, and FOR UPDATE SKIP LOCKED latency
node --experimental-strip-types packages/db/src/pg-container-bootstrap.ts
```

#### Option B: Docker Compose (PostgreSQL 17)

Compose requires an explicit database password. The host port is bound to `127.0.0.1:5438` by default.

```bash
export SUPER_PG_PASSWORD='local-development-only-password'
docker compose up -d postgres
SUPER_PG_PORT=5438 npm run test:pg-live
```

### 4. Launch Development Server

Start the unified development server on port `4100`:

```bash
npm run dev
```

Or launch Apple Container PostgreSQL, apply bootstrap DDL, and start the server together:

```bash
./dev.sh
```

Visit the running surfaces:
- **Production Storefront**: [http://localhost:4100](http://localhost:4100) — channel switching (`us-retail` USD / `eu-flagship` EUR), GIN-indexed facet filtering, guest cart token (`X-Super-Guest-Token`), customer login/registration, and checkout.
- **Admin Studio SPA (React 19 + TanStack)**: [http://localhost:4100/admin-spa](http://localhost:4100/admin-spa) — 9 modular operational views:
  1. `Overview` (Trial Balance `Debit == Credit`, engine status, SKU analytics)
  2. `Orders & OMS` (keyset pagination, pre-fulfillment edit, fulfill/cancel, partial RMA)
  3. `Carts & Payments` (guest/member carts, 3DS2 challenge & manual capture)
  4. `Inventory & Outbox` (MSI slot adjustment, TTL hold reaper, saga lease recovery, outbox relay)
  5. `B2B` (companies, cost centers, Net-30 PO approval workflow)
  6. `Customers & RBAC` (customer store credit, dynamic PostgreSQL roles & audit logs)
  7. `Discounts` (persisted vouchers & promotions CRUD)
  8. `PIM Integration` (channel publication status & ingestion audit trail)
  9. `MCP Copilot` (interactive `/mcp` JSON-RPC 2.0 tool runner)
- **Legacy SSR Admin Backoffice (deprecated, frozen)**: [http://localhost:4100/admin](http://localhost:4100/admin) — use `/admin-spa/` for all active operations
- **API & Telemetry**: `/healthz`, `/openapi.json`, `/metrics`, `/api/admin/events`, `/mcp`, `/graphql`

---

### Production HTTP Access

Expose the production API (`npm run start:api`) through an HTTPS reverse proxy that preserves the original `Host`. Rate-limit public sign-in and registration at the proxy, and do not expose the plaintext backend port directly to public clients.

- **Host process:** `npm run start:api` defaults to `127.0.0.1:4100`. Point a reverse proxy on the same host at that address. Only override `HOST` for a trusted private network.
- **Docker Compose:** Set a deployment-specific `SUPER_PG_PASSWORD` before starting the stack. PostgreSQL binds to `127.0.0.1:5438` by default; `app:4100` stays on the Compose network without a published host port. Start the included Caddy HTTPS reverse proxy (`docker/Caddyfile`) with `docker compose --profile proxy up -d` or attach your own ingress proxy to that network.
- **Health & Abuse Guards:** `/healthz` returns `503` when PostgreSQL cannot be queried. `prod-server.ts` enforces request body size limits (`1 MiB` standard, `5 MiB` webhooks, returning `413`), and `production-access.ts` applies sliding-window rate limiting (`429`) on `/api/admin/login`, `/rpc/customers.login`, and `/rpc/customers.register` plus `nosniff` / `DENY` / `Referrer-Policy` headers.

The development server (`dev-server.ts`) and in-process gateway are intended for local demos and trusted tests.

| Setting | Purpose |
| :--- | :--- |
| `SUPER_PG_PASSWORD` | Required by Docker Compose and when `NODE_ENV=production` for PostgreSQL, the API, and the worker. Set a strong deployment-specific value. |
| `SUPER_PG_USE_WIRE` | Required to be `"1"` when `NODE_ENV=production`; `prod-server.ts` and `worker.ts` fail fast instead of falling back to `OfflinePgPool`. |
| `SUPER_PG_SSL` | Optional TLS mode (`require` / `prefer`) for external managed PostgreSQL instances. |
| `SUPER_TRUSTED_PROXY` | Set to `"1"` only behind a trusted reverse proxy (e.g., Caddy) so rate limiting uses `X-Forwarded-For` / `X-Real-IP`. Defaults to `false` (socket IP only). |
| `SUPER_CORS_ORIGINS` | Comma-separated allowlist of browser origins permitted for cross-origin API requests in production. Omit for same-origin only (wildcard `*` is disabled in production). |
| `STRIPE_PUBLISHABLE_KEY` | Paired Stripe publishable key passed to the production storefront so Stripe Payment Element mounts at checkout. |
| `SUPER_ADMIN_SESSION_SECRET` | Production `/admin-spa`, administrator RPC, `/metrics`, `/api/admin/events`, and `/mcp`. Use a random secret of at least 32 bytes; bundled demo accounts are rejected. |
| `SUPER_CUSTOMER_SESSION_SECRET` | Customer registration, login, and scoped customer RPC. Use a separate random secret of at least 32 bytes. |
| `SUPER_PIM_WEBHOOK_TOKEN` & `SUPER_PIM_WEBHOOK_SOURCE` | `POST /api/pim/webhook`. Use a random Bearer token of at least 32 bytes and set the expected connector `systemSource`. |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signature verification (`STRIPE_WEBHOOK_PREVIOUS_SECRET` optionally accepts a retiring secret during rotation). |

Routes whose credentials are not configured return `503`. Provision the first production administrator once against your PostgreSQL instance:

```bash
SUPER_PG_USE_WIRE=1 \
SUPER_BOOTSTRAP_ADMIN_EMAIL=admin@example.com \
SUPER_BOOTSTRAP_ADMIN_PASSWORD='<strong-secret>' \
npm run admin:provision
```

Customer clients authenticate via `Authorization: Bearer <sessionToken>`. Newly created guest carts return a `cartId` and `guestToken` passed in `X-Super-Guest-Token`; guest carts merge automatically upon customer login, while checkout and payment require a customer session.

### Production Checkout

Production checkout requires PostgreSQL (`SUPER_PG_USE_WIRE=1`) and a Stripe secret key. API startup applies migrations `0007` (`production_checkouts`) and `0008` (`voucher_code`, `voucher_consumed`).

| Setting | Value |
| :--- | :--- |
| `STRIPE_SECRET_KEY` | Stripe server key paired with a matching client publishable key. |
| `SUPER_CHECKOUT_CHANNEL` | Slug of the single active DTC channel accepting production payments. |
| `SUPER_CHECKOUT_TAX_RATE_BPS` | Fixed rate for merchandise and freight (`0`–`10000` basis points). |
| `SUPER_CHECKOUT_SHIPPING_MINOR` | Fixed freight price in the channel's integer minor units (`0` for free shipping). |

```mermaid
sequenceDiagram
    autonumber
    actor Client as Customer Browser / App
    participant API as Production API (/rpc/*)
    participant DB as PostgreSQL (production_checkouts & vouchers)
    participant MSI as Slotted MSI Inventory
    participant Stripe as Stripe PaymentIntents API

    Client->>API: POST /rpc/payments.createIntent { cartId, idempotencyKey }
    API->>DB: Resolve published channel prices, server-verified voucher, tax & freight
    API->>Stripe: Create manual-capture PaymentIntent
    API->>DB: Persist frozen quote in production_checkouts (15m TTL)
    API-->>Client: { checkoutId, paymentIntentId, clientSecret, pricing, amount }

    Client->>Stripe: Confirm PaymentIntent (3DS / card authorization)
    Stripe-->>Client: Authorized (requires_capture)

    Client->>API: POST /rpc/checkout.complete { checkoutId, paymentIntentId }
    API->>Stripe: Verify authorization status
    API->>DB: Atomically consume voucher usage_limit (if applied)
    API->>MSI: Allocate stock slots (FOR UPDATE SKIP LOCKED)
    API->>Stripe: Capture authorized amount & verify receipt
    API->>DB: Commit order + ledger + transactional outbox
    API-->>Client: Order confirmation (idempotent on retry)
```

Quotes must reach inventory allocation within 15 minutes. Failed or cancelled preparations release consumed voucher usage and inventory reservations cleanly, and Stripe `charge.refunded` / `charge.dispute.created` webhooks reconcile ledger state.

---

## Core Subsystems

1. **CQRS 0-JOIN Read Projections (`catalog_channel_projections`)**: Precomputed per-channel rows collapse product metadata, merged attributes, effective prices, and available stock into single-index scans plus hybrid Okapi BM25 + 64D semantic cosine search (Reciprocal Rank Fusion `k=60`).
2. **Durable Saga Checkout & Recovery Worker (`apps/api/src/worker.ts`)**: `PgWorkflowStateStore` persists step logs and mutual-exclusion leases; `SagaRecoveryWorker` reaps expired reservations, recovers crashed saga leases across checkout/edit/fulfill/cancel workflows, and dispatches HMAC-SHA256 signed Outbox webhooks (`SUPER_OUTBOX_WEBHOOK_URLS`).
3. **Append-Only Double-Entry Ledger & Store Credit**: Enforces `Debit == Credit` trial balances and `CHECK (balance_after >= 0)` store credit invariants under row-level `FOR UPDATE` locking.
4. **PostgreSQL Dynamic RBAC (`admin_roles`, `admin_users`, `admin_audit_logs`)**: Evaluates role permissions live per request and records immutable allow/deny audit entries.
5. **Model Context Protocol (MCP) Server (`POST /mcp` & `npm run mcp`)**: Exposes `diagnose_price_waterfall`, `diagnose_stock_availability_doctor`, `search_catalog_hybrid`, and `preview_store_config_diff`.

---

## CLI Tools

```bash
# Declarative Commerce-as-Code Configurator
npm run configurator diff
npm run configurator deploy

# Multi-tier Rust N-API + WASM + TS BigInt Benchmark
npm run bench

# Standalone Background Worker (Saga recovery + Outbox relay)
npm run start:worker

# Stdio MCP Server
npm run mcp
```

---

## Verification & Test Status

Verified locally in `v0.17.0` (including live PostgreSQL via Apple Container `super-postgres`, full Rust/TypeScript/SPA suites, `scripts/smoke-e2e.mjs`, and live Chromium E2E):

- **SPA Build (`npm run build:spa`)**: `tsc --noEmit && vite build` passed (`195 modules transformed`).
- **Rust Workspace (`npm run test:rust`)**: **`17 / 17` Passed** (`commerce_kernel`: 16, `kernel_wasm`: 1).
- **TypeScript Full-Stack (`npm run test:ts`)**: **`179 / 179` Passed** across 18 suites (`0` failed, `0` skipped).
- **Live PostgreSQL Integration (`npm run test:pg-live`)**: **`10 / 10` Passed** across 2 suites (`0` failed, `0` skipped).
- **Total Verified Automated Tests**: **`206 / 206` Passed**.

---

## License

This project is licensed under the [MIT License](LICENSE).
