-- Sprint 7: Digital & Physical Gift Cards (zero-float minor-unit balance, atomic concurrent
-- redemption ledger, and multi-tender checkout split columns alongside Store Credit & Stripe).
BEGIN;

-- 1. Gift Cards Registry
CREATE TABLE IF NOT EXISTS gift_cards (
    gift_card_id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    currency_code CHAR(3) NOT NULL DEFAULT 'USD',
    initial_balance_minor BIGINT NOT NULL CHECK (initial_balance_minor > 0),
    current_balance_minor BIGINT NOT NULL CHECK (current_balance_minor >= 0),
    issued_to_email TEXT,
    issued_by TEXT,
    note TEXT,
    expires_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gift_cards_email
    ON gift_cards (issued_to_email);

CREATE INDEX IF NOT EXISTS idx_gift_cards_active_currency
    ON gift_cards (is_active, currency_code);

-- 2. Immutable Gift Card Balance Ledger (idempotent ISSUE / REDEEM / RESTORE / ADJUSTMENT)
CREATE TABLE IF NOT EXISTS gift_card_ledger_entries (
    entry_id TEXT PRIMARY KEY,
    gift_card_id TEXT NOT NULL REFERENCES gift_cards(gift_card_id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL UNIQUE,
    entry_type TEXT NOT NULL
        CHECK (entry_type IN ('ISSUE', 'REDEEM', 'RESTORE', 'ADJUSTMENT')),
    amount_delta_minor BIGINT NOT NULL,
    balance_after_minor BIGINT NOT NULL CHECK (balance_after_minor >= 0),
    reference_type TEXT,
    reference_id TEXT,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gift_card_ledger_card
    ON gift_card_ledger_entries (gift_card_id, created_at DESC);

-- 3. Multi-Tender Gift Card Split Columns on production_checkouts
ALTER TABLE production_checkouts
    ADD COLUMN IF NOT EXISTS gift_card_code TEXT;

ALTER TABLE production_checkouts
    ADD COLUMN IF NOT EXISTS gift_card_applied_minor BIGINT NOT NULL DEFAULT 0 CHECK (gift_card_applied_minor >= 0);

ALTER TABLE production_checkouts
    ADD COLUMN IF NOT EXISTS gift_card_redeemed BOOLEAN NOT NULL DEFAULT false;

COMMIT;
