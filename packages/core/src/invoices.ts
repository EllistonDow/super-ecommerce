/**
 * Core Invoices & Credit Notes Service (`@super-ecommerce/core`):
 *
 * - Immutable PostgreSQL `order_invoices` table with atomic per-channel sequential numbering
 *   (`INV-US-RETAIL-2027-000001` / `CN-US-RETAIL-2027-000001`).
 * - Frozen BigInt line/tax/total snapshots so future catalog price changes never mutate
 *   historical invoices.
 * - Transactional outbox events (`invoice.issued`, `credit_note.issued`, `invoice.voided`)
 *   so external ERP / e-invoicing plugins (Xero, QuickBooks, Stripe Invoicing, Factur-X)
 *   can subscribe cleanly without bloating the commerce core.
 * - Zero-dependency A4 print-ready HTML renderer (`renderInvoicePrintHtml`).
 */

import { randomBytes } from "node:crypto";
import { type PgPoolLike, type PgTxClient } from "@super-ecommerce/db";
import type { PgTransactionalOutboxService } from "./outbox-service.ts";

export type InvoiceDocType = "INVOICE" | "CREDIT_NOTE";
export type InvoiceStatus = "ISSUED" | "SENT" | "VOIDED";

export interface InvoiceLineSnapshot {
  readonly lineId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly effectiveUnitPrice: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

export interface InvoiceSnapshotPayload {
  readonly orderNumber: string | null;
  readonly paymentStatus: string;
  readonly sellerName: string;
  readonly sellerTaxId: string | null;
  readonly buyerEmail: string | null;
  readonly buyerTaxId: string | null;
  readonly billingAddress: Record<string, unknown> | null;
  readonly shippingAddress: Record<string, unknown> | null;
  readonly lines: readonly InvoiceLineSnapshot[];
  readonly reason: string | null;
}

export interface InvoiceRecord {
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly docType: InvoiceDocType;
  readonly status: InvoiceStatus;
  readonly orderId: string;
  readonly parentInvoiceId: string | null;
  readonly channelSlug: string;
  readonly customerId: string | null;
  readonly recipientEmail: string | null;
  readonly currencyCode: string;
  readonly subtotalNetAmount: bigint;
  readonly discountTotalAmount: bigint;
  readonly taxTotalAmount: bigint;
  readonly shippingGrossAmount: bigint;
  readonly totalGrossAmount: bigint;
  readonly snapshot: InvoiceSnapshotPayload;
  readonly note: string | null;
  readonly issuedBy: string;
  readonly issuedAt: string;
  readonly dueAt: string | null;
  readonly voidedAt: string | null;
  readonly voidReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class InvoiceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "InvoiceError";
    this.status = status;
  }
}

function currencyExponent(code: string): number {
  const c = code.trim().toUpperCase();
  if (c === "JPY" || c === "KRW" || c === "VND") return 0;
  if (c === "KWD" || c === "BHD" || c === "OMR") return 3;
  if (c === "CLF") return 4;
  return 2;
}

