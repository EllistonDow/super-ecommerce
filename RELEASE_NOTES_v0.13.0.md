# Super Ecommerce `v0.13.0` — Saleor / Macaw-Style Admin Studio Redesign

## Overview

`v0.13.0` transforms the entire React 19 + TanStack Admin Studio (`apps/admin-spa`) into a crisp, high-density **Saleor Dashboard (Macaw UI)** design system — defaulting to clean Light Mode with an explicit **Light / Dark theme toggle** persisted in `localStorage`.

## What's Changed

1. **Saleor / Macaw Design System Tokens (`apps/admin-spa/src/styles/app.css`)**:
   - Crisp default Light Mode (`#F7F7F9` canvas, `#FFFFFF` flat hairline cards, `#E4E4E7` borders, monochrome `#18181B` primary CTAs, soft pastel tinted status pills, subtle hover dividers, underline tab bars).
   - Full `[data-theme="dark"]` Saleor Charcoal dark palette (`#111114` canvas, `#18181B` cards, `#2C2C33` borders).
   - Preserves `light-dark()`, `@container` responsive tables, and `:user-invalid` form semantics.
   - Instant visual upgrade across all 13 Admin Studio routes.
2. **Grouped Sidebar & Workspace Topbar (`apps/admin-spa/src/router.tsx`)**:
   - Reorganized flat 13-item navigation into domain groups: **Home**, **Catalog**, **Orders**, **Customers**, **Discounts**, **Operations**, **Configuration**.
   - Added compact `SE` brand mark, sticky workspace topbar with live breadcrumb (`Group / Page`), **Storefront ↗** quick link, **Light / Dark mode** toggle, and bottom operator footer chip.
3. **Saleor 2/3 + 1/3 Home Dashboard (`apps/admin-spa/src/routes/OverviewPage.tsx`)**:
   - Main left column: 2×2 KPI grid (GMV/AOV, Debits, Credits, CVR/Return Rate), **Top SKU Gross Revenue** chart, and **Double-Entry Subledger Trial Balance**.
   - Right rail: **Engine & Storage**, **Top Products** compact list, **Sales Channels** status card, and **Quick Actions** links.
4. **Tests (`apps/admin-spa/src/admin-spa.test.ts`)**:
   - Added CSS assertions verifying `[data-theme="dark"]` and `.overview-grid` in the compiled SPA bundle.

5. **`1280x800` Overflow Fixes (`apps/admin-spa/src/styles/app.css`, `apps/admin-spa/src/routes/CatalogMediaPage.tsx`)**:
   - Removed `min-inline-size: 640px` and tightened cell padding for tables inside `.overview-col` so the Trial Balance table fits cleanly inside the 2/3 left column (`620.03px` within `622.03px`).
   - Enabled clean wrapping for long product names/slugs and `Variants & Channel Pricing` in `CatalogMediaPage`, shrinking the table from `1761.72px` to `984px` inside `986px` so `Media` and `Actions` stay visible with zero horizontal clipping.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`, `195 modules`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`admin-spa` `3/3` after CSS minifier regex update).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke`: `PASS`.
- Live Chromium QA (`1280x800`):
  - Verified default Light Mode, all 7 sidebar groups, sticky breadcrumb topbar (`Home / Overview & Ledger`), `Storefront ↗`, 2-column Overview layout, and working **Dark mode / Light mode** toggle.
  - Verified zero clipping on `/admin-spa/` (`620.03px` / `622.03px`), `/admin-spa/orders` (`984px` / `986px`), and `/admin-spa/catalog` (`984px` / `986px`).
  - Zero console/page errors and zero HTTP 4xx/5xx responses across the entire check.
