# Super Ecommerce `v0.17.0` — Core Invoices, Credit Notes & Printable A4 Documents

## Overview

`v0.17.0` introduces Saleor-inspired **Core Invoices & Credit Notes** with gap-free sequential per-channel numbering, immutable `BigInt` frozen snapshots, transactional outbox extension events (for external ERP/e-invoicing apps), zero-dependency printable A4 HTML documents, and full Admin Studio UI integration.

## What's Changed

1. **PostgreSQL Migration (`packages/db/migrations/0021_invoices_and_credit_notes.sql`)**:
   - Added `invoice_sequences` (atomic sequential counter per `(channel_slug, doc_type, fiscal_year)`).
   - Added immutable `order_invoices` table (`INVOICE` / `CREDIT_NOTE`, `ISSUED` / `SENT` / `VOIDED`, `parent_invoice_id`, `snapshot_json`, `ON DELETE RESTRICT` FK to `orders`).
2. **Core Service & Printable A4 Renderer (`packages/core/src/invoices.ts`)**:
   - Implemented `PgInvoicesService`:
     - `issueInvoice()` (`INV-<CHANNEL>-<YEAR>-000001`), freezing lines, addresses, tax, discount, shipping, and `BigInt` totals.
     - `issueCreditNote()` (`CN-<CHANNEL>-<YEAR>-000001`), enforcing non-voided parent and `amount <= parent total`.
     - `voidInvoice()` (preserves sequence and audit trail).
     - Transactional outbox events: `invoice.issued`, `credit_note.issued`, `invoice.voided`.
   - Added zero-dependency `renderInvoicePrintHtml()` with `@media print` A4 styling (`Print / Save as PDF`, strict HTML escaping, zero em/en-dashes).
3. **API RPCs, Print Routes & RBAC (`apps/api/src/index.ts`, `apps/api/src/production-access.ts`)**:
   - Admin RPCs: `invoices.list` (`cockpit:read`), `invoices.get` (`cockpit:read`), `invoices.issue` (`finance:audit_webhooks`), `invoices.issueCreditNote` (`finance:audit_webhooks`), `invoices.void` (`configurator:deploy_dag`), with server-enforced `issuedBy` / `voidedBy`.
   - Customer RPC: `invoices.listMine` (strictly scoped to verified `customerId`).
   - Print endpoints: `GET /api/admin/invoices/:invoiceId/print` (admin session protected) and `GET /api/customer/invoices/:invoiceId/print` (Bearer session + ownership protected).
4. **Saleor Admin Studio UI (`OrdersOmsPage.tsx`, `router.tsx`, `rpc-client.ts`)**:
   - Added **Invoices** child link under collapsible **Orders** (`/orders?tab=invoices`) and 4th **Invoices** tab inside the unified `.list-card` with live search, `Print / PDF`, `Credit Note`, and `Void` confirmation dialog.
   - Added Saleor-style **Invoices** card inside the 2-column **OMS Order Detail** modal right rail (`Generate Invoice`, `Print / PDF`, `Credit Note`).

## Verification

- `npm test`: `build:spa` (`tsc --noEmit && vite build`, `195 modules`), `cargo test --workspace` (`17/17`), and `npm run test:ts` (`db.test.ts` `11/11` after adding migration `0021`, `admin-spa.test.ts` `3/3`).
- `SUPER_PG_PORT=5438 npm run test:pg-live`: `10/10` passing (including real PostgreSQL sequential invoice numbering, credit note over-credit guard, voiding, and A4 print HTML check).
- `BASE_URL=http://127.0.0.1:4108 npm run test:smoke`: `PASS`; unauthenticated `/api/admin/invoices/:id/print` and `/api/customer/invoices/:id/print` both returned `401`.
- Live Chromium QA (`1280x800`):
  - `/admin-spa/orders?tab=invoices`: verified `v0.17.0 Studio`, `Orders / Invoices` breadcrumb, and unified `.list-card` (`984px / 986px`, zero clipping).
  - Opened `Inspect / Edit OMS` on `ord_chk_pg_live_split_1` -> clicked `Generate Invoice` -> issued sequential `INV-US-RETAIL-2027-000002` (`ISSUED`, `USD 600.00`).
  - Opened `/api/admin/invoices/inv_c43b2541986e0f28/print`: `HTTP 200` crisp A4 `Tax Invoice` sheet with `Print / Save as PDF`, line items (`SKU-LIVE-CJK-...`, Qty `3`, `USD 600.00`), and exact totals.
  - Zero console/page errors and zero HTTP 4xx/5xx responses across the entire flow.