function formatMinorExact(minor: bigint | string, currencyCode: string): string {
  const val = typeof minor === "bigint" ? minor : BigInt(minor || "0");
  const code = currencyCode.trim().toUpperCase() || "USD";
  const exp = currencyExponent(code);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  if (exp === 0) return `${neg ? "-" : ""}${code} ${abs.toString()}`;
  const digits = abs.toString().padStart(exp + 1, "0");
  const whole = digits.slice(0, -exp);
  const frac = digits.slice(-exp);
  return `${neg ? "-" : ""}${code} ${whole}.${frac}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function mapInvoiceRow(row: Record<string, unknown>): InvoiceRecord {
  const snapRaw = parseJsonObject(row["snapshot_json"]) ?? {};
  const linesRaw = Array.isArray(snapRaw["lines"]) ? snapRaw["lines"] : [];
  const lines: InvoiceLineSnapshot[] = linesRaw.map((item) => {
    const rec = (item ?? {}) as Record<string, unknown>;
    return {
      lineId: String(rec["lineId"] ?? ""),
      variantId: String(rec["variantId"] ?? ""),
      quantity: Number(rec["quantity"] ?? 0),
      effectiveUnitPrice: String(rec["effectiveUnitPrice"] ?? "0"),
      netAmount: String(rec["netAmount"] ?? "0"),
      taxAmount: String(rec["taxAmount"] ?? "0"),
      grossAmount: String(rec["grossAmount"] ?? "0"),
    };
  });
  return {
    invoiceId: String(row["invoice_id"]),
    invoiceNumber: String(row["invoice_number"]),
    docType: (String(row["doc_type"]) === "CREDIT_NOTE" ? "CREDIT_NOTE" : "INVOICE") as InvoiceDocType,
    status: String(row["status"]) as InvoiceStatus,
    orderId: String(row["order_id"]),
    parentInvoiceId: row["parent_invoice_id"] ? String(row["parent_invoice_id"]) : null,
    channelSlug: String(row["channel_slug"]),
    customerId: row["customer_id"] ? String(row["customer_id"]) : null,
    recipientEmail: row["recipient_email"] ? String(row["recipient_email"]) : null,
    currencyCode: String(row["currency_code"]).trim(),
    subtotalNetAmount: BigInt(String(row["subtotal_net_amount"] ?? "0")),
    discountTotalAmount: BigInt(String(row["discount_total_amount"] ?? "0")),
    taxTotalAmount: BigInt(String(row["tax_total_amount"] ?? "0")),
    shippingGrossAmount: BigInt(String(row["shipping_gross_amount"] ?? "0")),
    totalGrossAmount: BigInt(String(row["total_gross_amount"] ?? "0")),
    snapshot: {
      orderNumber: snapRaw["orderNumber"] ? String(snapRaw["orderNumber"]) : null,
      paymentStatus: String(snapRaw["paymentStatus"] ?? "UNKNOWN"),
      sellerName: String(snapRaw["sellerName"] ?? "Super Ecommerce"),
      sellerTaxId: snapRaw["sellerTaxId"] ? String(snapRaw["sellerTaxId"]) : null,
      buyerEmail: snapRaw["buyerEmail"] ? String(snapRaw["buyerEmail"]) : null,
      buyerTaxId: snapRaw["buyerTaxId"] ? String(snapRaw["buyerTaxId"]) : null,
      billingAddress: parseJsonObject(snapRaw["billingAddress"]),
      shippingAddress: parseJsonObject(snapRaw["shippingAddress"]),
      lines,
      reason: snapRaw["reason"] ? String(snapRaw["reason"]) : null,
    },
    note: row["note"] ? String(row["note"]) : null,
    issuedBy: String(row["issued_by"]),
    issuedAt: String(row["issued_at"]),
    dueAt: row["due_at"] ? String(row["due_at"]) : null,
    voidedAt: row["voided_at"] ? String(row["voided_at"]) : null,
    voidReason: row["void_reason"] ? String(row["void_reason"]) : null,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export class PgInvoicesService {
  private readonly pool: PgPoolLike;
  private readonly outbox?: PgTransactionalOutboxService;
  private readonly defaultSellerName: string;
  private readonly defaultSellerTaxId: string | null;

  constructor(options: {
    readonly pool: PgPoolLike;
    readonly outbox?: PgTransactionalOutboxService;
    readonly defaultSellerName?: string;
    readonly defaultSellerTaxId?: string | null;
  }) {
    this.pool = options.pool;
    this.outbox = options.outbox;
    this.defaultSellerName = options.defaultSellerName?.trim() || "Super Ecommerce";
    this.defaultSellerTaxId = options.defaultSellerTaxId?.trim() || null;
  }

  private async allocateInvoiceNumber(
    tx: PgTxClient,
    channelSlug: string,
    docType: InvoiceDocType,
    year: number
  ): Promise<string> {
    const res = await tx.query<{ last_seq: number | string }>(
      `INSERT INTO invoice_sequences (channel_slug, doc_type, fiscal_year, last_seq)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (channel_slug, doc_type, fiscal_year)
       DO UPDATE SET last_seq = invoice_sequences.last_seq + 1, updated_at = now()
       RETURNING last_seq`,
      [channelSlug, docType, year]
    );
    const seq = Number(res.rows[0]?.last_seq ?? 1);
    const prefix = docType === "CREDIT_NOTE" ? "CN" : "INV";
    const chToken = channelSlug.toUpperCase().replace(/[^A-Z0-9]+/g, "-").slice(0, 14) || "STORE";
    return `${prefix}-${chToken}-${year}-${String(seq).padStart(6, "0")}`;
  }

  async issueInvoice(input: {
    readonly orderId: string;
    readonly issuedBy: string;
    readonly recipientEmail?: string;
    readonly dueAtIso?: string;
    readonly note?: string;
    readonly buyerTaxId?: string;
    readonly sellerName?: string;
    readonly sellerTaxId?: string;
  }): Promise<InvoiceRecord> {
    const orderId = input.orderId.trim();
    if (!orderId) throw new InvoiceError(400, "orderId is required");

    return this.pool.withTransaction(async (tx) => {
      const ordRes = await tx.query<Record<string, unknown>>(
        `SELECT id, order_number, channel_slug, currency_code, customer_id, guest_email,
                payment_status, subtotal_net_amount, discount_total_amount, tax_total_amount,
                shipping_gross_amount, total_gross_amount, shipping_address_json, billing_address_json
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId]
      );
      const ord = ordRes.rows[0];
      if (!ord) throw new InvoiceError(404, `Order "${orderId}" not found`);

      const lineRes = await tx.query<Record<string, unknown>>(
        `SELECT line_id, variant_id, quantity, effective_unit_price, net_amount, tax_amount, gross_amount
         FROM order_lines
         WHERE order_id = $1
         ORDER BY line_id ASC`,
        [orderId]
      );
      const lines: InvoiceLineSnapshot[] = lineRes.rows.map((ln) => ({
        lineId: String(ln["line_id"]),
        variantId: String(ln["variant_id"]),
        quantity: Number(ln["quantity"] ?? 0),
        effectiveUnitPrice: String(ln["effective_unit_price"] ?? "0"),
        netAmount: String(ln["net_amount"] ?? "0"),
        taxAmount: String(ln["tax_amount"] ?? "0"),
        grossAmount: String(ln["gross_amount"] ?? "0"),
      }));

      const totalGross = BigInt(String(ord["total_gross_amount"] ?? "0"));
      const rawSubtotal = BigInt(String(ord["subtotal_net_amount"] ?? "0"));
      const rawTax = BigInt(String(ord["tax_total_amount"] ?? "0"));
      const rawDiscount = BigInt(String(ord["discount_total_amount"] ?? "0"));
      const rawShipping = BigInt(String(ord["shipping_gross_amount"] ?? "0"));

      const linesNet = lines.reduce((sum, l) => sum + BigInt(l.netAmount), 0n);
      const linesTax = lines.reduce((sum, l) => sum + BigInt(l.taxAmount), 0n);

      const subtotalNet = rawSubtotal > 0n ? rawSubtotal : linesNet > 0n ? linesNet : totalGross;
      const taxTotal = rawTax > 0n ? rawTax : linesTax;
      const channelSlug = String(ord["channel_slug"]);
      const currencyCode = String(ord["currency_code"]).trim();
      const now = new Date();
      const nowIso = now.toISOString();
      const invoiceNumber = await this.allocateInvoiceNumber(tx, channelSlug, "INVOICE", now.getUTCFullYear());
      const invoiceId = `inv_${randomBytes(8).toString("hex")}`;

      let recipientEmail = input.recipientEmail?.trim() || (ord["guest_email"] ? String(ord["guest_email"]) : null);
      const customerId = ord["customer_id"] ? String(ord["customer_id"]) : null;
      if (!recipientEmail && customerId) {
        const custRes = await tx.query<{ email: string }>(
          `SELECT email FROM customers WHERE customer_id = $1`,
          [customerId]
        );
        recipientEmail = custRes.rows[0]?.email ?? null;
      }

      const snapshot: InvoiceSnapshotPayload = {
        orderNumber: ord["order_number"] ? String(ord["order_number"]) : null,
        paymentStatus: String(ord["payment_status"] ?? "UNKNOWN"),
        sellerName: input.sellerName?.trim() || this.defaultSellerName,
        sellerTaxId: input.sellerTaxId?.trim() || this.defaultSellerTaxId,
        buyerEmail: recipientEmail,
        buyerTaxId: input.buyerTaxId?.trim() || null,
        billingAddress: parseJsonObject(ord["billing_address_json"]),
        shippingAddress: parseJsonObject(ord["shipping_address_json"]),
        lines,
        reason: null,
      };

      const insertRes = await tx.query<Record<string, unknown>>(
        `INSERT INTO order_invoices (
           invoice_id, invoice_number, doc_type, status, order_id, parent_invoice_id,
           channel_slug, customer_id, recipient_email, currency_code,
           subtotal_net_amount, discount_total_amount, tax_total_amount, shipping_gross_amount, total_gross_amount,
           snapshot_json, note, issued_by, issued_at, due_at, created_at, updated_at
         ) VALUES (
           $1, $2, 'INVOICE', 'ISSUED', $3, NULL,
           $4, $5, $6, $7,
           $8, $9, $10, $11, $12,
           $13::jsonb, $14, $15, $16::timestamptz, $17::timestamptz, $16::timestamptz, $16::timestamptz
         ) RETURNING *`,
        [
          invoiceId,
          invoiceNumber,
          orderId,
          channelSlug,
          customerId,
          recipientEmail,
          currencyCode,
          subtotalNet,
          rawDiscount,
          taxTotal,
          rawShipping,
          totalGross,
          JSON.stringify(snapshot),
          input.note?.trim() || null,
          input.issuedBy.trim() || "admin",
          nowIso,
          input.dueAtIso?.trim() || null,
        ]
      );
      const record = mapInvoiceRow(insertRes.rows[0]!);

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "invoice.issued",
            aggregateType: "invoice",
            aggregateId: record.invoiceId,
            channelSlug: record.channelSlug,
            payload: {
              invoiceId: record.invoiceId,
              invoiceNumber: record.invoiceNumber,
              orderId: record.orderId,
              currencyCode: record.currencyCode,
              totalGrossAmount: record.totalGrossAmount.toString(),
              recipientEmail: record.recipientEmail,
            },
            nowIso,
          },
          tx
        );
      }

      return record;
    });
  }

  async issueCreditNote(input: {
    readonly orderId: string;
    readonly parentInvoiceId?: string;
    readonly amountGrossMinor?: bigint;
    readonly reason: string;
    readonly issuedBy: string;
  }): Promise<InvoiceRecord> {
    const orderId = input.orderId.trim();
    const reason = input.reason.trim();
    if (!orderId) throw new InvoiceError(400, "orderId is required");
    if (!reason) throw new InvoiceError(400, "Credit note reason is required");

    return this.pool.withTransaction(async (tx) => {
      let parent: InvoiceRecord | null = null;
      if (input.parentInvoiceId?.trim()) {
        const pRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM order_invoices WHERE invoice_id = $1 FOR UPDATE`,
          [input.parentInvoiceId.trim()]
        );
        if (!pRes.rows[0]) throw new InvoiceError(404, "Parent invoice not found");
        parent = mapInvoiceRow(pRes.rows[0]);
        if (parent.orderId !== orderId) {
          throw new InvoiceError(422, "Parent invoice does not belong to this order");
        }
        if (parent.status === "VOIDED") {
          throw new InvoiceError(422, "Cannot issue a credit note for a voided invoice");
        }
      } else {
        const pRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM order_invoices
           WHERE order_id = $1 AND doc_type = 'INVOICE' AND status <> 'VOIDED'
           ORDER BY issued_at DESC
           LIMIT 1`,
          [orderId]
        );
        parent = pRes.rows[0] ? mapInvoiceRow(pRes.rows[0]) : null;
      }

      const ordRes = await tx.query<Record<string, unknown>>(
        `SELECT id, order_number, channel_slug, currency_code, customer_id, guest_email,
                payment_status, total_gross_amount, shipping_address_json, billing_address_json
         FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId]
      );
      const ord = ordRes.rows[0];
      if (!ord) throw new InvoiceError(404, `Order "${orderId}" not found`);

      const maxAmount = parent ? parent.totalGrossAmount : BigInt(String(ord["total_gross_amount"] ?? "0"));
      const creditGross = input.amountGrossMinor !== undefined ? BigInt(input.amountGrossMinor) : maxAmount;
      if (creditGross <= 0n) throw new InvoiceError(422, "Credit note amount must be greater than zero");
      if (creditGross > maxAmount) {
        throw new InvoiceError(422, "Credit note amount cannot exceed the invoice gross total");
      }

      const channelSlug = String(ord["channel_slug"]);
      const currencyCode = String(ord["currency_code"]).trim();
      const now = new Date();
      const nowIso = now.toISOString();
      const invoiceNumber = await this.allocateInvoiceNumber(tx, channelSlug, "CREDIT_NOTE", now.getUTCFullYear());
      const invoiceId = `cn_${randomBytes(8).toString("hex")}`;

      const snapshot: InvoiceSnapshotPayload = {
        orderNumber: ord["order_number"] ? String(ord["order_number"]) : null,
        paymentStatus: String(ord["payment_status"] ?? "UNKNOWN"),
        sellerName: parent?.snapshot.sellerName ?? this.defaultSellerName,
        sellerTaxId: parent?.snapshot.sellerTaxId ?? this.defaultSellerTaxId,
        buyerEmail: parent?.recipientEmail ?? (ord["guest_email"] ? String(ord["guest_email"]) : null),
        buyerTaxId: parent?.snapshot.buyerTaxId ?? null,
        billingAddress: parent?.snapshot.billingAddress ?? parseJsonObject(ord["billing_address_json"]),
        shippingAddress: parent?.snapshot.shippingAddress ?? parseJsonObject(ord["shipping_address_json"]),
        lines: parent?.snapshot.lines ?? [],
        reason,
      };

      const insertRes = await tx.query<Record<string, unknown>>(
        `INSERT INTO order_invoices (
           invoice_id, invoice_number, doc_type, status, order_id, parent_invoice_id,
           channel_slug, customer_id, recipient_email, currency_code,
           subtotal_net_amount, discount_total_amount, tax_total_amount, shipping_gross_amount, total_gross_amount,
           snapshot_json, note, issued_by, issued_at, due_at, created_at, updated_at
         ) VALUES (
           $1, $2, 'CREDIT_NOTE', 'ISSUED', $3, $4,
           $5, $6, $7, $8,
           $9, 0, 0, 0, $9,
           $10::jsonb, $11, $12, $13::timestamptz, NULL, $13::timestamptz, $13::timestamptz
         ) RETURNING *`,
        [
          invoiceId,
          invoiceNumber,
          orderId,
          parent?.invoiceId ?? null,
          channelSlug,
          ord["customer_id"] ? String(ord["customer_id"]) : null,
          snapshot.buyerEmail,
          currencyCode,
          creditGross,
          JSON.stringify(snapshot),
          reason,
          input.issuedBy.trim() || "admin",
          nowIso,
        ]
      );
      const record = mapInvoiceRow(insertRes.rows[0]!);

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "credit_note.issued",
            aggregateType: "invoice",
            aggregateId: record.invoiceId,
            channelSlug: record.channelSlug,
            payload: {
              invoiceId: record.invoiceId,
              invoiceNumber: record.invoiceNumber,
              parentInvoiceId: record.parentInvoiceId,
              orderId: record.orderId,
              currencyCode: record.currencyCode,
              totalGrossAmount: record.totalGrossAmount.toString(),
              reason,
            },
            nowIso,
          },
          tx
        );
      }

      return record;
    });
  }

  async voidInvoice(input: {
    readonly invoiceId: string;
    readonly reason: string;
    readonly voidedBy: string;
  }): Promise<InvoiceRecord> {
    const invoiceId = input.invoiceId.trim();
    const reason = input.reason.trim();
    if (!invoiceId || !reason) throw new InvoiceError(400, "invoiceId and reason are required");

    return this.pool.withTransaction(async (tx) => {
      const existing = await tx.query<Record<string, unknown>>(
        `SELECT * FROM order_invoices WHERE invoice_id = $1 FOR UPDATE`,
        [invoiceId]
      );
      if (!existing.rows[0]) throw new InvoiceError(404, "Invoice not found");
      if (String(existing.rows[0]["status"]) === "VOIDED") {
        throw new InvoiceError(422, "Invoice is already voided");
      }
      const nowIso = new Date().toISOString();
      const updated = await tx.query<Record<string, unknown>>(
        `UPDATE order_invoices
         SET status = 'VOIDED',
             voided_at = $1::timestamptz,
             void_reason = $2,
             updated_at = $1::timestamptz
         WHERE invoice_id = $3
         RETURNING *`,
        [nowIso, reason, invoiceId]
      );
      const record = mapInvoiceRow(updated.rows[0]!);
      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "invoice.voided",
            aggregateType: "invoice",
            aggregateId: record.invoiceId,
            channelSlug: record.channelSlug,
            payload: {
              invoiceId: record.invoiceId,
              invoiceNumber: record.invoiceNumber,
              orderId: record.orderId,
              voidedBy: input.voidedBy,
              reason,
            },
            nowIso,
          },
          tx
        );
      }
      return record;
    });
  }

  async getInvoice(invoiceId: string): Promise<InvoiceRecord | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM order_invoices WHERE invoice_id = $1`,
      [invoiceId.trim()]
    );
    return res.rows[0] ? mapInvoiceRow(res.rows[0]) : null;
  }

  async listInvoices(filters?: {
    readonly orderId?: string;
    readonly customerId?: string;
    readonly docType?: InvoiceDocType;
    readonly q?: string;
    readonly limit?: number;
  }): Promise<InvoiceRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.orderId?.trim()) {
      params.push(filters.orderId.trim());
      clauses.push(`order_id = $${params.length}`);
    }
    if (filters?.customerId?.trim()) {
      params.push(filters.customerId.trim());
      clauses.push(`customer_id = $${params.length}`);
    }
    if (filters?.docType) {
      params.push(filters.docType);
      clauses.push(`doc_type = $${params.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.trunc(filters?.limit ?? 100)));
    params.push(limit);

    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM order_invoices ${whereSql} ORDER BY issued_at DESC LIMIT $${params.length}`,
      params
    );
    let rows = res.rows.map(mapInvoiceRow);
    const q = filters?.q?.trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (r) =>
          r.invoiceNumber.toLowerCase().includes(q) ||
          r.orderId.toLowerCase().includes(q) ||
          (r.recipientEmail ?? "").toLowerCase().includes(q)
      );
    }
    return rows;
  }
}

