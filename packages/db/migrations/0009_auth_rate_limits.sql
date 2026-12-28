-- Cross-replica shared authentication rate limiting buckets.
BEGIN;

CREATE TABLE IF NOT EXISTS auth_rate_limit_buckets (
    bucket_key TEXT PRIMARY KEY,
    window_start_ms BIGINT NOT NULL,
    attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_buckets_window_start
    ON auth_rate_limit_buckets (window_start_ms);

COMMIT;
