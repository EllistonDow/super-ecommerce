# Release Notes — v0.18.0

## Summary
- **Customer Invoices & Credit Notes in `/account`** (`apps/storefront/src/pages/multi-route-pages.ts`, `apps/storefront/src/i18n/messages.ts`): Added a self-service **Invoices & Credit Notes** card backed by `POST /rpc/invoices.listMine` (strict server-side `customerId` scoping) and ownership-verified `GET /api/customer/invoices/:invoiceId/print`. Printable A4 HTML invoices are fetched with the `Authorization: Bearer` header and rendered in a new tab via `Blob` URL (never exposing session tokens in query parameters). Added i18n labels for `en-US`, `zh-CN`, `de-DE`, and `ja-JP`.
- **Admin Studio Sidebar Active-State Fix** (`apps/admin-spa/src/router.tsx`): Added `activeOptions={{ exact: true, includeSearch: true }}` and `activeProps={{}}` on accordion child `<Link>` items so TanStack Router no longer overrides `aria-current="page"` on parent base paths (e.g., `Orders` no longer stays highlighted alongside `Invoices` when viewing `/orders?tab=invoices`).
- **Carts & Payments Saleor List Card Polish** (`apps/admin-spa/src/routes/CartsPaymentsPage.tsx`): Wrapped Persistent Multi-Channel Carts and Stripe PaymentIntents inside a unified `.list-card` with a shared live search toolbar and counts badge.
- **Storefront `Max Price` Label Alignment Fix** (`apps/storefront/src/production-storefront.ts`): Fixed literal JSX `className="field-label"` to HTML `class="field-label"` on the search filter bar.

## Verification
- Automated unit, SSR, Rust workspace, and Vite SPA build checks (`npm run build:spa`, `npm test`).
- Live PostgreSQL integration suite (`SUPER_PG_PORT=5438 npm run test:pg-live`).
- End-to-end smoke check (`npm run test:smoke`) and live Chromium verification against `prod-server.ts` (`v0.18.0`).
