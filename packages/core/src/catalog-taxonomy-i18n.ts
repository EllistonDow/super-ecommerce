/**
 * Global Multi-Site Taxonomy, Merchandising Collections, Entity Translations (i18n) &
 * Site/Locale Resolver (`packages/core/src/catalog-taxonomy-i18n.ts`).
 *
 * Guarantees transactional parity between normalized taxonomy/translation tables
 * (`categories`, `collections`, `entity_translations`) and zero-JOIN read projections
 * (`catalog_channel_projections.translations_json`, `category_slugs_json`,
 * `collection_slugs_json`, `search_text`, `search_ngrams`).
 */

import { randomUUID } from "node:crypto";
import {
  buildProjectionSearchColumns,
  CATALOG_PROJECTION_COLUMNS,
  hydrateCatalogProjection,
  normalizeLocaleTag,
  resolveLocaleFallbackChain,
  type CatalogProjectionRow,
  type ChannelRecord,
  type LocalizedCatalogFields,
  type PgPoolLike,
  type PgQueryable,
  type PgTxClient,
} from "@super-ecommerce/db";

export type TranslatableEntityType =
  | "PRODUCT"
  | "VARIANT"
  | "CATEGORY"
  | "COLLECTION"
  | "SHIPPING_METHOD";

export interface CategoryRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly resolvedLocale?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CategoryTreeNode extends CategoryRecord {
  readonly children: readonly CategoryTreeNode[];
}

export interface CollectionRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly channelSlugs: readonly string[];
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly isActive: boolean;
  readonly resolvedLocale?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EntityTranslationRecord {
  readonly entityType: TranslatableEntityType;
  readonly entityId: string;
  readonly locale: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
}

export interface ResolvedSiteContext {
  readonly channel: ChannelRecord;
  readonly channels: readonly ChannelRecord[];
  readonly resolvedLocale: string;
  readonly supportedLocales: readonly string[];
  readonly strippedPath: string;
  readonly localePrefix: string | null;
}

export class CatalogTaxonomyValidationError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "CatalogTaxonomyValidationError";
    this.status = status;
  }
}

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LOCALE_SEGMENT_REGEX = /^\/([a-z]{2}(?:-[A-Za-z]{2,4})?(?:-[A-Z]{2})?)(\/.*)?$/;
const RESERVED_ROOT_SEGMENTS = new Set([
  "api",
  "rpc",
  "admin",
  "admin-spa",
  "products",
  "webhooks",
  "graphql",
  "mcp",
  "metrics",
  "health",
  "healthz",
  "openapi.json",
  "robots.txt",
  "sitemap.xml",
]);

function parsePgBool(raw: unknown): boolean {
  return raw === true || raw === "true" || raw === "t" || raw === "1";
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function normalizeSlug(raw: string, label: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SLUG_REGEX.test(slug) || slug.length > 120) {
    throw new CatalogTaxonomyValidationError(
      400,
      `${label} slug must be lowercase alphanumeric hyphenated (got '${raw}')`
    );
  }
  return slug;
}

/**
 * Extracts an optional leading BCP-47 locale prefix from a URL pathname
 * (e.g. `/zh-CN/products/kb` -> `{ urlLocale: "zh-CN", strippedPath: "/products/kb" }`).
 */
export function parseLocalePrefixFromPathname(pathname: string): {
  readonly urlLocale: string | null;
  readonly strippedPath: string;
} {
  const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const match = LOCALE_SEGMENT_REGEX.exec(normalizedPath);
  if (!match) return { urlLocale: null, strippedPath: normalizedPath };
  const candidate = match[1]!;
  const rest = match[2] ?? "/";
  if (RESERVED_ROOT_SEGMENTS.has(candidate.toLowerCase())) {
    return { urlLocale: null, strippedPath: normalizedPath };
  }
  // Only accept 2-letter language tags (`en`, `de`, `ja`, `zh`) or language-region (`zh-CN`, `en-US`, `de-DE`, `ja-JP`)
  if (!/^[a-z]{2}(?:-[A-Za-z]{2,4})?(?:-[A-Za-z]{2})?$/.test(candidate)) {
    return { urlLocale: null, strippedPath: normalizedPath };
  }
  return {
    urlLocale: normalizeLocaleTag(candidate),
    strippedPath: rest.startsWith("/") ? rest : `/${rest}`,
  };
}

