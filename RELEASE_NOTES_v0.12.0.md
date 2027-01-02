# Super Ecommerce `v0.12.0` — Unified Storefront Cart/Session Storage & Stale PDP Cart Recovery

## Overview

`v0.12.0` fixes two real end-to-end Storefront bugs uncovered while tracing the `carts.createOrGet -> 404` observation across the multi-route pages: split-brain `localStorage` keys between `/`, `/products/:slug`, and `/checkout`/`/orders/lookup`/`/account`, and missing stale-cart retry logic on standalone PDP **Add to Cart**.

## What's Changed

1. **Unified Multi-Route Cart & Session Storage (`apps/storefront/src/pages/multi-route-pages.ts`)**:
   - Aligned `/checkout`, `/orders/lookup`, and `/account` to read and write the canonical shared keys used by `/` and `/products/:slug`:
     - `super_prod_cart:<channelSlug>` (JSON `{ cartId, guestToken }`)
     - `super_prod_customer_session` (JSON `{ sessionToken, customer }`)
   - Kept graceful fallback reads for legacy plain keys (`super_cart_id:*`, `super_guest_token:*`, `super_customer_token`) and cleared both keys on GDPR account deletion.
   - Customers adding items on `/` or `/products/:slug` now see the exact same cart and login session on `/checkout` and `/account`.
2. **Stale Cart Retry on Standalone PDP (`apps/storefront/src/standalone-pdp.ts`)**:
   - Attached HTTP `status` to errors thrown by `rpcPost`.
   - Caught `404` / `401` when calling `carts.createOrGet({ cartId: savedCart.cartId })` during **Add to Cart**, cleared the stale cart from `localStorage`, and automatically retried without `cartId`.
3. **Regression Tests (`apps/storefront/src/production-storefront.test.ts`)**:
   - Asserted canonical `super_prod_cart:` / `super_prod_customer_session` storage usage on `/checkout` and `/account` and stale-cart retry logic on standalone PDP.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`178/179` parallel due to `kernel.test.ts` p99 spike at `1111.84us` during concurrent container start; re-run isolated `kernel.test.ts` passed `8/8` in `27.2ms`).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke` against live `prod-server.ts` + `super-postgres`: `PASS`.
- Live Chromium QA:
  - `/` auto-recovered prior stale cart ID -> `cart_dedb852be9dd495d83` (`HTTP 200`).
  - `/products/kronos-magnesium-pointer?channel=us-retail` **Add to Cart**: `carts.createOrGet` (`200`) + `carts.upsertLine` (`200`, `KR-MG8K-SLV`, `totalGrossAmount: "16110"`) + green success banner.
  - `/checkout` read the exact shared cart from `super_prod_cart:us-retail` (`POST /rpc/carts.applyVoucher` called with live `cartId`, returning expected `422 Voucher 'NOPE_CODE' is not eligible (NOT_FOUND)`).
  - Reloading `/` returned `HTTP 200` on `carts.createOrGet` with `Cart ( 1 )`, zero `404`/`5xx`, and zero console errors.
