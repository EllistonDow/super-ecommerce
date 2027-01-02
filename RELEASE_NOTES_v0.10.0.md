# Super Ecommerce `v0.10.0` — Drag-and-Drop Media Gallery & Storefront Pagination/Price Filters

## Overview

`v0.10.0` completes the next wave of Admin Studio and Storefront usability upgrades: a tabbed **Catalog & Media** studio with drag-and-drop file upload + gallery reordering, and live PostgreSQL-backed pagination (`Prev` / `Next` + `Per Page`) and `Max Price` filtering on the production Storefront.

## What's Changed

1. **Tabbed Catalog & Media Studio + Drag-and-Drop Upload (`apps/admin-spa/src/routes/CatalogMediaPage.tsx`)**:
   - Split the page into 2 accessible tabs with live badge counts: **Products** and **Media Library** (plus `initialTab` prop for SSR testing).
   - Clicking **Media Gallery** on any product switches straight to **Media Library** scoped to that product.
   - Added a drag-and-drop & file-picker image upload zone (`accept="image/*"`, thumbnail preview, real byte size), presigned HTTP `PUT` upload when real S3/R2 credentials are active (safe fallback notice in `local-mock` mode), and **Up / Down / Set Primary** gallery reordering backed by `rpc.media.reorderAssets`.
2. **Storefront Server-Side Pagination & Price Filtering (`apps/storefront/src/production-storefront.ts`)**:
   - Upgraded `#catalog-search-form` with **Max Price** (BigInt exact minor-unit conversion, zero floats), **Per Page** (`12` / `24` / `48`), and **Newest** sort option.
   - Switched catalog queries to **`POST /rpc/catalog.multilingualSearch`** with exact `totalCount`, `limit`, `offset`, `maxPriceAmount`, `inStockOnly`, and `sortBy`.
   - Added **Previous / Page X of Y / Next** pagination bar (`#catalog-pagination`) below `#catalog-products-grid`, preserving zero em-dashes and zero en-dashes.
3. **Tests & Smoke Coverage (`apps/admin-spa/src/admin-spa.test.ts`, `scripts/smoke-e2e.mjs`)**:
   - Added SSR assertions for `CatalogMediaPage` tabs, dropzone, and file input.
   - Added `scripts/smoke-e2e.mjs` assertions for Storefront filter/pagination controls and live `POST /rpc/catalog.multilingualSearch` (`totalCount`).

## Architecture Note

- Legacy `apps/admin` remains deprecated (still imported by `apps/api/src/dev-server.ts`, which powers `api.test.ts` and `pg-live-http.integration.test.ts`).

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke` against live `prod-server.ts` + `super-postgres`: `PASS`.
- Live Chromium QA:
  - `/` (Storefront): verified `Max Price`, `Per Page` (`12`/`24`/`48`), and `Sort` (`Relevance`/`Newest`/`Price: Low to High`/`Price: High to Low`); `POST /rpc/catalog.multilingualSearch` returned `HTTP 200` (`Showing 24 of 43 matching product(s) in 7384 us.`); `Reset` restored clean defaults.
  - `/admin-spa/catalog`: verified `v0.10.0` sidebar subtitle, 2 tabs (`Products (41)`, `Media Library (0)`), Drag-and-Drop upload zone, `Choose File`, `Generate SigV4 Presigned URL`, and `Registered Media Assets` table with `Order` controls.
  - Zero console/page errors; zero 4xx/5xx responses in Admin Studio (on Storefront, a stale cached guest cart ID produced a single expected `404` on `carts.createOrGet` followed by automatic self-healing `200`).
