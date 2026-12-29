/**
 * Merchant Catalog & Media Operations Service (`packages/core/src/catalog-admin-service.ts`).
 *
 * Allows merchants in Admin SPA to manage products, variants, per-channel pricing/cost/tax-class,
 * publish flags, and ordered media galleries directly in PostgreSQL — without editing PIM YAML —
 * while keeping `catalog_channel_projections` and `catalog_availability_hot` synchronized in real time.
 */

import { randomUUID } from "node:crypto";
import {
  buildProjectionSearchColumns,
  type PgPoolLike,
  type PgQueryable,
  type PgTxClient,
} from "@super-ecommerce/db";
import type { PgCatalogTaxonomyI18nService } from "./catalog-taxonomy-i18n.ts";

export interface AdminVariantListingRecord {
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly priceAmount: bigint;
  readonly costAmount: bigint | null;
  readonly isPublished: boolean;
}

export interface AdminProductVariantRecord {
  readonly variantId: string;
  readonly sku: string;
  readonly name: string;
  readonly weightGrams: number;
  readonly availableQuantity: number;
  readonly listings: readonly AdminVariantListingRecord[];
}

export interface AdminMediaAssetRecord {
  readonly assetId: string;
  readonly storageKey: string;
  readonly publicUrl: string;
  readonly mimeType: string;
  readonly byteSize: bigint;
  readonly productId?: string;
  readonly variantId?: string;
  readonly altText?: string;
  readonly sortOrder: number;
  readonly isPrimary: boolean;
  readonly createdAt: string;
}

export interface AdminProductSummaryRecord {
  readonly productId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly taxClassSlug: string;
  readonly primaryImageUrl: string | null;
  readonly variants: readonly AdminProductVariantRecord[];
  readonly mediaAssets: readonly AdminMediaAssetRecord[];
  readonly updatedAt: string;
}

export interface UpsertAdminProductInput {
  readonly productId?: string;
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly taxClassSlug?: string;
  readonly productTypeSlug?: string;
  readonly variant: {
    readonly variantId?: string;
    readonly sku: string;
    readonly name: string;
    readonly weightGrams?: number;
  };
  readonly channelListing: {
    readonly channelSlug: string;
    readonly priceAmount: bigint | number | string;
    readonly costAmount?: bigint | number | string | null;
    readonly isPublished?: boolean;
  };
}

export class CatalogAdminValidationError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: CatalogAdminValidationError["status"], message: string) {
    super(message);
    this.name = "CatalogAdminValidationError";
    this.status = status;
  }
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

function isPgTrue(value: boolean | string | null | undefined): boolean {
  return value === true || value === "true" || value === "t";
}

function parseMinor(raw: bigint | number | string, field: string): bigint {
  try {
    const val =
      typeof raw === "bigint"
        ? raw
        : typeof raw === "number"
          ? BigInt(Math.trunc(raw))
          : BigInt(String(raw).replace(/n$/, "").trim());
    if (val < 0n) {
      throw new CatalogAdminValidationError(400, `${field} must be non-negative`);
    }
    return val;
  } catch (err) {
    if (err instanceof CatalogAdminValidationError) throw err;
    throw new CatalogAdminValidationError(400, `Invalid minor-unit value for ${field}`);
  }
}

function mapMediaRow(row: Record<string, unknown>): AdminMediaAssetRecord {
  return {
    assetId: String(row["asset_id"]),
    storageKey: String(row["storage_key"]),
    publicUrl: String(row["public_url"]),
    mimeType: String(row["mime_type"]),
    byteSize: BigInt(String(row["byte_size"] ?? "0")),
    productId: row["product_id"] ? String(row["product_id"]) : undefined,
    variantId: row["variant_id"] ? String(row["variant_id"]) : undefined,
    altText: row["alt_text"] ? String(row["alt_text"]) : undefined,
    sortOrder: Number(row["sort_order"] ?? 0),
    isPrimary: isPgTrue(row["is_primary"] as boolean | string | null | undefined),
    createdAt: String(row["created_at"]),
  };
}

function parseProductDescription(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith('"') || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === "string") return parsed;
        if (parsed && typeof parsed === "object" && "text" in parsed) {
          return String((parsed as { text?: unknown }).text ?? "");
        }
      } catch {
        return raw;
      }
    }
    return raw;
  }
  if (typeof raw === "object" && "text" in raw) {
    return String((raw as { text?: unknown }).text ?? "");
  }
  return String(raw);
}

export class PgCatalogAdminService {
  private readonly pool: PgPoolLike;
  private readonly taxonomyService?: PgCatalogTaxonomyI18nService;

