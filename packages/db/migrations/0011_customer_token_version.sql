-- Track monotonic customer session version so password resets immediately revoke old tokens.
BEGIN;

ALTER TABLE customer_credentials
    ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;

COMMIT;
