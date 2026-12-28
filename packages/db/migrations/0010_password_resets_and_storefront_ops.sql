-- Customer password reset tokens, self-service RMA/cancel requests, and media asset metadata.
BEGIN;

CREATE TABLE IF NOT EXISTS customer_password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_password_reset_customer_id
    ON customer_password_reset_tokens (customer_id);

CREATE INDEX IF NOT EXISTS idx_customer_password_reset_expires_at
    ON customer_password_reset_tokens (expires_at);

CREATE TABLE IF NOT EXISTS customer_rma_requests (
    request_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    request_type TEXT NOT NULL CHECK (request_type IN ('CANCEL', 'RETURN')),
    status TEXT NOT NULL DEFAULT 'REQUESTED'
        CHECK (status IN ('REQUESTED', 'APPROVED', 'REJECTED', 'REFUNDED')),
    reason TEXT NOT NULL,
    lines_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    resolution_note TEXT,
    resolved_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_rma_requests_customer_id
    ON customer_rma_requests (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_rma_requests_order_id
    ON customer_rma_requests (order_id);

CREATE TABLE IF NOT EXISTS media_assets (
    asset_id TEXT PRIMARY KEY,
    storage_key TEXT NOT NULL UNIQUE,
    public_url TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_size BIGINT NOT NULL CHECK (byte_size >= 0),
    product_id TEXT,
    variant_id TEXT,
    alt_text TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_assets_product_id
    ON media_assets (product_id);

COMMIT;
