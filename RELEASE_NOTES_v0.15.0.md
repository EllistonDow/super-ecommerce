# Super Ecommerce `v0.15.0` — Unified Saleor List Cards & Two-Column Order Detail Modal

## Overview

`v0.15.0` finishes the Saleor / Macaw-style workspace polish on the two busiest merchant views (**Orders** and **Catalog & Media**): tabs, search bars, and data tables now live seamlessly inside a single flat white **`.list-card`**, and the **OMS Order Inspection Modal** opens as a wide **two-column Saleor detail view**.

## What's Changed

1. **Unified Saleor List-View Cards (`apps/admin-spa/src/styles/app.css`)**:
   - Added `.list-card`, `.list-card-toolbar`, and `.list-card-search` with hairline dividers and duplicate-border suppression on embedded `.table-wrapper` elements.
2. **Orders & Catalog Unified List Workspaces (`OrdersOmsPage.tsx`, `CatalogMediaPage.tsx`)**:
   - Merged underline tabs, search filter toolbar, live item count, and table into a single unified `.list-card` on both `/admin-spa/orders` and `/admin-spa/catalog`.
3. **Wide Two-Column OMS Order Detail Modal (`LightDismissDialog.tsx`, `OrdersOmsPage.tsx`)**:
   - Added optional `wide` prop (`min(980px, 95vw)`) to `LightDismissDialog`.
   - Reorganized **Inspect / Edit OMS** into a 2/3 + 1/3 Saleor detail layout:
     - Left column: Pre-Fulfillment Order Line Edit form, Dispatched Parcels, Carrier Tracking Timeline.
     - Right rail: Order Summary (status badge, gross total, 1-unit RMA buttons) and Fulfillment / Cancel actions.
4. **Tests (`apps/admin-spa/src/admin-spa.test.ts`)**:
   - Asserted `.list-card` and `.detail-grid` exist in the compiled CSS bundle.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`, `195 modules`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`178/179` parallel due to `kernel.test.ts` p99 spike at `1100.93us`; re-run isolated `kernel.test.ts` passed `8/8` in `27.6ms`).
- `SUPER_PG_PORT=5438 npm run test:pg-live`: `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke`: `PASS`.
- Live Chromium QA (`1280x800`):
  - `/admin-spa/orders`: verified `v0.15.0 Studio`, unified `.list-card` (`986px`, table `984px`) integrating tabs + search + table with zero clipping, and wide 2-column OMS modal (`980x697px`: `Pre-Fulfillment Order Line Edit` left, `Summary` + `Fulfillment & Cancel` right).
  - `/admin-spa/catalog`: verified unified `.list-card` (`986px`, table `984px`) on both `Products (46)` and `Media Library (0)` with zero horizontal overflow at `1280px`.
  - Zero console/page errors and zero HTTP 4xx/5xx responses.
