# Super Ecommerce `v0.6.1` — Live Browser QA Fixes

## Overview

`v0.6.1` resolves 6 real bugs uncovered during hands-on Chromium + PostgreSQL end-to-end verification of `v0.6.0`.

## What's Fixed

1. **Admin SPA Blank Landing Pane (`apps/api/src/production-access.ts`, `apps/admin-spa/src/main.tsx`, `apps/admin-spa/src/router.tsx`)**:
   - Redirected `GET /admin-spa` and post-login redirects to `/admin-spa/` (with trailing slash) and normalized bare `/admin-spa` in `main.tsx`.
   - Switched `OverviewPage` from `React.lazy` to eager import (keeping the other 11 subroutes code-split) and added `defaultNotFoundComponent` fallback so `/admin-spa/` renders the full dashboard immediately on first load.
2. **Storefront Hybrid Search Returning 0 Results (`apps/api/src/index.ts`)**:
   - Updated `catalog.hybridSearch` to query live PostgreSQL `catalog_channel_projections` via `HybridCatalogSearchEngine` when the channel has persisted rows (verified `"kronos"` ranks all 4 Kronos products at the top).
3. **Cart Drawer / Quote / Order Detail Subtotal `$0.00` (`apps/storefront/src/production-storefront.ts`)**:
   - Added BigInt-exact `resolveSubtotalMinor` and `resolveDiscountMinor` helpers aligned with `CartCalculationResult` (`totalNetAmount - shippingNetAmount` and summed line/order/shipping discounts).
4. **Admin Login Styling & Default Channel (`apps/api/src/production-access.ts`, `packages/core/src/catalog-taxonomy-i18n.ts`)**:
   - Styled `/api/admin/login` with a clean centered card layout (`style-src 'unsafe-inline'` in CSP).
   - Preferred `us-retail` as the fallback default channel in `resolveSiteContext` when no `?channel=` or matching host is provided.
5. **Product Card Internal Metadata Overflow (`apps/storefront/src/production-storefront.ts`)**:
   - Filtered internal attributes (`saleor_variant_id`, `saleor_product_id`, `source_container`, etc.) and capped displayed chip values (`+N`).
6. **`env-doctor` PostgreSQL Variable Name (`apps/api/src/env-doctor.ts`)**:
   - Corrected remediation text from `SUPER_PG_DATABASE` to `SUPER_PG_DB`.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`178/178`).
- Live Chromium QA (`http://127.0.0.1:4108` against `super-postgres`): verified 6/6 fixes passing with `0` console errors and `0` HTTP `>= 400` responses.
