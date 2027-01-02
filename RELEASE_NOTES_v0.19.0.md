# Release Notes — v0.19.0

## Summary
- **Unified Customer Segments (Decoupled Identity × Rule Engine)**:
  - Added migration `0022_customer_segments_and_promo_targeting.sql` (`customer_groups`, `customer_group_members`, plus `eligible_group_slugs`, `exclusivity_group`, and `priority` on `promotions` / `eligible_group_slugs` on `vouchers`).
  - Pre-seeded built-in `DYNAMIC` cohorts: `loyalty-silver`, `loyalty-gold`, `loyalty-platinum`, and `b2b-member`.
  - Added `PgCustomerSegmentsService` (`packages/core/src/customer-segments.ts`) supporting curated `MANUAL` groups, live rule-based `DYNAMIC` segments (`loyaltyTierIn`, `minLifetimePoints`, `isB2bMember`), and `resolveEffectiveSegmentSlugs(customerId)` as the single source of truth.
- **Non-Stacking Exclusivity Groups & Segment-Targeted Promotions/Vouchers**:
  - Updated `PgDiscountsAndVouchersService` (`packages/core/src/discounts-vouchers.ts`) to filter promotions & vouchers by `eligibleGroupSlugs` (returning `CUSTOMER_GROUP_NOT_ELIGIBLE` when a voucher is restricted) and deterministically pick a single winner per `exclusivityGroup` (highest `priority`, then highest `discountValue`, then `id`) so `Gold 10%` and `Diamond 30%` never erroneously stack to `40%`.
  - Wired `resolveEffectiveSegmentSlugs()` into both `PgCustomerAuthAndCartService` (`packages/core/src/customer-carts.ts`) and `ProductionCheckoutService` (`apps/api/src/production-checkout.ts`).
- **API & RBAC**:
  - Exposed `segments.list`, `segments.upsert`, `segments.delete`, `segments.getMembers`, `segments.addMembers`, `segments.removeMember`, `customers.getSegments`, and customer-facing `customers.listMySegments` (`apps/api/src/index.ts`, `apps/api/src/production-access.ts`).
- **Admin Studio UI**:
  - Added `Customers → Groups & Segments` tab (`/customers?tab=segments`) in `CustomersRbacPage.tsx` and `router.tsx` with Create/Edit Segment (`MANUAL` / `DYNAMIC` rule builder), Manage/Preview Members modal, and Delete confirmation.
  - Updated `DiscountsPage.tsx` Promotions table and Create/Edit Promotion & Voucher modals with `Eligible Segment Slugs`, `Exclusivity Group`, and `Priority`.
  - Shortened the `Carts & Payments` search input placeholder to prevent truncation at `300px`.

## Verification
- `npm test` (`build:spa` + `cargo test --workspace` + full TS suites including `0001..0022` migration check and `CustomersRbacPage` `segments` SSR test).
- `SUPER_PG_PORT=5438 npm run test:pg-live` (real PostgreSQL verification of manual `vip-diamond`/`vip-gold`, automatic `loyalty-silver`, exclusivity winner `Diamond 30%` beating `Gold 10%`, and voucher `CUSTOMER_GROUP_NOT_ELIGIBLE`).
- `npm run test:smoke` and live Chromium `1280×800` verification against `prod-server.ts` (`v0.19.0`).
