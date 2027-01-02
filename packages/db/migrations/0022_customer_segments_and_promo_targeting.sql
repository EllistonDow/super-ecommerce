-- Migration 0022: Unified Customer Segments (Static Groups + Dynamic Rule Segments)
-- & Segment-Targeted Promotions / Vouchers with Exclusivity Groups.
-- Decouples identity (who the customer is) from pricing/benefits (what they get).

CREATE TABLE IF NOT EXISTS customer_groups (
    group_id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    kind TEXT NOT NULL DEFAULT 'MANUAL'
        CHECK (kind IN ('MANUAL', 'DYNAMIC')),
    rule_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customer_group_members (
    group_id TEXT NOT NULL REFERENCES customer_groups(group_id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    added_by TEXT NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_group_members_customer
    ON customer_group_members (customer_id);

ALTER TABLE promotions
    ADD COLUMN IF NOT EXISTS eligible_group_slugs JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE promotions
    ADD COLUMN IF NOT EXISTS exclusivity_group TEXT;
ALTER TABLE promotions
    ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0;

ALTER TABLE vouchers
    ADD COLUMN IF NOT EXISTS eligible_group_slugs JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Seed built-in automatic dynamic segments so merchants can immediately target
-- VIP loyalty tiers and B2B accounts in Promotions without manual member curation.
INSERT INTO customer_groups (group_id, slug, name, description, kind, rule_json, is_active)
VALUES
    ('grp_sys_loyalty_silver', 'loyalty-silver', 'VIP Silver Tier (Auto)', 'Automatically matches customers in the SILVER loyalty tier.', 'DYNAMIC', '{"loyaltyTierIn":["SILVER"]}'::jsonb, true),
    ('grp_sys_loyalty_gold', 'loyalty-gold', 'VIP Gold Tier (Auto)', 'Automatically matches customers in the GOLD loyalty tier.', 'DYNAMIC', '{"loyaltyTierIn":["GOLD"]}'::jsonb, true),
    ('grp_sys_loyalty_platinum', 'loyalty-platinum', 'VIP Platinum Tier (Auto)', 'Automatically matches customers in the PLATINUM loyalty tier.', 'DYNAMIC', '{"loyaltyTierIn":["PLATINUM"]}'::jsonb, true),
    ('grp_sys_b2b_member', 'b2b-member', 'B2B Account Member (Auto)', 'Automatically matches customers linked to an active B2B company buyer record.', 'DYNAMIC', '{"isB2bMember":true}'::jsonb, true)
ON CONFLICT (slug) DO NOTHING;
