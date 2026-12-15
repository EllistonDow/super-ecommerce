-- Immutable server quote and its one payment / order binding.
BEGIN;

CREATE TABLE IF NOT EXISTS production_checkouts (
    checkout_id TEXT PRIMARY KEY,
    cart_id TEXT NOT NULL REFERENCES carts(cart_id),
    customer_id TEXT NOT NULL REFERENCES customers(customer_id),
    channel_slug TEXT NOT NULL,
    pricing_json JSONB NOT NULL,
    stock_availability_mode TEXT NOT NULL,
    allocation_strategy TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    payment_intent_id TEXT UNIQUE REFERENCES payment_intents(payment_intent_id),
    allocations_json JSONB,
    order_id TEXT UNIQUE REFERENCES orders(id),
    canceled_at TIMESTAMPTZ,
    payment_blocked BOOLEAN NOT NULL DEFAULT false,
    CHECK (allocations_json IS NULL OR payment_intent_id IS NOT NULL),
    CHECK (order_id IS NULL OR allocations_json IS NOT NULL)
);

-- A cart may have several quotes, but stock can be prepared for only one of them.
CREATE UNIQUE INDEX IF NOT EXISTS idx_production_checkouts_prepared_cart
    ON production_checkouts (cart_id) WHERE allocations_json IS NOT NULL;

COMMIT;
