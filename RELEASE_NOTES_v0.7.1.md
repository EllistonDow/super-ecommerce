# Super Ecommerce `v0.7.1` — Standalone SEO PDP & Storefront Sort

## Overview

`v0.7.1` upgrades `/products/:slug` from a modal auto-open over the catalog grid into a dedicated, lightweight SEO Product Detail Page backed by live `media_assets` and `product_reviews`.

## What's Changed

1. **Lightweight Standalone SEO PDP (`apps/storefront/src/standalone-pdp.ts`, `apps/api/src/index.ts`)**:
   - Full `<title>`, `<meta name="description">`, canonical link, OpenGraph tags, and escaped Schema.org JSON-LD `Product` (`offers` + `aggregateRating`).
   - Breadcrumbs (`Home / Channel / Product`), media gallery from `media_assets`, filtered attribute chips, variant selector & availability table, shared cart add (`super_prod_cart:<channel>`), wishlist save (`POST /rpc/wishlist.add`), and verified customer reviews with submission form (`POST /rpc/reviews.submit`).
   - Zero em-dashes/en-dashes and zero demo endpoints.
2. **Storefront Catalog Enhancements (`apps/storefront/src/production-storefront.ts`)**:
   - Linked product card titles directly to `/products/:slug?channel=...` for crawlable internal SEO links (preserving Quick View `Details` modal).
   - Added BigInt-exact `Sort` selector (`Relevance`, `Price: Low to High`, `Price: High to Low`).

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`, including standalone PDP JSON-LD/gallery/reviews/JS syntax test).
- Live Chromium QA against `super-postgres`: verified `/products/kronos-field-75` standalone SEO PDP, catalog sort selector, and internal product links with zero console or HTTP 4xx/5xx errors.
