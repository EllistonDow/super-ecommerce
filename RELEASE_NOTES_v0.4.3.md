# Super Ecommerce `v0.4.3` — Production Edge Hardening, Caddy TLS Proxy & Live Browser E2E Verification

## Overview

`v0.4.3` hardens the production HTTP server against payload and brute-force abuse, ships a turnkey Caddy HTTPS reverse proxy configuration for Docker Compose, refines Apple Container PG version/volume handling, fixes live UX issues uncovered during end-to-end browser QA against Apple Container PostgreSQL, and verifies all 178 automated tests.

## What's Changed

1. **Production HTTP Abuse & Payload Protection (`apps/api/src/prod-server.ts`, `apps/api/src/production-access.ts`)**:
   - Added bounded request body reading in `prod-server.ts` (`1 MiB` default, `5 MiB` for `/api/pim/webhook` and `/webhooks/stripe`), cleanly returning `413` JSON on oversized payloads.
   - Added sliding-window rate limiting (`429 Too Many Requests` + `Retry-After`) on `/api/admin/login`, `/rpc/customers.login`, and `/rpc/customers.register`.
   - Enforced baseline security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`) across all production responses.

2. **Turnkey HTTPS Reverse Proxy & Apple Container Alignment (`docker/Caddyfile`, `docker-compose.yml`, `docker/manage-containers.sh`)**:
   - Added `docker/Caddyfile` and an optional `proxy` service (`caddy:2-alpine`, `--profile proxy`) in `docker-compose.yml` preserving `Host`/`X-Forwarded-Proto` and disabling buffering for `/api/admin/events` SSE streams.
   - Updated `docker/manage-containers.sh` with `--platform linux/arm64`, `SUPER_PG_IMAGE` override, and separate volume selection when targeting `postgres:17*`.

3. **Live Browser E2E QA & UX Fixes (`apps/storefront/src/production-storefront.ts`, `apps/admin-spa/src/routes/OrdersOmsPage.tsx`)**:
   - Verified `http://127.0.0.1:4105/` (Production Storefront) and all 9 `/admin-spa` routes (`Overview`, `Orders & OMS`, `Carts & Payments`, `Inventory & Outbox`, `MCP Copilot`, `PIM Integration`, `B2B`, `Customers & RBAC`, `Discounts`) against live Apple Container PostgreSQL with zero console/page errors.
   - Fixed `#catalog-search-status` remaining hidden after `runHybridSearch` / reset in `production-storefront.ts` and widened the order filter input (`minInlineSize: 240px`) in `OrdersOmsPage.tsx` so its placeholder no longer clips.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17` Rust tests), and `npm run test:ts` (`152/152` tests across 18 suites).
- `npm run test:pg-live`: `9/9` real PostgreSQL integration tests passing against local Apple Container `super-postgres` (`127.0.0.1:5438`).
- Live Browser E2E QA: verified Production Storefront (`/`) + Admin login + all 9 `/admin-spa` routes against `prod-server.ts` + Apple Container `super-postgres`.
