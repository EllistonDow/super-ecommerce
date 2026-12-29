-- Sprint 1: B2C checkout integrity (addresses, human-readable order number, multi-channel checkout defaults,
-- store credit redemption, active promotions audit, and RMA workflow linkage).
BEGIN;

ALTER TABLE channels ADD COLUMN IF NOT EXISTS checkout_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS default_tax_rate_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS default_shipping_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS min_margin_bps INTEGER NOT NULL DEFAULT 0;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_email TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS locale TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_address_json JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_address_json JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_method_code TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_method_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_net_amount BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_total_amount BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_total_amount BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_gross_amount BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS store_credit_redeemed_amount BIGINT NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_order_number
    ON orders (order_number)
    WHERE order_number IS NOT NULL;

ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS shipping_address_json JSONB;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS billing_address_json JSONB;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS shipping_method_code TEXT;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS store_credit_applied_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS store_credit_ledger_tx_id TEXT;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS applied_promotion_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE customer_rma_requests ADD COLUMN IF NOT EXISTS linked_rma_id TEXT;
ALTER TABLE customer_rma_requests ADD COLUMN IF NOT EXISTS linked_workflow_run_id TEXT;

COMMIT;
