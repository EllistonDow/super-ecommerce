-- Sprint 3: Table-driven shipping methods & tax rates, Guest Checkout nullable customer binding
-- with hashed order access tokens, and multi-parcel fulfillment tracking fields.
BEGIN;

-- 1. Guest Checkout support on production_checkouts & orders
ALTER TABLE production_checkouts ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS guest_email TEXT;
ALTER TABLE production_checkouts ADD COLUMN IF NOT EXISTS guest_token_hash TEXT;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_access_token_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_guest_email
    ON orders (guest_email, created_at DESC)
    WHERE guest_email IS NOT NULL;

-- 2. Table-driven Shipping Methods (Flat, Weight-Tiered, Order-Value-Tiered + Free Shipping Threshold)
CREATE TABLE IF NOT EXISTS shipping_methods (
    id TEXT PRIMARY KEY,
    channel_slug TEXT NOT NULL,
    code TEXT NOT NULL,
    carrier TEXT NOT NULL,
    service_name TEXT NOT NULL,
    countries_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    pricing_type TEXT NOT NULL DEFAULT 'FLAT'
        CHECK (pricing_type IN ('FLAT', 'WEIGHT_TIERED', 'ORDER_VALUE_TIERED')),
    base_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (base_amount_minor >= 0),
    tiers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    free_shipping_min_order_minor BIGINT
        CHECK (free_shipping_min_order_minor IS NULL OR free_shipping_min_order_minor >= 0),
    estimated_days_min INTEGER,
    estimated_days_max INTEGER,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (channel_slug, code)
);

CREATE INDEX IF NOT EXISTS idx_shipping_methods_channel_active
    ON shipping_methods (channel_slug, is_active);

-- 3. Product Tax Classes & Destination Tax Rates
CREATE TABLE IF NOT EXISTS tax_classes (
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tax_rates (
    id TEXT PRIMARY KEY,
    channel_slug TEXT NOT NULL,
    country_code TEXT NOT NULL,
    region_code TEXT,
    postal_prefix TEXT,
    tax_class_slug TEXT NOT NULL DEFAULT 'STANDARD',
    rate_bps INTEGER NOT NULL CHECK (rate_bps >= 0 AND rate_bps <= 10000),
    tax_shipping BOOLEAN NOT NULL DEFAULT true,
    priority INTEGER NOT NULL DEFAULT 100,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tax_rates_channel_country
    ON tax_rates (channel_slug, country_code, is_active);

ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_class_slug TEXT NOT NULL DEFAULT 'STANDARD';

-- 4. Multi-Warehouse Multi-Parcel Partial Fulfillment tracking columns
ALTER TABLE order_fulfillments ADD COLUMN IF NOT EXISTS tracking_url TEXT;
ALTER TABLE order_fulfillments ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'SHIPPED';
ALTER TABLE order_fulfillments ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ;
ALTER TABLE order_fulfillments ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;

COMMIT;
