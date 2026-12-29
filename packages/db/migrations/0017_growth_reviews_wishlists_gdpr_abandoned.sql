-- Sprint 5: Verified-purchase product reviews, persistent customer wishlists,
-- 2-wave abandoned cart recovery deduplication, and GDPR anonymization metadata.
BEGIN;

-- 1. Verified-Purchase Product Reviews
CREATE TABLE IF NOT EXISTS product_reviews (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,
    order_id TEXT,
    customer_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    is_verified_purchase BOOLEAN NOT NULL DEFAULT false,
    status TEXT NOT NULL DEFAULT 'PUBLISHED'
        CHECK (status IN ('PENDING', 'PUBLISHED', 'REJECTED')),
    helpful_count INTEGER NOT NULL DEFAULT 0 CHECK (helpful_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (product_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_product_reviews_product_status
    ON product_reviews (product_id, status, created_at DESC);

-- 2. Persistent Customer Wishlists
CREATE TABLE IF NOT EXISTS customer_wishlists (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    variant_id TEXT,
    channel_slug TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (customer_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_wishlists_customer
    ON customer_wishlists (customer_id, created_at DESC);

-- 3. 2-Wave Abandoned Cart Recall Deduplication (Wave 1: 1h, Wave 2: 24h)
CREATE TABLE IF NOT EXISTS abandoned_cart_reminders (
    id TEXT PRIMARY KEY,
    cart_id TEXT NOT NULL,
    wave INTEGER NOT NULL CHECK (wave IN (1, 2)),
    recipient_email TEXT NOT NULL,
    channel_slug TEXT NOT NULL,
    cart_total_minor BIGINT NOT NULL DEFAULT 0,
    currency_code TEXT NOT NULL DEFAULT 'USD',
    outbox_event_id TEXT,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (cart_id, wave)
);

CREATE INDEX IF NOT EXISTS idx_abandoned_cart_reminders_sent
    ON abandoned_cart_reminders (sent_at DESC);

-- 4. Abandoned Cart contact email & Customer GDPR erasure audit fields
ALTER TABLE carts ADD COLUMN IF NOT EXISTS customer_email TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS gdpr_erasure_reason TEXT;

COMMIT;