  constructor(pool: PgPoolLike, taxonomyService?: PgCatalogTaxonomyI18nService) {
    this.pool = pool;
    this.taxonomyService = taxonomyService;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  async listProducts(options?: {
    readonly q?: string;
    readonly limit?: number;
  }): Promise<readonly AdminProductSummaryRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 50)));
    const qText = options?.q?.trim();
    const prodRes = qText
      ? await this.pool.query<Record<string, unknown>>(
          `SELECT id, slug, name, description, tax_class_slug, updated_at
           FROM products
           WHERE name ILIKE $1 OR slug ILIKE $1
           ORDER BY updated_at DESC, slug ASC
           LIMIT $2`,
          [`%${qText}%`, safeLimit]
        )
      : await this.pool.query<Record<string, unknown>>(
          `SELECT id, slug, name, description, tax_class_slug, updated_at
           FROM products
           ORDER BY updated_at DESC, slug ASC
           LIMIT $1`,
          [safeLimit]
        );

    if (prodRes.rows.length === 0) return [];

    const channelsRes = await this.pool.query<{
      id: string;
      slug: string;
      currency_code: string;
    }>(`SELECT id, slug, currency_code FROM channels`);
    const channelById = new Map(
      channelsRes.rows.map((c) => [c.id, { slug: c.slug, currencyCode: c.currency_code.trim() }])
    );

    const slotsRes = await this.pool.query<{
      variant_id: string;
      quantity_on_hand: string | number;
      quantity_reserved: string | number;
      quantity_allocated: string | number;
    }>(`SELECT variant_id, quantity_on_hand, quantity_reserved, quantity_allocated FROM msi_stock_slots`);
    const availBySku = new Map<string, number>();
    for (const s of slotsRes.rows) {
      const avail = Math.max(
        0,
        Number(s.quantity_on_hand) - Number(s.quantity_reserved) - Number(s.quantity_allocated)
      );
      availBySku.set(s.variant_id, (availBySku.get(s.variant_id) ?? 0) + avail);
    }

    const out: AdminProductSummaryRecord[] = [];
    for (const p of prodRes.rows) {
      const productId = String(p["id"]);
      const varRes = await this.pool.query<Record<string, unknown>>(
        `SELECT id, sku, name, weight_grams FROM product_variants WHERE product_id = $1 ORDER BY sku ASC`,
        [productId]
      );
      const variants: AdminProductVariantRecord[] = [];
      for (const v of varRes.rows) {
        const variantId = String(v["id"]);
        const sku = String(v["sku"]);
        const listRes = await this.pool.query<Record<string, unknown>>(
          `SELECT channel_id, price_amount, cost_amount, is_published
           FROM variant_channel_listings
           WHERE variant_id = $1`,
          [variantId]
        );
        const listings: AdminVariantListingRecord[] = [];
        for (const l of listRes.rows) {
          const ch = channelById.get(String(l["channel_id"]));
          if (!ch) continue;
          listings.push({
            channelSlug: ch.slug,
            currencyCode: ch.currencyCode,
            priceAmount: BigInt(String(l["price_amount"] ?? "0")),
            costAmount:
              l["cost_amount"] !== null && l["cost_amount"] !== undefined
                ? BigInt(String(l["cost_amount"]))
                : null,
            isPublished: isPgTrue(l["is_published"] as boolean | string | null | undefined),
          });
        }
        variants.push({
          variantId,
          sku,
          name: String(v["name"]),
          weightGrams: Number(v["weight_grams"] ?? 0),
          availableQuantity: availBySku.get(sku) ?? 0,
          listings,
        });
      }

      const mediaAssets = await this.listMediaAssets({ productId, limit: 20 });
      out.push({
        productId,
        slug: String(p["slug"]),
        name: String(p["name"]),
        description: parseProductDescription(p["description"]),
        taxClassSlug: String(p["tax_class_slug"] ?? "STANDARD"),
        primaryImageUrl: mediaAssets[0]?.publicUrl ?? null,
        variants,
        mediaAssets,
        updatedAt: String(p["updated_at"]),
      });
    }
    return out;
  }

  async upsertProduct(input: UpsertAdminProductInput): Promise<AdminProductSummaryRecord> {
    const slug = input.slug.trim().toLowerCase();
    const name = input.name.trim();
    const sku = input.variant.sku.trim();
    const variantName = input.variant.name.trim();
    const channelSlug = input.channelListing.channelSlug.trim().toLowerCase();

    if (!slug || !SLUG_RE.test(slug)) {
      throw new CatalogAdminValidationError(400, "Invalid product slug");
    }
    if (!name) throw new CatalogAdminValidationError(400, "Product name is required");
    if (!sku || !SKU_RE.test(sku)) {
      throw new CatalogAdminValidationError(400, "Invalid variant SKU");
    }
    if (!variantName) throw new CatalogAdminValidationError(400, "Variant name is required");
    if (!channelSlug) throw new CatalogAdminValidationError(400, "Channel slug is required");

    const priceAmount = parseMinor(input.channelListing.priceAmount, "priceAmount");
    const costAmount =
      input.channelListing.costAmount !== null && input.channelListing.costAmount !== undefined
        ? parseMinor(input.channelListing.costAmount, "costAmount")
        : null;
    const isPublished = input.channelListing.isPublished ?? true;
    const taxClassSlug = (input.taxClassSlug ?? "STANDARD").trim().toUpperCase() || "STANDARD";
    const weightGrams = Math.max(0, Math.trunc(input.variant.weightGrams ?? 0));
    const typeSlug = (input.productTypeSlug ?? "general").trim().toLowerCase() || "general";
    const nowIso = new Date().toISOString();

    const productId = await this.pool.withTransaction(async (tx) => {
      const chRes = await tx.query<{ id: string; slug: string; currency_code: string }>(
        `SELECT id, slug, currency_code FROM channels WHERE slug = $1`,
        [channelSlug]
      );
      const channel = chRes.rows[0];
      if (!channel) {
        throw new CatalogAdminValidationError(404, `Channel '${channelSlug}' not found`);
      }

      // Ensure product type exists
      const ptExisting = await tx.query<{ id: string }>(
        `SELECT id FROM product_types WHERE slug = $1`,
        [typeSlug]
      );
      let productTypeId = ptExisting.rows[0]?.id;
      if (!productTypeId) {
        productTypeId = randomUUID();
        await tx.query(
          `INSERT INTO product_types (id, slug, name)
           VALUES ($1, $2, $3)`,
          [productTypeId, typeSlug, typeSlug.replace(/-/g, " ").toUpperCase()]
        );
      }

      // Resolve or create product
      const existingProd = await tx.query<{ id: string }>(
        `SELECT id FROM products WHERE slug = $1`,
        [slug]
      );
      const pid = existingProd.rows[0]?.id ?? input.productId?.trim() ?? randomUUID();
      const descriptionJson = JSON.stringify(input.description?.trim() ?? "");
      if (existingProd.rows[0]) {
        await tx.query(
          `UPDATE products
           SET name = $1, description = $2::jsonb, tax_class_slug = $3, updated_at = $4::timestamptz
           WHERE id = $5`,
          [name, descriptionJson, taxClassSlug, nowIso, pid]
        );
      } else {
        await tx.query(
          `INSERT INTO products (id, product_type_id, slug, name, description, tax_class_slug, attributes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, '{}'::jsonb, $7::timestamptz, $7::timestamptz)`,
          [pid, productTypeId, slug, name, descriptionJson, taxClassSlug, nowIso]
        );
      }

      // Resolve or create variant
      const existingVar = await tx.query<{ id: string }>(
        `SELECT id FROM product_variants WHERE sku = $1`,
        [sku]
      );
      const vid = existingVar.rows[0]?.id ?? input.variant.variantId?.trim() ?? randomUUID();
      if (existingVar.rows[0]) {
        await tx.query(
          `UPDATE product_variants
           SET product_id = $1, name = $2, weight_grams = $3
           WHERE id = $4`,
          [pid, variantName, weightGrams, vid]
        );
      } else {
        await tx.query(
          `INSERT INTO product_variants (id, product_id, sku, name, weight_grams, attributes)
           VALUES ($1, $2, $3, $4, $5, '{}'::jsonb)`,
          [vid, pid, sku, variantName, weightGrams]
        );
      }

      // Upsert channel listing
      const existingListing = await tx.query<{ id: string }>(
        `SELECT id FROM variant_channel_listings WHERE variant_id = $1 AND channel_id = $2`,
        [vid, channel.id]
      );
      if (existingListing.rows[0]) {
        await tx.query(
          `UPDATE variant_channel_listings
           SET price_amount = $1, cost_amount = $2, is_published = $3
           WHERE id = $4`,
          [
            priceAmount.toString(),
            costAmount !== null ? costAmount.toString() : null,
            isPublished,
            existingListing.rows[0].id,
          ]
        );
      } else {
        await tx.query(
          `INSERT INTO variant_channel_listings (
             id, variant_id, channel_id, price_amount, cost_amount, is_published
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            randomUUID(),
            vid,
            channel.id,
            priceAmount.toString(),
            costAmount !== null ? costAmount.toString() : null,
            isPublished,
          ]
        );
      }

      // Refresh CQRS catalog_channel_projections for this product & channel immediately
      await this.rebuildProjectionForProductChannel(pid, channel.id, channel.slug, channel.currency_code.trim(), tx);
      if (this.taxonomyService) {
        await this.taxonomyService.syncProductProjectionMetadata(tx, pid);
      }
      return pid;
    });

    const refreshed = await this.listProducts({ q: slug, limit: 10 });
    const match = refreshed.find((p) => p.productId === productId);
    if (!match) {
      throw new Error("Product was saved but could not be reloaded");
    }
    return match;
  }

  private async rebuildProjectionForProductChannel(
    productId: string,
    channelId: string,
    channelSlug: string,
    currencyCode: string,
    tx: PgTxClient
  ): Promise<void> {
    const prodRes = await tx.query<{ slug: string; name: string }>(
      `SELECT slug, name FROM products WHERE id = $1`,
      [productId]
    );
    const prod = prodRes.rows[0];
    if (!prod) return;

    const varRes = await tx.query<{ id: string; sku: string; name: string }>(
      `SELECT id, sku, name FROM product_variants WHERE product_id = $1 ORDER BY sku ASC`,
      [productId]
    );

    const publishedVariants: {
      variantId: string;
      sku: string;
      name: string;
      effectivePrice: string;
      availableQuantity: number;
      isInStock: boolean;
      attributes: Record<string, unknown>;
    }[] = [];

    let minPrice: bigint | null = null;
    let maxPrice: bigint | null = null;
    let totalAvail = 0;

    for (const v of varRes.rows) {
      const listRes = await tx.query<{ price_amount: string; is_published: boolean | string }>(
        `SELECT price_amount, is_published FROM variant_channel_listings
         WHERE variant_id = $1 AND channel_id = $2`,
        [v.id, channelId]
      );
      const listing = listRes.rows[0];
      if (!listing || !isPgTrue(listing.is_published)) continue;
      const price = BigInt(listing.price_amount);
      if (minPrice === null || price < minPrice) minPrice = price;
      if (maxPrice === null || price > maxPrice) maxPrice = price;

      const stockRes = await tx.query<{
        quantity_on_hand: string | number;
        quantity_reserved: string | number;
        quantity_allocated: string | number;
      }>(
        `SELECT quantity_on_hand, quantity_reserved, quantity_allocated
         FROM msi_stock_slots WHERE variant_id = $1`,
        [v.sku]
      );
      const avail = stockRes.rows.reduce(
        (sum, s) =>
          sum +
          Math.max(
            0,
            Number(s.quantity_on_hand) - Number(s.quantity_reserved) - Number(s.quantity_allocated)
          ),
        0
      );
      totalAvail += avail;
      publishedVariants.push({
        variantId: v.id,
        sku: v.sku,
        name: v.name,
        effectivePrice: price.toString(),
        availableQuantity: avail,
        isInStock: avail > 0,
        attributes: {},
      });
    }

    if (publishedVariants.length === 0) {
      await tx.query(
        `DELETE FROM catalog_channel_projections WHERE channel_slug = $1 AND product_id = $2::uuid`,
        [channelSlug, productId]
      );
      return;
    }

    const searchIndex = buildProjectionSearchColumns({
      productName: prod.name,
      productSlug: prod.slug,
      mergedAttributes: {},
      variantsSnapshot: publishedVariants.map((v) => ({
        variantId: v.variantId,
        sku: v.sku,
        name: v.name,
        effectivePrice: BigInt(v.effectivePrice),
        availableQuantity: v.availableQuantity,
        isInStock: v.isInStock,
        attributes: {},
      })),
    });

    await tx.query(
      `INSERT INTO catalog_channel_projections (
         channel_slug, product_id, product_slug, product_name, currency_code,
         min_effective_price, max_effective_price, is_in_stock, total_available_qty,
         merged_attributes, variants_snapshot, search_text, search_ngrams, updated_at
       ) VALUES (
         $1, $2::uuid, $3, $4, $5,
         $6, $7, $8, $9,
         '{}'::jsonb, $10::jsonb, $11, $12, $13::timestamptz
       )
       ON CONFLICT (channel_slug, product_id) DO UPDATE SET
         product_slug = EXCLUDED.product_slug,
         product_name = EXCLUDED.product_name,
         currency_code = EXCLUDED.currency_code,
         min_effective_price = EXCLUDED.min_effective_price,
         max_effective_price = EXCLUDED.max_effective_price,
         is_in_stock = EXCLUDED.is_in_stock,
         total_available_qty = EXCLUDED.total_available_qty,
         variants_snapshot = EXCLUDED.variants_snapshot,
         search_text = EXCLUDED.search_text,
         search_ngrams = EXCLUDED.search_ngrams,
         updated_at = EXCLUDED.updated_at`,
      [
        channelSlug,
        productId,
        prod.slug,
        prod.name,
        currencyCode,
        (minPrice ?? 0n).toString(),
        (maxPrice ?? 0n).toString(),
        totalAvail > 0,
        totalAvail,
        JSON.stringify(publishedVariants),
        searchIndex.searchText,
        searchIndex.searchNgrams,
        new Date().toISOString(),
      ]
    );
  }

  // --------------------------------------------------------------------------
  // Media Asset Gallery Management
  // --------------------------------------------------------------------------

  async listMediaAssets(
    options?: { readonly productId?: string; readonly limit?: number },
    tx?: PgTxClient
  ): Promise<readonly AdminMediaAssetRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(options?.limit ?? 50)));
    const res = options?.productId
      ? await this.runner(tx).query<Record<string, unknown>>(
          `SELECT * FROM media_assets
           WHERE product_id = $1
           ORDER BY is_primary DESC, sort_order ASC, created_at ASC
           LIMIT $2`,
          [options.productId, safeLimit]
        )
      : await this.runner(tx).query<Record<string, unknown>>(
          `SELECT * FROM media_assets
           ORDER BY created_at DESC
           LIMIT $1`,
          [safeLimit]
        );
    return res.rows.map(mapMediaRow);
  }

  async registerMediaAsset(input: {
    readonly storageKey: string;
    readonly publicUrl: string;
    readonly mimeType: string;
    readonly byteSize: bigint | number | string;
    readonly productId?: string;
    readonly variantId?: string;
    readonly altText?: string;
    readonly sortOrder?: number;
    readonly isPrimary?: boolean;
  }): Promise<AdminMediaAssetRecord> {
    const storageKey = input.storageKey.trim();
    const publicUrl = input.publicUrl.trim();
    if (!storageKey || !publicUrl) {
      throw new CatalogAdminValidationError(400, "storageKey and publicUrl are required");
    }
    const byteSize = parseMinor(input.byteSize, "byteSize");
    const sortOrder = Math.max(0, Math.trunc(input.sortOrder ?? 0));
    const isPrimary = Boolean(input.isPrimary);
    const assetId = `asset_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    return await this.pool.withTransaction(async (tx) => {
      if (isPrimary && input.productId) {
        await tx.query(
          `UPDATE media_assets SET is_primary = false WHERE product_id = $1`,
          [input.productId]
        );
      }
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO media_assets (
           asset_id, storage_key, public_url, mime_type, byte_size,
           product_id, variant_id, alt_text, sort_order, is_primary, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)
         RETURNING *`,
        [
          assetId,
          storageKey,
          publicUrl,
          input.mimeType.trim() || "application/octet-stream",
          byteSize.toString(),
          input.productId ?? null,
          input.variantId ?? null,
          input.altText?.trim() || null,
          sortOrder,
          isPrimary,
          nowIso,
        ]
      );
      return mapMediaRow(res.rows[0]!);
    });
  }

  async reorderMediaAssets(params: {
    readonly productId: string;
    readonly orderedAssetIds: readonly string[];
    readonly primaryAssetId?: string;
  }): Promise<readonly AdminMediaAssetRecord[]> {
    const productId = params.productId.trim();
    if (!productId) {
      throw new CatalogAdminValidationError(400, "productId is required");
    }
    const primaryId = params.primaryAssetId?.trim() || params.orderedAssetIds[0];

    await this.pool.withTransaction(async (tx) => {
      await tx.query(`UPDATE media_assets SET is_primary = false WHERE product_id = $1`, [
        productId,
      ]);
      for (let idx = 0; idx < params.orderedAssetIds.length; idx++) {
        const assetId = params.orderedAssetIds[idx]!;
        await tx.query(
          `UPDATE media_assets
           SET sort_order = $1, is_primary = $2
           WHERE asset_id = $3 AND product_id = $4`,
          [idx, assetId === primaryId, assetId, productId]
        );
      }
    });

    return await this.listMediaAssets({ productId, limit: 50 });
  }
}
