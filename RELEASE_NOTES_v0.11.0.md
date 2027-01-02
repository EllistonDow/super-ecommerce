# Super Ecommerce `v0.11.0` — Tabbed Discounts Studio & Multi-Route Storefront Links

## Overview

`v0.11.0` finishes tabbing the last dense single-scroll Admin Studio page (`DiscountsPage`) and connects the primary Storefront home page directly to all modular multi-route SSR pages (`/search`, `/checkout`, `/orders/lookup`, `/account`), backed by end-to-end smoke checks.

## What's Changed

1. **Tabbed Discounts, Promotions & Gift Cards Studio (`apps/admin-spa/src/routes/DiscountsPage.tsx`)**:
   - Split the 698-line page into 3 accessible tabs with live badge counts: **Vouchers**, **Promotions**, and **Gift Cards** (with `initialTab` prop for SSR testing).
   - Shared status banners and creation/edit dialogs across all tabs.
   - With `v0.9.0` (`OrdersOmsPage`, `SitesShippingTaxPage`), `v0.10.0` (`CatalogMediaPage`), and `v0.11.0` (`DiscountsPage`), **100% of dense Admin Studio workspaces are now tabbed**.
2. **Storefront Multi-Route Quick Navigation (`apps/storefront/src/production-storefront.ts`)**:
   - Added quick links in the channel banner connecting `/` to the live SSR routes `/search`, `/checkout`, `/orders/lookup`, and `/account` (preserving zero em-dashes and zero en-dashes).
3. **Smoke Coverage for Multi-Route SSR Pages (`scripts/smoke-e2e.mjs`)**:
   - Added HTTP `200` + `<main>` checks for `/search`, `/checkout`, `/orders/lookup`, and `/account`.
4. **Tests & Versioning (`apps/admin-spa/src/admin-spa.test.ts`, `README.md`)**:
   - Added SSR assertions covering every tab of `DiscountsPage`.
   - Bumped workspace versions uniformly to `0.11.0`.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke` against live `prod-server.ts` + `super-postgres`: `PASS` (including `/search`, `/checkout`, `/orders/lookup`, `/account`).
- Live Chromium QA:
  - `/` (Storefront): verified quick navigation links (`Search`, `Checkout`, `Track Order`, `Account`) in the channel banner; all 4 modular SSR routes (`/search`, `/checkout`, `/orders/lookup`, `/account`) returned `HTTP 200` with visible `<main>` content.
  - `/admin-spa/discounts`: verified `v0.11.0` sidebar subtitle and all 3 tabs (`Vouchers (1)`, `Promotions (0)`, `Gift Cards (0)`) with their respective tables.
  - Zero console/page errors, zero HTTP 5xx, zero Admin Studio 4xx (stale guest cart ID triggers expected `404` on `carts.createOrGet` before recreating on Storefront).
