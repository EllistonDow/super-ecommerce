# Super Ecommerce `v0.14.0` — Collapsible Saleor Parent/Child Sidebar & Tab Deep-Links

## Overview

`v0.14.0` upgrades the Admin Studio navigation shell to match **Saleor Dashboard's collapsible parent/child accordion hierarchy**, complete with a vertical child hairline rail, persisted expand/collapse state, a desktop sidebar collapse toggle (`«` / `»`), and real `?tab=` deep-linking straight to every sub-section.

## What's Changed

1. **Collapsible Parent / Child Accordion Tree (`apps/admin-spa/src/router.tsx`)**:
   - **Home** (direct link `/`)
   - **Catalog** *(expanded by default)*: `Products`, `Media Library` (`/catalog?tab=media`), `Categories & Collections`
   - **Orders** *(expanded by default)*: `Orders`, `RMA & Cancels` (`/orders?tab=rma`), `Order Edits` (`/orders?tab=edits`), `Carts & Payments`
   - **Customers**: `Customers & GDPR`, `Subscriptions` (`/customers?tab=subscriptions`), `RBAC & Audit Logs` (`/customers?tab=rbac`), `B2B & PO Approvals`, `Reviews & Loyalty`
   - **Discounts**: `Vouchers`, `Promotions` (`/discounts?tab=promotions`), `Gift Cards` (`/discounts?tab=giftcards`)
   - **Operations**: `Inventory & Outbox`, `PIM Integration`, `MCP Copilot`
   - **Configuration**: `Global Sites`, `Shipping` (`/settings?tab=shipping`), `Tax Rules` (`/settings?tab=tax`), `FX Rates` (`/settings?tab=fx`), `Email & Logs` (`/settings?tab=email`)
   - Added accessible `aria-expanded` / `aria-controls` chevron buttons, automatic expansion of the active route's group, and `localStorage` persistence (`super_admin_nav_expanded`).
2. **Whole-Sidebar Collapse Toggle (`«` / `»`)**:
   - Added a desktop collapse/expand button in the workspace topbar (`super_admin_sidebar_collapsed`) for full-width table views.
3. **Genuine `?tab=` Deep-Linking**:
   - Wired TanStack Router `validateSearch` on `/orders`, `/catalog`, `/customers`, `/discounts`, and `/settings`, passing `key={tab}` + `initialTab={tab}` cleanly into the existing router-agnostic page components (zero page rewrites needed!).
   - Dynamic topbar breadcrumb displays exact parent + child labels (e.g. `Orders / RMA & Cancels`, `Configuration / Shipping`).
4. **Hairline Tree Styling (`apps/admin-spa/src/styles/app.css`)**:
   - Added rotating inline SVG chevron, subtle vertical hairline guide rail on child lists, and crisp active states.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `SUPER_PG_PORT=5438 npm run test:pg-live`: `10/10` passing.
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke`: `PASS`.
- Live Chromium QA (`1280x800`):
  - Verified `Catalog` & `Orders` default expanded (`aria-expanded="true"`), `Customers`/`Discounts`/`Operations`/`Configuration` default collapsed (`aria-expanded="false"`).
  - Verified `?tab=` deep-links: `Orders -> RMA & Cancels` (`/orders?tab=rma`, breadcrumb `Orders / RMA & Cancels`, `RMA & Cancel Queue (0)` active) and `Configuration -> Shipping` (`/settings?tab=shipping`, breadcrumb `Configuration / Shipping`, `Shipping (1)` active).
  - Verified parent accordion toggle (`Catalog` collapse -> expand) and whole-sidebar toggle (`«` hide -> `»` restore).
  - Zero console/page errors and zero HTTP 4xx/5xx responses across all 24 captured requests.