/**
 * Parses an HTTP `Accept-Language` header in descending quality order.
 */
export function parseAcceptLanguageHeader(header: string | null | undefined): string[] {
  if (!header?.trim()) return [];
  return header
    .split(",")
    .map((part) => {
      const [tagRaw, ...params] = part.split(";").map((s) => s.trim());
      let q = 1;
      for (const p of params) {
        if (p.startsWith("q=")) {
          const parsed = Number(p.slice(2));
          if (Number.isFinite(parsed)) q = parsed;
        }
      }
      return { tag: tagRaw && tagRaw !== "*" ? normalizeLocaleTag(tagRaw) : "", q };
    })
    .filter((entry) => Boolean(entry.tag) && entry.q > 0)
    .sort((a, b) => b.q - a.q)
    .map((entry) => entry.tag);
}

interface PgChannelRow {
  id: string;
  slug: string;
  name: string;
  currency_code: string;
  default_country: string;
  default_locale?: string | null;
  supported_locales?: unknown;
  primary_host?: string | null;
  checkout_enabled?: boolean | string | null;
  default_tax_rate_bps?: string | number | null;
  default_shipping_minor?: string | number | null;
  free_shipping_threshold_minor?: string | number | null;
  tax_inclusion_mode: ChannelRecord["taxInclusionMode"];
  stock_availability_mode: ChannelRecord["stockAvailabilityMode"];
  allocation_strategy: ChannelRecord["allocationStrategy"];
  reservation_ttl_seconds: string | number;
  is_active: boolean | string;
}

function mapChannelRow(row: PgChannelRow): ChannelRecord {
  const defaultLocale = normalizeLocaleTag(row.default_locale ?? "en-US");
  const rawSupported = parseJsonValue<string[]>(row.supported_locales, [defaultLocale])
    .map((loc) => normalizeLocaleTag(loc))
    .filter(Boolean);
  const supportedLocales = rawSupported.includes(defaultLocale)
    ? rawSupported
    : [defaultLocale, ...rawSupported];
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    currencyCode: row.currency_code.trim(),
    defaultCountry: row.default_country.trim(),
    defaultLocale,
    supportedLocales,
    primaryHost: row.primary_host ?? undefined,
    checkoutEnabled:
      row.checkout_enabled === undefined || row.checkout_enabled === null
        ? true
        : parsePgBool(row.checkout_enabled),
    defaultTaxRateBps:
      row.default_tax_rate_bps !== undefined && row.default_tax_rate_bps !== null
        ? Number(row.default_tax_rate_bps)
        : 0,
    defaultShippingMinor:
      row.default_shipping_minor !== undefined && row.default_shipping_minor !== null
        ? BigInt(row.default_shipping_minor)
        : 0n,
    freeShippingThresholdMinor:
      row.free_shipping_threshold_minor !== undefined &&
      row.free_shipping_threshold_minor !== null
        ? BigInt(row.free_shipping_threshold_minor)
        : undefined,
    taxInclusionMode: row.tax_inclusion_mode,
    stockAvailabilityMode: row.stock_availability_mode,
    allocationStrategy: row.allocation_strategy,
    reservationTtlSeconds: Number(row.reservation_ttl_seconds),
    isActive: parsePgBool(row.is_active),
  };
}

export class PgCatalogTaxonomyI18nService {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  private async runInTx<T>(
    tx: PgTxClient | undefined,
    fn: (q: PgTxClient) => Promise<T>
  ): Promise<T> {
    return tx ? fn(tx) : this.pool.withTransaction(fn);
  }

