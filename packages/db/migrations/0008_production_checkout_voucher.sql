-- Bind optional server-verified voucher redemption to production checkout quotes.
BEGIN;

ALTER TABLE production_checkouts
    ADD COLUMN IF NOT EXISTS voucher_code TEXT REFERENCES vouchers(code);

ALTER TABLE production_checkouts
    ADD COLUMN IF NOT EXISTS voucher_consumed BOOLEAN NOT NULL DEFAULT false;

COMMIT;
