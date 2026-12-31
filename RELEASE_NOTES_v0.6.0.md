# Super Ecommerce `v0.6.0` — Sprint 0–8 Commercial B2C Rollup

## Overview

`v0.6.0` rolls up **Sprint 0 through Sprint 8** (`9a16349..f734f12`) on top of `v0.5.0`. Because this window introduces major backward-compatible commercial capabilities (multi-currency FX, Gift Cards, VIP loyalty, recurring subscriptions, multi-site i18n/CJK search, guest checkout, and expanded Admin SPA modules), the version bumps to **`0.6.0`** rather than `0.5.1`.

## Highlights (`v0.5.0` → `v0.6.0`)

- **Sprint 0 (`9a16349`)**: Fulfilled RMA restock, RMA saga wiring, Stripe webhook ledger sync, and customer token version revocation.
- **Sprint 1 (`da804f5`)**: Server-authoritative cart pricing, full B2C checkout closure, and unified MSI inventory sync.
- **Sprint 2 (`04ab642`)**: Global multi-site i18n, taxonomy/collections, PostgreSQL multilingual CJK search, and `hreflang` SEO.
- **Sprint 3 (`47a4f4d`)**: Guest checkout, table-driven shipping/tax adapters, and multi-parcel partial fulfillment.
- **Sprint 4 (`5724824`)**: Voucher risk controls, zero-dependency email/SigV4 storage adapters, and Admin SPA catalog/taxonomy/settings pages.
- **Sprint 5 (`39d716b`)**: Modular multi-route SSR storefront, verified reviews, wishlists, GDPR compliance, abandoned cart recall, and B2C BI metrics.
- **Sprint 6 (`f143613`)**: Multi-currency `BigInt` FX engine, signed carrier tracking webhooks, VIP loyalty program, and real PostgreSQL B2C E2E suite.
- **Sprint 7 (`0a20f24`)**: Zero-float Gift Cards engine, checkout loyalty auto-earn & RMA clawback, Storefront FX switcher / VIP hub / parcel timeline, and Admin SPA registry.
- **Sprint 8 (`f734f12`)**: B2C recurring subscriptions & dunning engine, Admin SPA route code-splitting, production `env-doctor` CLI, and HTTP `413` TCP drain fix.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`, route code-split across 19 chunks), `cargo test --workspace` (`17/17` Rust tests), and `npm run test:ts` (`178/178` TypeScript tests across 18 suites; `kernel.test.ts` p99 benchmark verified isolated after parallel CPU contention).
