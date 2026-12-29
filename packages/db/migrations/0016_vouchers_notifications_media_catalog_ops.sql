-- Sprint 4: Voucher validity windows & per-customer redemption caps, outbound notification
-- delivery audit log, and merchant catalog/media operational indexes.
BEGIN;

-- 1. Voucher validity windows, per-customer cap, and category/product scoping
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS per_customer_limit INTEGER
    CHECK (per_customer_limit IS NULL OR per_customer_limit >= 1);
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS applicable_category_slugs_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS excluded_product_slugs_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS voucher_redemptions (
    id TEXT PRIMARY KEY,
    voucher_code TEXT NOT NULL REFERENCES vouchers(code) ON DELETE CASCADE,
    redeemer_key TEXT NOT NULL,
    customer_id TEXT,
    guest_email TEXT,
    checkout_id TEXT NOT NULL,
    order_id TEXT,
    status TEXT NOT NULL DEFAULT 'CONSUMED' CHECK (status IN ('CONSUMED', 'RELEASED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (voucher_code, checkout_id)
);

CREATE INDEX IF NOT EXISTS idx_voucher_redemptions_code_redeemer
    ON voucher_redemptions (voucher_code, redeemer_key, status);

-- 2. Outbound Notification Deliveries (idempotent audit trail for Outbox email/SMS workers)
CREATE TABLE IF NOT EXISTS notification_deliveries (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    event_id TEXT,
    event_type TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('EMAIL', 'SMS')),
    provider_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    locale TEXT NOT NULL DEFAULT 'en-US',
    template_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('SENT', 'FAILED', 'SKIPPED')),
    provider_message_id TEXT,
    error_message TEXT,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_created
    ON notification_deliveries (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_assets_product_sort
    ON media_assets (product_id, is_primary DESC, sort_order ASC)
    WHERE product_id IS NOT NULL;

COMMIT;
