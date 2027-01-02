# Super Ecommerce `v0.7.0` — Admin Studio UI Upgrade

## Overview

`v0.7.0` upgrades the React 19 + TanStack Admin Studio (`apps/admin-spa`) with missing engagement/operations consoles, reusable feedback and confirmation components, a `Cmd+K` command palette, a responsive mobile navigation drawer, and zero-dependency SVG revenue charts.

## What's Changed

1. **New Growth & Engagement Route (`/admin-spa/growth`)**:
   - Added [GrowthEngagementPage.tsx](./apps/admin-spa/src/routes/GrowthEngagementPage.tsx) with clean tabbed navigation across:
     - **Reviews Moderation**: status filter, verified buyer indicator, publish/reject actions with confirmation dialog.
     - **VIP Loyalty & Points**: member tier/balance overview and manual points adjustment form.
     - **Wishlist Insights**: top saved products aggregated by channel.
   - Added 3 read RPCs in `apps/api/src/index.ts` and `apps/api/src/production-access.ts` (`reviews.listAll`, `loyalty.listAccounts`, `wishlist.getTopProducts`) protected by `cockpit:read`.

2. **Global UX Infrastructure (`apps/admin-spa/src/components/`)**:
   - Added `ToastProvider` / `useToast` non-blocking notification stack (`Toast.tsx`).
   - Added `ConfirmDialog` reusable modal for destructive actions (`ConfirmDialog.tsx`) and wired it into `OrdersOmsPage` (reject RMA request, cancel order) and `GrowthEngagementPage` (reject review).
   - Added `CommandPalette` (`Cmd+K` / `Ctrl+K`) jumping across all 13 Admin Studio routes (`CommandPalette.tsx`).
   - Added responsive mobile top bar + slide-over navigation drawer (`< 920px`) with backdrop dismiss.

3. **Overview Revenue Visualization (`apps/admin-spa/src/routes/OverviewPage.tsx`)**:
   - Added a zero-dependency inline SVG bar chart showing top SKU gross revenue proportionally with zero-float `BigInt` math and adaptive light/dark colors.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`178/178`, including SSR rendering of `GrowthEngagementPage`).
- Live Chromium QA against `super-postgres`: verified `/admin-spa/`, `/admin-spa/growth` (all 3 tabs), `Cmd+K` Command Palette, Overview SVG chart, and mobile drawer (`375px`).
