# Super Ecommerce `v0.7.2` — Engineering Hygiene, Test Cleanup & CI Smoke Hardening

## Overview

`v0.7.2` hardens CI smoke checks, eliminates ephemeral test-channel/voucher/admin leaks in `test:pg-live`, and documents the maintenance-freeze status of legacy SSR `apps/admin`.

## What's Changed

1. **`pg-live` Ephemeral Fixture Cleanup (`apps/api/src/pg-live-http.integration.test.ts`)**:
   - Wrapped channel/voucher assertions in `try ... finally` to delete ephemeral `pg17-ch-*` channels, `PG17_*` vouchers, and test admin accounts so repeated live PostgreSQL runs no longer clutter the storefront channel switcher.
2. **CI Workflow Hardening (`.github/workflows/ci.yml`)**:
   - Added `npm run doctor` pre-flight validation smoke step under valid production env variables.
   - Expanded Docker container smoke checks to verify `/robots.txt`, `/sitemap.xml`, malformed slug `400`, `/admin-spa` `303` redirect, and GraphQL `mutation` `400` rejection alongside `/healthz`.
3. **Legacy SSR Admin Documentation (`README.md`, `ARCHITECTURE.md`)**:
   - Explicitly marked `apps/admin` as deprecated / frozen, directing all active merchant operations to `apps/admin-spa` (`/admin-spa/`).

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`179/179`).
- `npm run test:pg-live` (Apple Container `super-postgres`): `10/10` passing with `0` leftover `pg17-ch-%` rows verified afterward.
- `npm run doctor` (valid production env smoke): exited `0`.
