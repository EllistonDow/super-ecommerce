-- v0.17.0: Immutable Invoices, Credit Notes, and Per-Channel Sequential Numbering.
BEGIN;

-- 1. Gap-free sequential numbering counter per (channel, doc_type, fiscal_year)
CREATE TABLE IF NOT EXISTS invoice_sequences (
    channel_slug TEXT NOT NULL,
    doc_type TEXT NOT NULL CHECK (doc_type IN ('INVOICE', 'CREDIT_NOTE')),
    fiscal_year INTEGER NOT NULL CHECK (fiscal_year >= 2000 AND fiscal_year <= 9999),
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (channel_slug, doc_type, fiscal_year)
);

-- 2. Immutable Invoice & Credit Note Documents (frozen BigInt snapshots)
CREATE TABLE IF NOT EXISTS order_invoices (
    invoice_id TEXT PRIMARY KEY,
    invoice_number TEXT NOT NULL UNIQUE,
    doc_type TEXT NOT NULL CHECK (doc_type IN ('INVOICE', 'CREDIT_NOTE')),
    status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'SENT', 'VOIDED')),
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    parent_invoice_id TEXT REFERENCES order_invoices(invoice_id) ON DELETE RESTRICT,
    channel_slug TEXT NOT NULL,
    customer_id TEXT,
    recipient_email TEXT,
    currency_code CHAR(3) NOT NULL DEFAULT 'USD',
    subtotal_net_amount BIGINT NOT NULL CHECK (subtotal_net_amount >= 0),
    discount_total_amount BIGINT NOT NULL DEFAULT 0 CHECK (discount_total_amount >= 0),
    tax_total_amount BIGINT NOT NULL DEFAULT 0 CHECK (tax_total_amount >= 0),
    shipping_gross_amount BIGINT NOT NULL DEFAULT 0 CHECK (shipping_gross_amount >= 0),
    total_gross_amount BIGINT NOT NULL CHECK (total_gross_amount >= 0),
    snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    note TEXT,
    issued_by TEXT NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    due_at TIMESTAMPTZ,
    voided_at TIMESTAMPTZ,
    void_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_invoices_order_id
    ON order_invoices (order_id, issued_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_invoices_customer_id
    ON order_invoices (customer_id, issued_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_invoices_channel_issued
    ON order_invoices (channel_slug, issued_at DESC);

COMMIT;
