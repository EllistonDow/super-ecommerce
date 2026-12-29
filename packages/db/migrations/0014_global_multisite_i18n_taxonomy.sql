-- Sprint 2: Global multi-site localization (i18n), hierarchical categories, merchandising collections,
-- media asset ordering, and PostgreSQL multilingual / CJK search projection columns.
BEGIN;

-- 1. Multi-site locale & host routing fields on channels
ALTER TABLE channels ADD COLUMN IF NOT EXISTS default_locale TEXT NOT NULL DEFAULT 'en-US';
ALTER TABLE channels ADD COLUMN IF NOT EXISTS supported_locales JSONB NOT NULL DEFAULT '["en-US"]'::jsonb;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS primary_host TEXT;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS free_shipping_threshold_minor BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_primary_host
    ON channels (primary_host)
    WHERE primary_host IS NOT NULL;

-- 2. Hierarchical Categories & Product-Category assignment
CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_categories_parent_sort
    ON categories (parent_id, sort_order ASC);

CREATE TABLE IF NOT EXISTS product_categories (
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (product_id, category_id)
);

CREATE INDEX IF NOT EXISTS idx_product_categories_category
    ON product_categories (category_id, sort_order ASC);

-- 3. Merchandising Collections & Pinned Ordering
CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    channel_slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
    starts_at TIMESTAMPTZ,
    ends_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS collection_products (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    pinned_rank INTEGER NOT NULL DEFAULT 100,
    PRIMARY KEY (collection_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_collection_products_rank
    ON collection_products (collection_id, pinned_rank ASC);

-- 4. Unified Multi-Language Entity Translations (i18n)
CREATE TABLE IF NOT EXISTS entity_translations (
    entity_type TEXT NOT NULL
        CHECK (entity_type IN ('PRODUCT', 'VARIANT', 'CATEGORY', 'COLLECTION', 'SHIPPING_METHOD')),
    entity_id TEXT NOT NULL,
    locale TEXT NOT NULL,
    fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (entity_type, entity_id, locale)
);

CREATE INDEX IF NOT EXISTS idx_entity_translations_entity
    ON entity_translations (entity_type, entity_id);

-- 5. Catalog Projection Extensions (i18n, Taxonomy, Media Gallery, Multilingual/CJK Search)
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS translations_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS category_slugs_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS collection_slugs_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS primary_media_url TEXT;
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS media_gallery_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS search_text TEXT NOT NULL DEFAULT '';
ALTER TABLE catalog_channel_projections ADD COLUMN IF NOT EXISTS search_ngrams TEXT NOT NULL DEFAULT '';

-- 6. Media asset gallery ordering
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS is_primary BOOLEAN NOT NULL DEFAULT false;

COMMIT;