  // ---------------------------------------------------------------------------
  // 1. Hierarchical Categories
  // ---------------------------------------------------------------------------
  async upsertCategory(
    input: {
      readonly id?: string;
      readonly parentId?: string | null;
      readonly slug: string;
      readonly name: string;
      readonly description?: string | null;
      readonly sortOrder?: number;
      readonly isActive?: boolean;
    },
    tx?: PgTxClient
  ): Promise<CategoryRecord> {
    const slug = normalizeSlug(input.slug, "Category");
    const name = input.name.trim();
    if (!name) throw new CatalogTaxonomyValidationError(400, "Category name is required");
    const id = input.id?.trim() || `cat_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const parentId = input.parentId?.trim() || null;
    if (parentId === id) {
      throw new CatalogTaxonomyValidationError(400, "Category cannot be its own parent");
    }
    const sortOrder = Math.trunc(input.sortOrder ?? 0);
    const isActive = input.isActive ?? true;
    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const res = await q.query<{
        id: string;
        parent_id: string | null;
        slug: string;
        name: string;
        description: string | null;
        sort_order: string | number;
        is_active: boolean | string;
        created_at: string;
        updated_at: string;
      }>(
        `INSERT INTO categories (
           id, parent_id, slug, name, description, sort_order, is_active, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz)
         ON CONFLICT (slug) DO UPDATE SET
           parent_id = excluded.parent_id,
           name = excluded.name,
           description = excluded.description,
           sort_order = excluded.sort_order,
           is_active = excluded.is_active,
           updated_at = excluded.updated_at
         RETURNING id, parent_id, slug, name, description, sort_order, is_active, created_at, updated_at`,
        [id, parentId, slug, name, input.description ?? null, sortOrder, isActive, nowIso]
      );
      const row = res.rows[0]!;
      return {
        id: row.id,
        parentId: row.parent_id,
        slug: row.slug,
        name: row.name,
        description: row.description ?? undefined,
        sortOrder: Number(row.sort_order),
        isActive: parsePgBool(row.is_active),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    });
  }

  async listCategories(options?: {
    readonly locale?: string;
    readonly defaultLocale?: string;
    readonly activeOnly?: boolean;
  }): Promise<readonly CategoryRecord[]> {
    const res = await this.pool.query<{
      id: string;
      parent_id: string | null;
      slug: string;
      name: string;
      description: string | null;
      sort_order: string | number;
      is_active: boolean | string;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, parent_id, slug, name, description, sort_order, is_active, created_at, updated_at
       FROM categories
       ${options?.activeOnly ? "WHERE is_active = true" : ""}
       ORDER BY sort_order ASC, slug ASC`
    );

    const translations = await this.loadTranslationsMap("CATEGORY");
    const chain = resolveLocaleFallbackChain(options?.locale, options?.defaultLocale ?? "en-US");

    return res.rows.map((row) => {
      const loc = this.pickTranslation(translations.get(row.id), chain);
      return {
        id: row.id,
        parentId: row.parent_id,
        slug: row.slug,
        name: typeof loc?.fields["name"] === "string" ? loc.fields["name"] : row.name,
        description:
          typeof loc?.fields["description"] === "string"
            ? loc.fields["description"]
            : row.description ?? undefined,
        sortOrder: Number(row.sort_order),
        isActive: parsePgBool(row.is_active),
        resolvedLocale: loc?.locale ?? chain[0],
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    });
  }

  async getCategoryTree(options?: {
    readonly locale?: string;
    readonly defaultLocale?: string;
    readonly activeOnly?: boolean;
  }): Promise<readonly CategoryTreeNode[]> {
    const flat = await this.listCategories(options);
    const byParent = new Map<string | null, CategoryRecord[]>();
    for (const cat of flat) {
      const list = byParent.get(cat.parentId) ?? [];
      list.push(cat);
      byParent.set(cat.parentId, list);
    }
    const build = (parentId: string | null, depth: number): CategoryTreeNode[] => {
      if (depth > 8) return [];
      return (byParent.get(parentId) ?? []).map((cat) => ({
        ...cat,
        children: build(cat.id, depth + 1),
      }));
    };
    return build(null, 0);
  }

