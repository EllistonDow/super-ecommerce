# Super Ecommerce `v0.5.0` — Self-Service Core, Pluggable I/O Ports, SEO Routes & Production Readiness

## Overview

`v0.5.0` completes the practical production-readiness boundary (**state and security in Core, external I/O behind Ports/Outbox Apps, pure compute in WASM sandboxes**) and resolves day-one operational friction discovered during usability review.

## What's Changed

1. **Day-One Usability & Ops Fixes**:
   - Fixed `dev.sh` launcher command (`exec npm start` -> `exec npm run dev`).
   - Added `.env.example` documenting all runtime, PostgreSQL, session, Stripe, checkout, PIM, Outbox, and Caddy proxy settings.
   - Updated `docker/Caddyfile` to forward `X-Real-IP {remote_host}` and documented `SUPER_TRUSTED_PROXY=1` in `docker-compose.yml` when enabling `--profile proxy`.
   - Added `onUnauthorized` hook to `apps/admin-spa/src/api/rpc-client.ts` and wired `apps/admin-spa/src/main.tsx` to redirect expired admin sessions (`401`) to `/api/admin/login`.

2. **Core Self-Service Flows & Migration `0010` (`packages/core/src/customer-self-service.ts`)**:
   - Added migration `0010_password_resets_and_storefront_ops.sql` (`customer_password_reset_tokens`, `customer_rma_requests`, `media_assets`).
   - Implemented anti-enumeration password reset (`customers.requestPasswordReset` / `customers.confirmPasswordReset`) storing only SHA-256 token hashes, enforcing single-use consumption, and emitting `customer.password_reset_requested` via Transactional Outbox.
   - Implemented customer-owned cancellation / RMA request submission (`customers.requestRma` / `customers.listRmaRequests`) and admin review (`rma.listRequests` / `rma.decideRequest`) with strict state transitions and Outbox events.
   - Added `media_assets` relational metadata registration in Core for direct-to-object-storage uploads.

3. **Pluggable External I/O Ports (`packages/core/src/ports.ts`)**:
   - Defined zero-dependency ports for `NotificationSenderPort`, `ObjectStoragePort`, `TaxCalculatorPort`, and `ShippingRatePort`, with built-in `InMemoryNotificationAdapter` and `FixedRateTaxCalculatorAdapter` defaults.

4. **Storefront Self-Service UI & SEO Routes (`apps/storefront`, `apps/api`)**:
   - Added `GET /robots.txt`, `GET /sitemap.xml`, and `GET /products/:slug` (focused SEO metadata and auto-opened PDP modal; `404` on unpublished slugs).
   - Added "Forgot Password?" request/confirm flow and order-level self-service cancellation/return request form in `production-storefront.ts`.

*(Includes production fail-fast DB guards, migration `0009` shared `PgAuthRateLimiter`, socket-IP proxy trust hardening, CORS allowlist, GraphQL read gateway expansion, and storefront PDP/address/order modals from commit `7fc0ba6`.)*

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17` Rust tests), and `npm run test:ts` (`158/158` TypeScript tests across 18 suites).
- `npm run test:pg-live`: `9/9` real PostgreSQL integration tests passing against local Apple Container `super-postgres` (`127.0.0.1:5438`).
