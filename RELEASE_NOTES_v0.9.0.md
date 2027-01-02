# Super Ecommerce `v0.9.0` — Tabbed Orders & Settings Studios and 1280px Overflow Fix

## Overview

`v0.9.0` finishes decomposing the remaining dense single-scroll Admin Studio workspaces (`Orders & OMS Studio` and `Global Sites, Shipping, Tax & Email Channels`) into focused accessible tab views, and fixes the minor `1280px` horizontal overflow in the `Customers & GDPR` table.

## What's Changed

1. **Tabbed Orders & OMS Studio (`apps/admin-spa/src/routes/OrdersOmsPage.tsx`)**:
   - Split the page into 3 accessible tabs with live badge counts: **Orders Ledger**, **RMA & Cancel Queue**, and **Edit Audit Trail**.
   - Scoped search and cursor-pagination controls to the **Orders Ledger** tab while keeping the status banner, OMS inspection modal, and destructive confirmation dialogs shared across tabs.
   - Added `initialTab` prop for deterministic SSR tab rendering tests.
2. **Tabbed Global Sites, Shipping, Tax, FX & Email Studio (`apps/admin-spa/src/routes/SitesShippingTaxPage.tsx`)**:
   - Split the page into 5 accessible tabs with live badge counts: **Global Sites**, **Shipping**, **Tax Rules**, **FX Rates**, and **Email & Logs**.
   - Added `initialTab` prop for deterministic SSR tab rendering tests.
3. **`1280px` Table Overflow Fix (`apps/admin-spa/src/routes/CustomersRbacPage.tsx`)**:
   - Truncated long customer email addresses with ellipsis + hover `title` (`maxInlineSize: 200px`) and tightened action button spacing with wrapping so all 5 columns fit cleanly at `1280px` width without horizontal scrolling.
4. **Updated Tests & Docs (`apps/admin-spa/src/admin-spa.test.ts`, `README.md`)**:
   - Added SSR assertions covering every tab of `OrdersOmsPage` and `SitesShippingTaxPage`.
   - Synced `README.md` verification counts with the actual test suite (`206/206`: 17 Rust + 179 TS + 10 live PG).

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke` against live `prod-server.ts` + `super-postgres`: `PASS`.
- Live Chromium QA (`1280x800`):
  - `/admin-spa/orders`: verified `v0.9.0` sidebar subtitle, 3 tabs (`Orders Ledger (2)`, `RMA & Cancel Queue (0)`, `Edit Audit Trail (0)`), and search bar scoping.
  - `/admin-spa/settings`: verified 5 tabs (`Global Sites (2)`, `Shipping (1)`, `Tax Rules (0)`, `FX Rates (1)`, `Email & Logs (0)`) and each section's controls/tables.
  - `/admin-spa/customers`: verified zero horizontal overflow (`table` width `966px` within `.table-wrapper` inner width `966px`), email ellipsis truncation, and all 3 action buttons visible without clipping.
  - Zero console/page errors and zero HTTP 4xx/5xx responses across the entire check.
