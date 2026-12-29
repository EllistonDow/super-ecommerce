-- Sprint 8: B2C Recurring Subscriptions, Auto-Replenishment & Dunning Retry Engine.
BEGIN;

-- 1. Customer Recurring Subscriptions (Subscribe & Save)
CREATE TABLE IF NOT EXISTS customer_subscriptions (
    subscription_id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    channel_slug TEXT NOT NULL,
    currency_code CHAR(3) NOT NULL DEFAULT 'USD',
    variant_id TEXT NOT NULL,
    sku TEXT NOT NULL,
    product_title TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor >= 0),
    discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (discount_bps >= 0 AND discount_bps <= 9000),
    interval_unit TEXT NOT NULL CHECK (interval_unit IN ('WEEK', 'MONTH')),
    interval_count INTEGER NOT NULL DEFAULT 1 CHECK (interval_count >= 1 AND interval_count <= 12),
    status TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'PAUSED', 'PAST_DUE', 'CANCELLED')),
    payment_method_token TEXT,
    shipping_address_json JSONB,
    next_billing_at TIMESTAMPTZ NOT NULL,
    last_billed_at TIMESTAMPTZ,
    failed_renewal_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_renewal_attempts >= 0),
    max_dunning_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_dunning_attempts >= 1),
    locale TEXT NOT NULL DEFAULT 'en-US',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_subscriptions_customer
    ON customer_subscriptions (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_subscriptions_due
    ON customer_subscriptions (status, next_billing_at);

-- 2. Immutable Subscription Billing Cycles & Dunning Audit Log
CREATE TABLE IF NOT EXISTS subscription_billing_cycles (
    cycle_id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES customer_subscriptions(subscription_id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL UNIQUE,
    scheduled_for TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED_DUNNING', 'SKIPPED')),
    billed_gross_minor BIGINT NOT NULL CHECK (billed_gross_minor >= 0),
    order_id TEXT,
    payment_transaction_id TEXT,
    error_message TEXT,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_subscription_billing_cycles_sub
    ON subscription_billing_cycles (subscription_id, created_at DESC);

COMMIT;