function formatAddressLines(addr: Record<string, unknown> | null): string[] {
  if (!addr) return [];
  const out: string[] = [];
  const name = addr["recipientName"] ?? addr["name"];
  if (name) out.push(String(name));
  if (addr["line1"]) out.push(String(addr["line1"]));
  if (addr["line2"]) out.push(String(addr["line2"]));
  const cityLine = [addr["city"], addr["regionCode"], addr["postalCode"]].filter(Boolean).join(", ");
  if (cityLine) out.push(cityLine);
  if (addr["countryCode"]) out.push(String(addr["countryCode"]));
  return out;
}

export function renderInvoicePrintHtml(inv: InvoiceRecord): string {
  const isCredit = inv.docType === "CREDIT_NOTE";
  const docTitle = isCredit ? "Credit Note" : "Tax Invoice";
  const sign = isCredit ? "-" : "";
  const billLines = formatAddressLines(inv.snapshot.billingAddress ?? inv.snapshot.shippingAddress);
  const linesRows = inv.snapshot.lines.length > 0
    ? inv.snapshot.lines
        .map(
          (ln) => `
      <tr>
        <td class="mono">${escapeHtml(ln.variantId)}</td>
        <td class="num">${ln.quantity}</td>
        <td class="num mono">${escapeHtml(formatMinorExact(ln.effectiveUnitPrice, inv.currencyCode))}</td>
        <td class="num mono">${escapeHtml(formatMinorExact(ln.taxAmount, inv.currencyCode))}</td>
        <td class="num mono">${escapeHtml(formatMinorExact(ln.grossAmount, inv.currencyCode))}</td>
      </tr>`
        )
        .join("")
    : `
      <tr>
        <td colspan="4">${escapeHtml(inv.snapshot.reason ?? `Order reference ${inv.orderId}`)}</td>
        <td class="num mono">${sign}${escapeHtml(formatMinorExact(inv.totalGrossAmount, inv.currencyCode))}</td>
      </tr>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(docTitle)} ${escapeHtml(inv.invoiceNumber)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 16px;
      background: #f4f4f5;
      color: #18181b;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    .toolbar {
      max-width: 794px;
      margin: 0 auto 16px;
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .btn {
      padding: 8px 14px;
      border-radius: 7px;
      border: 1px solid #d4d4d8;
      background: #18181b;
      color: #ffffff;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .sheet {
      max-width: 794px;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 10px;
      padding: 40px 44px;
    }
    .head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 24px;
      padding-bottom: 24px;
      border-bottom: 1px solid #e4e4e7;
    }
    .brand { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    .doc-label { font-size: 22px; font-weight: 700; text-align: right; }
    .meta { color: #64646f; font-size: 12px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
    .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin: 24px 0; }
    .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #64646f; font-weight: 600; margin-bottom: 4px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid #e4e4e7;
      background: ${inv.status === "VOIDED" ? "#fef2f2" : "#ecfdf5"};
      color: ${inv.status === "VOIDED" ? "#b91c1c" : "#047857"};
    }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { padding: 10px 8px; border-bottom: 1px solid #e4e4e7; text-align: left; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #64646f; }
    .num { text-align: right; }
    .totals { margin-top: 20px; margin-left: auto; width: 290px; }
    .totals-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 13px; }
    .totals-row.grand { border-top: 2px solid #18181b; margin-top: 6px; padding-top: 10px; font-size: 15px; font-weight: 700; }
    .note { margin-top: 28px; padding-top: 16px; border-top: 1px solid #e4e4e7; color: #64646f; font-size: 12px; }
    @media print {
      body { background: #ffffff; padding: 0; }
      .toolbar { display: none; }
      .sheet { border: 0; border-radius: 0; padding: 0; max-width: none; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <button type="button" class="btn" onclick="window.print()">Print / Save as PDF</button>
  </div>
  <article class="sheet">
    <header class="head">
      <div>
        <div class="brand">${escapeHtml(inv.snapshot.sellerName)}</div>
        ${inv.snapshot.sellerTaxId ? `<div class="meta">Tax ID: ${escapeHtml(inv.snapshot.sellerTaxId)}</div>` : ""}
        <div class="meta">Channel: ${escapeHtml(inv.channelSlug)}</div>
      </div>
      <div>
        <div class="doc-label">${escapeHtml(docTitle)}</div>
        <div class="mono" style="text-align:right;font-weight:600;">${escapeHtml(inv.invoiceNumber)}</div>
        <div style="text-align:right;margin-top:4px;"><span class="badge">${escapeHtml(inv.status)}</span></div>
      </div>
    </header>

    <section class="cols">
      <div>
        <div class="label">Bill To</div>
        ${billLines.length > 0 ? billLines.map((l) => `<div>${escapeHtml(l)}</div>`).join("") : `<div>${escapeHtml(inv.recipientEmail ?? "Customer")}</div>`}
        ${inv.recipientEmail ? `<div class="meta">${escapeHtml(inv.recipientEmail)}</div>` : ""}
        ${inv.snapshot.buyerTaxId ? `<div class="meta">Buyer Tax ID: ${escapeHtml(inv.snapshot.buyerTaxId)}</div>` : ""}
      </div>
      <div>
        <div class="label">Document Details</div>
        <div>Order ID: <span class="mono">${escapeHtml(inv.orderId)}</span></div>
        ${inv.snapshot.orderNumber ? `<div>Order #: <span class="mono">${escapeHtml(inv.snapshot.orderNumber)}</span></div>` : ""}
        <div>Issued: <span class="mono">${escapeHtml(inv.issuedAt.slice(0, 10))}</span></div>
        ${inv.dueAt ? `<div>Due Date: <span class="mono">${escapeHtml(inv.dueAt.slice(0, 10))}</span></div>` : ""}
        ${inv.parentInvoiceId ? `<div>Ref Invoice: <span class="mono">${escapeHtml(inv.parentInvoiceId)}</span></div>` : ""}
      </div>
    </section>

    <table>
      <thead>
        <tr>
          <th>Item / SKU</th>
          <th class="num">Qty</th>
          <th class="num">Unit Price</th>
          <th class="num">Tax</th>
          <th class="num">Line Total</th>
        </tr>
      </thead>
      <tbody>
        ${linesRows}
      </tbody>
    </table>

    <section class="totals">
      ${!isCredit ? `
      <div class="totals-row"><span>Subtotal (Net)</span><span class="mono">${escapeHtml(formatMinorExact(inv.subtotalNetAmount, inv.currencyCode))}</span></div>
      ${inv.discountTotalAmount > 0n ? `<div class="totals-row"><span>Discount</span><span class="mono">-${escapeHtml(formatMinorExact(inv.discountTotalAmount, inv.currencyCode))}</span></div>` : ""}
      <div class="totals-row"><span>Tax</span><span class="mono">${escapeHtml(formatMinorExact(inv.taxTotalAmount, inv.currencyCode))}</span></div>
      ${inv.shippingGrossAmount > 0n ? `<div class="totals-row"><span>Shipping</span><span class="mono">${escapeHtml(formatMinorExact(inv.shippingGrossAmount, inv.currencyCode))}</span></div>` : ""}
      ` : ""}
      <div class="totals-row grand">
        <span>${isCredit ? "Total Credited" : "Total Gross"}</span>
        <span class="mono">${sign}${escapeHtml(formatMinorExact(inv.totalGrossAmount, inv.currencyCode))}</span>
      </div>
    </section>

    ${inv.note || inv.voidReason ? `
    <footer class="note">
      ${inv.note ? `<div><strong>Note:</strong> ${escapeHtml(inv.note)}</div>` : ""}
      ${inv.voidReason ? `<div><strong>Void Reason:</strong> ${escapeHtml(inv.voidReason)}</div>` : ""}
    </footer>` : ""}
  </article>
</body>
</html>`;
}
