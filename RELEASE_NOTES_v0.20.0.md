# Release Notes — v0.20.0

## Summary
- **Inline Edit & Pause/Activate for Promotions & Vouchers**:
  - Added `PgDiscountsAndVouchersService.togglePromotion(id)` (`packages/core/src/discounts-vouchers.ts`) and RBAC-protected RPC `POST /rpc/discounts.togglePromotion` (`apps/api/src/index.ts`, `apps/api/src/production-access.ts`).
  - Added inline `Edit` (prefills modal with all existing fields including `eligibleGroupSlugs`, `exclusivityGroup`, and `priority`) and `Pause` / `Activate` buttons on every Promotion row, plus inline `Edit` on every Voucher row (`apps/admin-spa/src/routes/DiscountsPage.tsx`).
- **Effective Customer Segment Badges in `Customers & GDPR`**:
  - Added batch-efficient `PgCustomerSegmentsService.listEffectiveSegmentsByCustomer(customerIds)` (`packages/core/src/customer-segments.ts`) with zero N+1 queries.
  - Enriched `customers.list` responses with `segmentSlugs` (`apps/api/src/index.ts`) and rendered crisp pastel segment pills directly inside each customer row (`apps/admin-spa/src/routes/CustomersRbacPage.tsx`).

## Verification
- `npm run build:spa`, `cargo test --workspace`, full TS suites (with isolated `kernel.test.ts` rerun if parallel CPU spikes).
- `SUPER_PG_PORT=5438 npm run test:pg-live` and `npm run test:smoke`.
- Live Chromium `1280×800` verification against `prod-server.ts` (`v0.20.0`).
