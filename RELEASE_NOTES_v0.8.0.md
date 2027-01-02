# Super Ecommerce `v0.8.0` — GDPR Compliance UI, Tabbed Admin, Smoke E2E & Ops Alignment

## Overview

`v0.8.0` advances Admin Studio usability (tabbed Customers/Subscriptions/RBAC + GDPR export/anonymization workflows), aligns `.env.example` with `env-doctor`, adds a zero-dependency regression smoke script wired into CI, and extends `pg-live` fixture cleanup.

## What's Changed

1. **Customers, Subscriptions & RBAC Tabbed UI + GDPR Controls (`apps/admin-spa/src/routes/CustomersRbacPage.tsx`)**:
   - Split the dense single-scroll page into 3 clean tabs: **Customers & GDPR**, **Subscriptions**, and **RBAC & Audit Logs**.
   - Added admin-scoped **Export GDPR** (JSON viewer modal + one-click file download) and **Anonymize** (destructive `ConfirmDialog` with toast feedback) backed by new admin RPCs `customers.adminExportGdpr` (`finance:audit_webhooks`) and `customers.adminAnonymizeGdpr` (`configurator:deploy_dag`).
2. **Environment Template Alignment (`.env.example`)**:
   - Documented `CARRIER_WEBHOOK_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`, `SMTP_*`, and `S3_*` to match `npm run doctor` warnings 1:1.
3. **Zero-Dependency E2E Smoke Script & CI Integration (`scripts/smoke-e2e.mjs`, `package.json`, `.github/workflows/ci.yml`)**:
   - Added `npm run test:smoke` verifying `/healthz`, `/robots.txt`, `/sitemap.xml`, malformed slug `400`, `/admin-spa` `303` + styled login card, GraphQL mutation `400`, storefront sort selector, live `hybridSearch`, and standalone PDP JSON-LD + CSS rules.
   - Reused `scripts/smoke-e2e.mjs` directly inside the GitHub Actions Docker smoke job.
4. **Extended `pg-live` Cleanup & Real PG GDPR Export Bugfix (`packages/core/src/b2c-growth-compliance.ts`, `packages/core/src/pg-live.integration.test.ts`)**:
   - Fixed a real PostgreSQL `42703` defect caught during live Chromium QA: `exportCustomerData()` previously selected a non-existent `customers.store_credit_balance` column; it now reads the latest `balance_after` from the append-only `store_credit_ledger` table.
   - Added real PostgreSQL assertions for `growth.exportCustomerData()` in `pg-live.integration.test.ts` (verifying `storeCreditBalance === 1000n`, 2 orders, 1 review).
   - Removed ephemeral `live-cjk-kb-*` projections/products, `SKU-LIVE-CJK-*` stock slots, and test gift cards at the end of the Global Multi-Site B2C live suite.

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing (including real PG `exportCustomerData()` and `0` leftover `pg17-ch-%` / `SKU-LIVE-CJK-%` fixtures).
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke` against live `prod-server.ts` + `super-postgres`: `PASS`.
- Live Chromium QA: verified `/admin-spa/customers` 3-tab layout (`Customers & GDPR (1)`, `Subscriptions (1)`, `RBAC & Audit Logs (1)`), GDPR export RPC (`HTTP 200`, JSON dialog with `storeCreditBalance: "1000"`, `Download JSON`), and anonymize confirmation modal (`Cancel` verified without mutating data), with zero console/page errors and zero HTTP 4xx/5xx responses after the SQL fix.
