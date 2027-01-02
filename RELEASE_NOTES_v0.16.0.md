# Super Ecommerce `v0.16.0` — 100% Unified Saleor List Cards & Sidebar Iconography

## Overview

`v0.16.0` completes the Saleor / Macaw-style visual polish across **every remaining tabbed Admin Studio page** (`Customers`, `Discounts`, `Settings`, `Growth`) and adds crisp minimalist `15px` stroke SVG icons across the collapsible sidebar navigation tree.

## What's Changed

1. **Unified `.list-card` Across All Tabbed Workspaces**:
   - Upgraded `CustomersRbacPage.tsx`, `DiscountsPage.tsx`, `SitesShippingTaxPage.tsx`, and `GrowthEngagementPage.tsx` to wrap underline tabs, filter toolbars, and tables seamlessly inside a single flat white `.list-card`.
   - Added hairline divider rule (`.list-card .table-wrapper + .table-wrapper`) separating stacked tables cleanly inside the RBAC & Audit Logs tab.
   - All 6 tabbed Admin Studio workspaces (`Orders`, `Catalog`, `Customers`, `Discounts`, `Settings`, `Growth`) now share the exact same cohesive Saleor layout.
2. **Minimalist Sidebar Iconography (`apps/admin-spa/src/router.tsx`, `apps/admin-spa/src/styles/app.css`)**:
   - Added zero-dependency `15px` inline stroke SVG icons for **Home**, **Catalog**, **Orders**, **Customers**, **Discounts**, **Operations**, and **Configuration**.
   - Subtle focus rings on `.list-card-search` and clean card border transitions.
3. **Tests (`apps/admin-spa/src/admin-spa.test.ts`)**:
   - Asserted `.nav-label-wrap` exists in the compiled CSS bundle and bumped all workspace versions to `0.16.0`.

4. **`1280x800` Inner-Table Polish (`CustomersRbacPage.tsx`, `GrowthEngagementPage.tsx`)**:
   - Truncated long audit log IDs/emails with hover `title`, wrapped actions, and compacted timestamps (`YYYY-MM-DD HH:MM:SS`) so the Audit Log table fits cleanly at `984px / 986px`.
   - Wrapped review title/body, truncated `productId`, upgraded status to styled `.badge`, and wrapped action buttons so `Reject` is fully visible at `984px / 986px`.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`, `195 modules`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `SUPER_PG_PORT=5438 npm run test:pg-live`: `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke`: `PASS`.
- Live Chromium QA (`1280x800`):
  - Verified `v0.16.0 Studio` header and crisp `15px` inline SVG icons for `Home` and all 6 collapsible groups.
  - Verified unified `.list-card` with zero horizontal clipping (`984px / 986px`) on `/admin-spa/orders`, `/admin-spa/customers?tab=rbac` (both tables), `/admin-spa/discounts`, `/admin-spa/settings` (`Global Sites` & `Email & Logs`), and `/admin-spa/growth` (`Reject` button fully visible).
  - Verified Dark Mode / Light Mode icon and divider contrast on `/admin-spa/orders`.
  - Zero console/page errors and zero HTTP 4xx/5xx responses across Admin Studio.
