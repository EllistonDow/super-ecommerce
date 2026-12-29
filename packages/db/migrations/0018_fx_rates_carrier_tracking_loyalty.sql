-- Sprint 6: Multi-currency exact BigInt FX exchange rates, idempotent carrier tracking
-- webhook timeline, and B2C VIP loyalty points & store-credit redemption ledger.
BEGIN;

-- 1. Multi-Currency FX Exchange Rates (1,000,000 rate_micros = 1.000000 exact BigInt ratio)
CREATE TABLE IF NOT EXISTS fx_exchange_rates (
    base_currency CHAR(3) NOT NULL,
    quote_currency CHAR(3) NOT NULL,
    rate_micros BIGINT NOT NULL CHECK (rate_micros > 0),
    source TEXT NOT NULL DEFAULT 'MANUAL',
    effective_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (base_currency, quote_currency)
);

-- 2. Idempotent Carrier Tracking Events (append-only delivery timeline per parcel)
CREATE TABLE IF NOT EXISTS carrier_tracking_events (
    event_id TEXT PRIMARY KEY,
    fulfillment_id TEXT,
    order_id TEXT,
    carrier TEXT NOT NULL,
    tracking_number TEXT NOT NULL,
    delivery_status TEXT NOT NULL
        CHECK (delivery_status IN ('LABEL_CREATED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'EXCEPTION')),
    location TEXT,
    description TEXT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    raw_payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_carrier_tracking_fulfillment
    ON carrier_tracking_events (fulfillment_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_carrier_tracking_number
    ON carrier_tracking_events (tracking_number, occurred_at DESC);

-- 3. B2C VIP Loyalty Accounts & Immutable Points Ledger
CREATE TABLE IF NOT EXISTS loyalty_accounts (
    customer_id TEXT PRIMARY KEY REFERENCES customers(customer_id) ON DELETE CASCADE,
    points_balance BIGINT NOT NULL DEFAULT 0 CHECK (points_balance >= 0),
    lifetime_points_earned BIGINT NOT NULL DEFAULT 0 CHECK (lifetime_points_earned >= 0),
    tier TEXT NOT NULL DEFAULT 'BRONZE'
        CHECK (tier IN ('BRONZE', 'SILVER', 'GOLD', 'PLATINUM')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS loyalty_ledger_entries (
    entry_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    customer_id TEXT NOT NULL REFERENCES loyalty_accounts(customer_id) ON DELETE CASCADE,
    entry_type TEXT NOT NULL
        CHECK (entry_type IN ('EARN_ORDER', 'EARN_BONUS', 'REDEEM_STORE_CREDIT', 'ADJUSTMENT')),
    points_delta BIGINT NOT NULL,
    balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
    reference_type TEXT,
    reference_id TEXT,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_customer
    ON loyalty_ledger_entries (customer_id, created_at DESC);

COMMIT;