  async assignProductCategories(
    productId: string,
    categoryIds: readonly string[],
    tx?: PgTxClient
  ): Promise<readonly string[]> {
    return await this.runInTx(tx, async (q) => {
      await q.query(`DELETE FROM product_categories WHERE product_id = $1::uuid`, [productId]);
      const uniqueIds = [...new Set(categoryIds.map((id) => id.trim()).filter(Boolean))];
      for (let i = 0; i < uniqueIds.length; i++) {
        await q.query(
          `INSERT INTO product_categories (product_id, category_id, sort_order)
           VALUES ($1::uuid, $2, $3)
           ON CONFLICT (product_id, category_id) DO UPDATE SET sort_order = excluded.sort_order`,
          [productId, uniqueIds[i]!, i]
        );
      }
      await this.syncProductProjectionMetadata(q, productId);
      return uniqueIds;
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Merchandising Collections
  // ---------------------------------------------------------------------------
  async upsertCollection(
    input: {
      readonly id?: string;
      readonly slug: string;
      readonly name: string;
      readonly description?: string | null;
      readonly channelSlugs?: readonly string[];
      readonly startsAt?: string | null;
      readonly endsAt?: string | null;
      readonly isActive?: boolean;
    },
    tx?: PgTxClient
  ): Promise<CollectionRecord> {
    const slug = normalizeSlug(input.slug, "Collection");
    const name = input.name.trim();
    if (!name) throw new CatalogTaxonomyValidationError(400, "Collection name is required");
    const id = input.id?.trim() || `col_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const channelSlugs = (input.channelSlugs ?? []).map((s) => s.trim()).filter(Boolean);
    const isActive = input.isActive ?? true;
    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const res = await q.query<{
        id: string;
        slug: string;
        name: string;
        description: string | null;
        channel_slugs: unknown;
        starts_at: string | null;
        ends_at: string | null;
        is_active: boolean | string;
        created_at: string;
        updated_at: string;
      }>(
        `INSERT INTO collections (
           id, slug, name, description, channel_slugs, starts_at, ends_at, is_active, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $7::timestamptz, $8, $9::timestamptz, $9::timestamptz)
         ON CONFLICT (slug) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           channel_slugs = excluded.channel_slugs,
           starts_at = excluded.starts_at,
           ends_at = excluded.ends_at,
           is_active = excluded.is_active,
           updated_at = excluded.updated_at
         RETURNING id, slug, name, description, channel_slugs, starts_at, ends_at, is_active, created_at, updated_at`,
        [
          id,
          slug,
          name,
          input.description ?? null,
          JSON.stringify(channelSlugs),
          input.startsAt ?? null,
          input.endsAt ?? null,
          isActive,
          nowIso,
        ]
      );
      const row = res.rows[0]!;
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description ?? undefined,
        channelSlugs: parseJsonValue<string[]>(row.channel_slugs, []),
        startsAt: row.starts_at,
        endsAt: row.ends_at,
        isActive: parsePgBool(row.is_active),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    });
  }

  async listCollections(options?: {
    readonly channelSlug?: string;
    readonly locale?: string;
    readonly defaultLocale?: string;
    readonly activeOnly?: boolean;
    readonly nowIso?: string;
  }): Promise<readonly CollectionRecord[]> {
    const res = await this.pool.query<{
      id: string;
      slug: string;
      name: string;
      description: string | null;
      channel_slugs: unknown;
      starts_at: string | null;
      ends_at: string | null;
      is_active: boolean | string;
      created_at: string;
      updated_at: string;
    }>(`SELECT id, slug, name, description, channel_slugs, starts_at, ends_at, is_active, created_at, updated_at FROM collections ORDER BY slug ASC`);

    const translations = await this.loadTranslationsMap("COLLECTION");
    const chain = resolveLocaleFallbackChain(options?.locale, options?.defaultLocale ?? "en-US");
    const nowMs = Date.parse(options?.nowIso ?? new Date().toISOString());

    const out: CollectionRecord[] = [];
    for (const row of res.rows) {
      const active = parsePgBool(row.is_active);
      if (options?.activeOnly) {
        if (!active) continue;
        if (row.starts_at && Date.parse(row.starts_at) > nowMs) continue;
        if (row.ends_at && Date.parse(row.ends_at) < nowMs) continue;
      }
      const channelSlugs = parseJsonValue<string[]>(row.channel_slugs, []);
      if (
        options?.channelSlug &&
        channelSlugs.length > 0 &&
        !channelSlugs.includes(options.channelSlug)
      ) {
        continue;
      }
      const loc = this.pickTranslation(translations.get(row.id), chain);
      out.push({
        id: row.id,
        slug: row.slug,
        name: typeof loc?.fields["name"] === "string" ? loc.fields["name"] : row.name,
        description:
          typeof loc?.fields["description"] === "string"
            ? loc.fields["description"]
            : row.description ?? undefined,
        channelSlugs,
        startsAt: row.starts_at,
        endsAt: row.ends_at,
        isActive: active,
        resolvedLocale: loc?.locale ?? chain[0],
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      });
    }
    return out;
  }

  async assignCollectionProducts(
    collectionId: string,
    items: readonly { readonly productId: string; readonly pinnedRank?: number }[],
    tx?: PgTxClient
  ): Promise<void> {
    await this.runInTx(tx, async (q) => {
      const priorRes = await q.query<{ product_id: string }>(
        `SELECT product_id::text AS product_id FROM collection_products WHERE collection_id = $1`,
        [collectionId]
      );
      const touched = new Set<string>(priorRes.rows.map((r) => r.product_id));

      await q.query(`DELETE FROM collection_products WHERE collection_id = $1`, [collectionId]);
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        touched.add(item.productId);
        await q.query(
          `INSERT INTO collection_products (collection_id, product_id, pinned_rank)
           VALUES ($1, $2::uuid, $3)
           ON CONFLICT (collection_id, product_id) DO UPDATE SET pinned_rank = excluded.pinned_rank`,
          [collectionId, item.productId, Math.trunc(item.pinnedRank ?? i * 10)]
        );
      }
      for (const productId of touched) {
        await this.syncProductProjectionMetadata(q, productId);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Unified Entity Translations (i18n) + Live Projection Sync
  // ---------------------------------------------------------------------------
  async upsertTranslation(
    input: {
      readonly entityType: TranslatableEntityType;
      readonly entityId: string;
      readonly locale: string;
      readonly fields: Readonly<Record<string, unknown>>;
    },
    tx?: PgTxClient
  ): Promise<EntityTranslationRecord> {
    const validTypes: readonly TranslatableEntityType[] = [
      "PRODUCT",
      "VARIANT",
      "CATEGORY",
      "COLLECTION",
      "SHIPPING_METHOD",
    ];
    if (!validTypes.includes(input.entityType)) {
      throw new CatalogTaxonomyValidationError(400, `Unsupported entityType '${input.entityType}'`);
    }
    const entityId = input.entityId.trim();
    if (!entityId) throw new CatalogTaxonomyValidationError(400, "entityId is required");
    const locale = normalizeLocaleTag(input.locale);
    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      await q.query(
        `INSERT INTO entity_translations (entity_type, entity_id, locale, fields_json, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)
         ON CONFLICT (entity_type, entity_id, locale) DO UPDATE SET
           fields_json = excluded.fields_json,
           updated_at = excluded.updated_at`,
        [input.entityType, entityId, locale, JSON.stringify(input.fields), nowIso]
      );

      if (input.entityType === "PRODUCT") {
        await this.syncProductProjectionMetadata(q, entityId);
      } else if (input.entityType === "VARIANT") {
        const pv = await q.query<{ product_id: string }>(
          `SELECT product_id::text AS product_id FROM product_variants WHERE id::text = $1 OR sku = $1 LIMIT 1`,
          [entityId]
        );
        if (pv.rows[0]?.product_id) {
          await this.syncProductProjectionMetadata(q, pv.rows[0].product_id);
        }
      }

      return {
        entityType: input.entityType,
        entityId,
        locale,
        fields: input.fields,
        updatedAt: nowIso,
      };
    });
  }

  async listTranslations(
    entityType: TranslatableEntityType,
    entityId: string
  ): Promise<readonly EntityTranslationRecord[]> {
    const res = await this.pool.query<{
      entity_type: TranslatableEntityType;
      entity_id: string;
      locale: string;
      fields_json: unknown;
      updated_at: string;
    }>(
      `SELECT entity_type, entity_id, locale, fields_json, updated_at
       FROM entity_translations
       WHERE entity_type = $1 AND entity_id = $2
       ORDER BY locale ASC`,
      [entityType, entityId]
    );
    return res.rows.map((r) => ({
      entityType: r.entity_type,
      entityId: r.entity_id,
      locale: r.locale,
      fields: parseJsonValue<Record<string, unknown>>(r.fields_json, {}),
      updatedAt: String(r.updated_at),
    }));
  }

  /**
   * Rebuilds `translations_json`, `category_slugs_json`, `collection_slugs_json`,
   * `search_text`, and `search_ngrams` on all `catalog_channel_projections` rows for `productId`.
   */
  async syncProductProjectionMetadata(
    q: PgQueryable,
    productId: string
  ): Promise<void> {
    const projRes = await q.query<CatalogProjectionRow>(
      `SELECT ${CATALOG_PROJECTION_COLUMNS}
       FROM catalog_channel_projections
       WHERE product_id = $1::uuid`,
      [productId]
    );
    if (projRes.rows.length === 0) return;

    // 1. Category slugs
    const catLinks = await q.query<{ category_id: string }>(
      `SELECT category_id FROM product_categories WHERE product_id = $1::uuid ORDER BY sort_order ASC`,
      [productId]
    );
    const categorySlugs: string[] = [];
    for (const link of catLinks.rows) {
      const catRow = await q.query<{ slug: string }>(
        `SELECT slug FROM categories WHERE id = $1 AND is_active = true`,
        [link.category_id]
      );
      if (catRow.rows[0]?.slug) categorySlugs.push(catRow.rows[0].slug);
    }

    // 2. Collection slugs
    const colLinks = await q.query<{ collection_id: string }>(
      `SELECT collection_id FROM collection_products WHERE product_id = $1::uuid ORDER BY pinned_rank ASC`,
      [productId]
    );
    const collectionSlugs: string[] = [];
    for (const link of colLinks.rows) {
      const colRow = await q.query<{ slug: string }>(
        `SELECT slug FROM collections WHERE id = $1 AND is_active = true`,
        [link.collection_id]
      );
      if (colRow.rows[0]?.slug) collectionSlugs.push(colRow.rows[0].slug);
    }

    // 3. Product & variant translations across all locales
    const prodTransRes = await q.query<{ locale: string; fields_json: unknown }>(
      `SELECT locale, fields_json FROM entity_translations WHERE entity_type = 'PRODUCT' AND entity_id = $1`,
      [productId]
    );
    const translationsMap: Record<
      string,
      {
        productName?: string;
        description?: string;
        metaTitle?: string;
        metaDescription?: string;
        variants?: Record<string, string>;
      }
    > = {};

    for (const row of prodTransRes.rows) {
      const loc = normalizeLocaleTag(row.locale);
      const fields = parseJsonValue<Record<string, unknown>>(row.fields_json, {});
      translationsMap[loc] = {
        ...translationsMap[loc],
        ...(typeof fields["name"] === "string" ? { productName: fields["name"] } : {}),
        ...(typeof fields["productName"] === "string"
          ? { productName: fields["productName"] }
          : {}),
        ...(typeof fields["description"] === "string"
          ? { description: fields["description"] }
          : {}),
        ...(typeof fields["metaTitle"] === "string" ? { metaTitle: fields["metaTitle"] } : {}),
        ...(typeof fields["metaDescription"] === "string"
          ? { metaDescription: fields["metaDescription"] }
          : {}),
      };
    }

    const variantsRes = await q.query<{ id: string; sku: string }>(
      `SELECT id::text AS id, sku FROM product_variants WHERE product_id = $1::uuid`,
      [productId]
    );
    for (const v of variantsRes.rows) {
      const vTransRes = await q.query<{ locale: string; fields_json: unknown }>(
        `SELECT locale, fields_json
         FROM entity_translations
         WHERE entity_type = 'VARIANT' AND (entity_id = $1 OR entity_id = $2)`,
        [v.id, v.sku]
      );
      for (const vt of vTransRes.rows) {
        const loc = normalizeLocaleTag(vt.locale);
        const fields = parseJsonValue<Record<string, unknown>>(vt.fields_json, {});
        const vName = typeof fields["name"] === "string" ? fields["name"] : undefined;
        if (!vName) continue;
        translationsMap[loc] = {
          ...translationsMap[loc],
          variants: {
            ...(translationsMap[loc]?.variants ?? {}),
            [v.sku]: vName,
          },
        };
      }
    }

    // 4. Media gallery
    const mediaRes = await q.query<{ public_url: string; is_primary: boolean | string; sort_order: string | number }>(
      `SELECT public_url, is_primary, sort_order
       FROM media_assets
       WHERE product_id = $1
       ORDER BY is_primary DESC, sort_order ASC`,
      [productId]
    );
    const mediaGallery = mediaRes.rows.map((m) => m.public_url);
    const primaryMediaUrl = mediaGallery[0] ?? null;

    const nowIso = new Date().toISOString();
    for (const row of projRes.rows) {
      const hydrated = hydrateCatalogProjection(row);
      const nextProj = {
        ...hydrated,
        translations: translationsMap as Readonly<Record<string, LocalizedCatalogFields>>,
        categorySlugs,
        collectionSlugs,
        primaryMediaUrl: primaryMediaUrl ?? hydrated.primaryMediaUrl,
        mediaGallery: mediaGallery.length > 0 ? mediaGallery : hydrated.mediaGallery,
      };
      const { searchText, searchNgrams } = buildProjectionSearchColumns(nextProj);
      await q.query(
        `UPDATE catalog_channel_projections
         SET translations_json = $1::jsonb,
             category_slugs_json = $2::jsonb,
             collection_slugs_json = $3::jsonb,
             primary_media_url = COALESCE($4, primary_media_url),
             media_gallery_json = $5::jsonb,
             search_text = $6,
             search_ngrams = $7,
             updated_at = $8::timestamptz
         WHERE channel_slug = $9 AND product_id = $10::uuid`,
        [
          JSON.stringify(translationsMap),
          JSON.stringify(categorySlugs),
          JSON.stringify(collectionSlugs),
          primaryMediaUrl,
          JSON.stringify(nextProj.mediaGallery ?? []),
          searchText,
          searchNgrams,
          nowIso,
          row.channel_slug,
          productId,
        ]
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Multi-Site Channel Config & Host / Locale Resolution
  // ---------------------------------------------------------------------------
  async updateChannelSiteConfig(
    input: {
      readonly slug: string;
      readonly defaultLocale?: string;
      readonly supportedLocales?: readonly string[];
      readonly primaryHost?: string | null;
      readonly checkoutEnabled?: boolean;
      readonly defaultTaxRateBps?: number;
      readonly defaultShippingMinor?: bigint | number;
      readonly freeShippingThresholdMinor?: bigint | number | null;
    },
    tx?: PgTxClient
  ): Promise<ChannelRecord> {
    return await this.runInTx(tx, async (q) => {
      const existingRes = await q.query<PgChannelRow>(
        `SELECT * FROM channels WHERE slug = $1 FOR UPDATE`,
        [input.slug.trim()]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new CatalogTaxonomyValidationError(404, `Channel '${input.slug}' not found`);
      }
      const current = mapChannelRow(existing);
      const nextDefaultLocale = input.defaultLocale
        ? normalizeLocaleTag(input.defaultLocale)
        : (current.defaultLocale ?? "en-US");
      const rawSupported = input.supportedLocales
        ? input.supportedLocales.map((l) => normalizeLocaleTag(l)).filter(Boolean)
        : [...(current.supportedLocales ?? [nextDefaultLocale])];
      const nextSupported = rawSupported.includes(nextDefaultLocale)
        ? [...new Set(rawSupported)]
        : [nextDefaultLocale, ...new Set(rawSupported)];
      const nextHost =
        input.primaryHost === undefined
          ? (current.primaryHost ?? null)
          : input.primaryHost?.trim().toLowerCase() || null;
      const nextCheckoutEnabled = input.checkoutEnabled ?? current.checkoutEnabled ?? true;
      const nextTaxBps =
        input.defaultTaxRateBps !== undefined
          ? Math.max(0, Math.min(10_000, Math.trunc(input.defaultTaxRateBps)))
          : (current.defaultTaxRateBps ?? 0);
      const nextShipMinor =
        input.defaultShippingMinor !== undefined
          ? BigInt(input.defaultShippingMinor)
          : (current.defaultShippingMinor ?? 0n);
      const nextFreeThreshold =
        input.freeShippingThresholdMinor === undefined
          ? (current.freeShippingThresholdMinor ?? null)
          : input.freeShippingThresholdMinor === null
            ? null
            : BigInt(input.freeShippingThresholdMinor);

      const res = await q.query<PgChannelRow>(
        `UPDATE channels
         SET default_locale = $1,
             supported_locales = $2::jsonb,
             primary_host = $3,
             checkout_enabled = $4,
             default_tax_rate_bps = $5,
             default_shipping_minor = $6,
             free_shipping_threshold_minor = $7,
             updated_at = $8::timestamptz
         WHERE slug = $9
         RETURNING *`,
        [
          nextDefaultLocale,
          JSON.stringify(nextSupported),
          nextHost,
          nextCheckoutEnabled,
          nextTaxBps,
          nextShipMinor.toString(),
          nextFreeThreshold !== null ? nextFreeThreshold.toString() : null,
          new Date().toISOString(),
          input.slug.trim(),
        ]
      );
      return mapChannelRow(res.rows[0]!);
    });
  }

  async listSiteChannels(includeInactive = false): Promise<readonly ChannelRecord[]> {
    const res = await this.pool.query<PgChannelRow>(
      `SELECT * FROM channels ${includeInactive ? "" : "WHERE is_active = true"} ORDER BY slug ASC`
    );
    return res.rows.map(mapChannelRow);
  }

  async resolveSiteContext(input: {
    readonly host?: string;
    readonly pathname?: string;
    readonly channelSlug?: string;
    readonly locale?: string;
    readonly acceptLanguage?: string | null;
  }): Promise<ResolvedSiteContext> {
    const { urlLocale, strippedPath } = parseLocalePrefixFromPathname(input.pathname ?? "/");
    const channels = await this.listSiteChannels(false);
    const fallbackChannel: ChannelRecord = {
      id: "ch-us-retail",
      slug: "us-retail",
      name: "US Flagship",
      currencyCode: "USD",
      defaultCountry: "US",
      defaultLocale: "en-US",
      supportedLocales: ["en-US"],
      checkoutEnabled: true,
      taxInclusionMode: "TAX_EXCLUSIVE",
      stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
      allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
      reservationTtlSeconds: 900,
      isActive: true,
    };
    const pool = channels.length > 0 ? channels : [fallbackChannel];
    const cleanHost = input.host?.split(":")[0]?.trim().toLowerCase();

    let activeChannel: ChannelRecord | undefined;
    if (input.channelSlug) {
      activeChannel = pool.find((c) => c.slug === input.channelSlug);
    }
    if (!activeChannel && cleanHost) {
      activeChannel = pool.find((c) => c.primaryHost?.toLowerCase() === cleanHost);
    }
    if (!activeChannel) {
      activeChannel = pool.find((c) => c.slug === "us-retail") ?? pool[0]!;
    }

    const defaultLocale = activeChannel.defaultLocale ?? "en-US";
    const supportedLocales = activeChannel.supportedLocales ?? [defaultLocale];
    const supportedLookup = new Map<string, string>();
    for (const loc of supportedLocales) {
      const norm = normalizeLocaleTag(loc);
      supportedLookup.set(norm.toLowerCase(), norm);
      const base = norm.split("-")[0]!.toLowerCase();
      if (!supportedLookup.has(base)) supportedLookup.set(base, norm);
    }

    const matchSupported = (candidate: string | null | undefined): string | undefined => {
      if (!candidate) return undefined;
      const norm = normalizeLocaleTag(candidate);
      return (
        supportedLookup.get(norm.toLowerCase()) ??
        supportedLookup.get(norm.split("-")[0]!.toLowerCase())
      );
    };

    let resolvedLocale =
      matchSupported(urlLocale) ??
      matchSupported(input.locale);

    if (!resolvedLocale && input.acceptLanguage) {
      for (const accepted of parseAcceptLanguageHeader(input.acceptLanguage)) {
        const hit = matchSupported(accepted);
        if (hit) {
          resolvedLocale = hit;
          break;
        }
      }
    }
    // If an explicit locale was requested even if not listed in supportedLocales, honor normalized tag for fallback chain
    if (!resolvedLocale) {
      resolvedLocale = urlLocale
        ? normalizeLocaleTag(urlLocale)
        : input.locale
          ? normalizeLocaleTag(input.locale)
          : defaultLocale;
    }

    return {
      channel: activeChannel,
      channels: pool,
      resolvedLocale,
      supportedLocales,
      strippedPath,
      localePrefix: urlLocale,
    };
  }

  private async loadTranslationsMap(
    entityType: TranslatableEntityType
  ): Promise<Map<string, Map<string, Record<string, unknown>>>> {
    const res = await this.pool.query<{
      entity_id: string;
      locale: string;
      fields_json: unknown;
    }>(
      `SELECT entity_id, locale, fields_json FROM entity_translations WHERE entity_type = $1`,
      [entityType]
    );
    const byEntity = new Map<string, Map<string, Record<string, unknown>>>();
    for (const row of res.rows) {
      let locMap = byEntity.get(row.entity_id);
      if (!locMap) {
        locMap = new Map();
        byEntity.set(row.entity_id, locMap);
      }
      locMap.set(
        normalizeLocaleTag(row.locale).toLowerCase(),
        parseJsonValue<Record<string, unknown>>(row.fields_json, {})
      );
    }
    return byEntity;
  }

  private pickTranslation(
    locMap: Map<string, Record<string, unknown>> | undefined,
    fallbackChain: readonly string[]
  ): { readonly locale: string; readonly fields: Record<string, unknown> } | undefined {
    if (!locMap) return undefined;
    for (const tag of fallbackChain) {
      const found = locMap.get(tag.toLowerCase());
      if (found) return { locale: tag, fields: found };
    }
    return undefined;
  }
}
