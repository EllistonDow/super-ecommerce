# Super Ecommerce `v0.4.1` — Production Hardening, Atomic Checkout & Full Admin Studio Release Notes

## Overview

`v0.4.1` hardens the headless commerce engine, storefront, background worker, and Admin Studio SPA for production deployment with strict access controls, PostgreSQL-backed discounts and vouchers, atomic Stripe checkout reservations, observability endpoints, and Apple Container live PostgreSQL verification.

## What's Changed

1. **Production Access Control & Admin Provisioning (`apps/api/src/production-access.ts`, `apps/api/src/provision-admin.ts`, `apps/api/src/prod-server.ts`)**:
   - Enforces explicit session secrets (`SUPER_ADMIN_SESSION_SECRET`, `SUPER_CUSTOMER_SESSION_SECRET`), PIM webhook credentials (`SUPER_PIM_WEBHOOK_TOKEN`, `SUPER_PIM_WEBHOOK_SOURCE`), and Stripe webhook verification in production mode, rejecting bundled demo accounts.
   - Adds `npm run admin:provision` for one-off bootstrap administrator provisioning against PostgreSQL (`SUPER_PG_USE_WIRE=1`).
   - Enforces PostgreSQL RBAC checks across admin RPC routes (`rbac.*`, `channels.*`, `discounts.*`, `inventory.adjustSlot`, `orders.fulfill`, `orders.cancel`, `customers.*`) and documents reverse-proxy deployment in `README.md` and `docker-compose.yml`.

2. **PostgreSQL Discounts/Vouchers & Atomic Production Checkout (`packages/core/src/discounts-vouchers.ts`, `apps/api/src/production-checkout.ts`, migrations `0007` & `0008`)**:
   - Adds `PgDiscountsAndVouchersService` for persisted voucher/promotion CRUD, channel scoping, minimum order validation, and concurrency-safe `usage_limit` consumption/release.
   - Adds `ProductionCheckoutService` backed by migrations `0007_production_checkout.sql` and `0008_production_checkout_voucher.sql` to freeze quotes, atomically consume voucher usage before Stripe capture, allocate inventory, and reconcile refunds/disputes via `stripe-payment-intent.ts` and `stripe-webhook.ts`.
   - Rejects forged client-supplied voucher discounts on `carts.applyVoucher` in favor of server-side voucher resolution.

3. **Zero-Demo Production Storefront & 9-Route Admin Studio SPA (`apps/storefront/src/production-storefront.ts`, `apps/admin-spa/src/routes/*`)**:
   - Mounts `renderProductionStorefrontHtml` at `GET /` with guest cart tokens (`X-Super-Guest-Token`), customer session auth, channel selection, and order list hydration.
   - Expands `apps/admin-spa` to 9 operational routes (`Overview`, `Orders & OMS`, `Carts & Payments`, `Inventory & Outbox`, `B2B`, `Customers & RBAC`, `Discounts`, `PIM Integration`, `MCP Copilot`) with typed RPC methods in `rpc-client.ts`.

4. **Telemetry, SSE Event Bus & Saga Recovery Worker (`apps/api/src/telemetry.ts`, `apps/api/src/worker.ts`)**:
   - Adds Prometheus metrics (`GET /metrics`) and real-time Admin SSE stream (`GET /api/admin/events`) gated by production RBAC.
   - Wires `PgStripePaymentIntentService`, `PgCustomersService`, and OMS edit/fulfill/cancel workflows into `SagaRecoveryWorker`, along with signed HTTP Outbox webhook delivery (`SUPER_OUTBOX_WEBHOOK_URLS`).

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17` Rust tests), and `npm run test:ts` (`151/151` tests across 18 suites).
- `npm run test:pg-live`: `9/9` real PostgreSQL integration tests passing against local Apple Container `super-postgres` (`127.0.0.1:5438`).
