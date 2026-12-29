/**
 * Zero-Dependency Table-Driven Shipping & Destination Tax Engine
 * (`packages/core/src/shipping-tax-engine.ts`).
 *
 * Implements `ShippingRatePort` and `TaxCalculatorPort` backed directly by PostgreSQL tables
 * (`shipping_methods`, `tax_classes`, `tax_rates`) with strict `BigInt` minor-unit math and
 * 100% hermetic `OfflinePgPool` + PostgreSQL 16/17 parity:
 *
 * 1. **Shipping Rate Quoting**:
 *    - Supports `FLAT`, `WEIGHT_TIERED`, and `ORDER_VALUE_TIERED` pricing rules per channel.
 *    - Filters by destination ISO-3166 country code (or global `[]` / `["*"]`).
 *    - Automatically zeroes shipping when `subtotalNetAmount >= freeShippingMinOrderMinor`.
 *    - Computes customer-facing Free-Shipping Progress (`calculateFreeShippingProgress`).
 *
 * 2. **Destination & Product-Class Tax Engine**:
 *    - Supports per-product `tax_classes` (`STANDARD`, `REDUCED`, `DIGITAL`, `ZERO`, etc.).
 *    - Specificity ranking across `(tax_class_slug -> STANDARD fallback)`, exact `country_code`
 *      vs wildcard `*`, exact `region_code`, longest matching `postal_prefix`, and `priority ASC`.
 *    - Supports `tax_shipping` flag to govern whether shipping charges are taxed alongside goods.
 */

import { randomUUID } from "node:crypto";
import {
  deserializeWithBigInt,
  serializeWithBigInt,
  type PgPoolLike,
  type PgQueryable,
  type PgTxClient,
} from "@super-ecommerce/db";
import type { MinorUnits } from "@super-ecommerce/kernel";
import type {
  ShippingRateOption,
  ShippingRatePort,
  ShippingRateRequest,
  TaxCalculatorPort,
  TaxQuoteRequest,
  TaxQuoteResult,
} from "./ports.ts";

export type ShippingPricingType = "FLAT" | "WEIGHT_TIERED" | "ORDER_VALUE_TIERED";

export interface ShippingPricingTier {
  readonly minWeightGrams?: number;
  readonly maxWeightGrams?: number;
  readonly minOrderMinor?: MinorUnits;
  readonly maxOrderMinor?: MinorUnits;
  readonly amountMinor: MinorUnits;
}

export interface ShippingMethodRecord {
  readonly id: string;
  readonly channelSlug: string;
  readonly code: string;
  readonly carrier: string;
  readonly serviceName: string;
  readonly countries: readonly string[];
  readonly pricingType: ShippingPricingType;
  readonly baseAmountMinor: MinorUnits;
  readonly tiers: readonly ShippingPricingTier[];
  readonly freeShippingMinOrderMinor?: MinorUnits;
  readonly estimatedDaysMin?: number;
  readonly estimatedDaysMax?: number;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertShippingMethodInput {
  readonly id?: string;
  readonly channelSlug: string;
  readonly code: string;
  readonly carrier: string;
  readonly serviceName: string;
  readonly countries?: readonly string[];
  readonly pricingType?: ShippingPricingType;
  readonly baseAmountMinor?: MinorUnits | number | string;
  readonly tiers?: readonly {
    readonly minWeightGrams?: number;
    readonly maxWeightGrams?: number;
    readonly minOrderMinor?: MinorUnits | number | string;
    readonly maxOrderMinor?: MinorUnits | number | string;
    readonly amountMinor: MinorUnits | number | string;
  }[];
  readonly freeShippingMinOrderMinor?: MinorUnits | number | string | null;
  readonly estimatedDaysMin?: number | null;
  readonly estimatedDaysMax?: number | null;
  readonly isActive?: boolean;
}

export interface ShippingRateQuoteOption extends ShippingRateOption {
  readonly id: string;
  readonly pricingType: ShippingPricingType;
  readonly originalAmountMinor: MinorUnits;
  readonly freeShippingApplied: boolean;
  readonly freeShippingMinOrderMinor?: MinorUnits;
}

export interface FreeShippingProgressResult {
  readonly channelSlug: string;
  readonly eligible: boolean;
  readonly thresholdMinor: MinorUnits | null;
  readonly remainingMinor: MinorUnits;
  readonly qualifies: boolean;
}

export interface TaxClassRecord {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly createdAt: string;
}

export interface UpsertTaxClassInput {
  readonly slug: string;
  readonly name: string;
  readonly description?: string | null;
}

export interface TaxRateRecord {
  readonly id: string;
  readonly channelSlug: string;
  readonly countryCode: string;
  readonly regionCode?: string;
  readonly postalPrefix?: string;
  readonly taxClassSlug: string;
  readonly rateBps: number;
  readonly taxShipping: boolean;
  readonly priority: number;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertTaxRateInput {
  readonly id?: string;
  readonly channelSlug: string;
  readonly countryCode: string;
  readonly regionCode?: string | null;
  readonly postalPrefix?: string | null;
  readonly taxClassSlug?: string;
  readonly rateBps: number;
  readonly taxShipping?: boolean;
  readonly priority?: number;
  readonly isActive?: boolean;
}

export interface ResolvedTaxRule {
  readonly rate: TaxRateRecord;
  readonly taxRateBps: number;
  readonly taxShipping: boolean;
  readonly totalTaxAmount: MinorUnits;
  readonly providerId: string;
}

export class ShippingTaxValidationError extends Error {
  readonly status: 400 | 404 | 409 | 422;

  constructor(status: ShippingTaxValidationError["status"], message: string) {
    super(message);
    this.name = "ShippingTaxValidationError";
    this.status = status;
  }
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TAX_CLASS_RE = /^[A-Z0-9][A-Z0-9_-]{0,47}$/;
const COUNTRY_RE = /^(\*|[A-Z]{2})$/;

function isPgTrue(value: boolean | string | null | undefined): boolean {
  return value === true || value === "true" || value === "t";
}

function toMinorUnits(raw: MinorUnits | number | string | undefined | null, field: string): bigint {
  if (raw === undefined || raw === null) return 0n;
  try {
    const val =
      typeof raw === "bigint"
        ? raw
        : typeof raw === "number"
          ? BigInt(Math.trunc(raw))
          : BigInt(String(raw).replace(/n$/, "").trim());
    if (val < 0n) {
      throw new ShippingTaxValidationError(400, `${field} must be non-negative`);
    }
    return val;
  } catch (err) {
    if (err instanceof ShippingTaxValidationError) throw err;
    throw new ShippingTaxValidationError(400, `Invalid minor-unit value for ${field}`);
  }
}

function normalizePostalCode(raw: string | undefined | null): string {
  if (!raw) return "";
  return raw.replace(/\s+/g, "").toUpperCase();
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  try {
    return deserializeWithBigInt<T>(typeof raw === "string" ? raw : JSON.stringify(raw));
  } catch {
    return fallback;
  }
}

function mapShippingMethodRow(row: Record<string, unknown>): ShippingMethodRecord {
  const rawCountries = parseJsonField<unknown[]>(row["countries_json"], []);
  const countries = Array.isArray(rawCountries)
    ? rawCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
    : [];

  const rawTiers = parseJsonField<unknown[]>(row["tiers_json"], []);
  const tiers: ShippingPricingTier[] = [];
  if (Array.isArray(rawTiers)) {
    for (const item of rawTiers) {
      if (!item || typeof item !== "object") continue;
      const t = item as Record<string, unknown>;
      tiers.push({
        minWeightGrams:
          t["minWeightGrams"] !== undefined && t["minWeightGrams"] !== null
            ? Number(t["minWeightGrams"])
            : undefined,
        maxWeightGrams:
          t["maxWeightGrams"] !== undefined && t["maxWeightGrams"] !== null
            ? Number(t["maxWeightGrams"])
            : undefined,
        minOrderMinor:
          t["minOrderMinor"] !== undefined && t["minOrderMinor"] !== null
            ? BigInt(String(t["minOrderMinor"]))
            : undefined,
        maxOrderMinor:
          t["maxOrderMinor"] !== undefined && t["maxOrderMinor"] !== null
            ? BigInt(String(t["maxOrderMinor"]))
            : undefined,
        amountMinor: BigInt(String(t["amountMinor"] ?? "0")),
      });
    }
  }

  return {
    id: String(row["id"]),
    channelSlug: String(row["channel_slug"]),
    code: String(row["code"]),
    carrier: String(row["carrier"]),
    serviceName: String(row["service_name"]),
    countries,
    pricingType: String(row["pricing_type"]) as ShippingPricingType,
    baseAmountMinor: BigInt(String(row["base_amount_minor"] ?? "0")),
    tiers,
    freeShippingMinOrderMinor:
      row["free_shipping_min_order_minor"] !== null &&
      row["free_shipping_min_order_minor"] !== undefined
        ? BigInt(String(row["free_shipping_min_order_minor"]))
        : undefined,
    estimatedDaysMin:
      row["estimated_days_min"] !== null && row["estimated_days_min"] !== undefined
        ? Number(row["estimated_days_min"])
        : undefined,
    estimatedDaysMax:
      row["estimated_days_max"] !== null && row["estimated_days_max"] !== undefined
        ? Number(row["estimated_days_max"])
        : undefined,
    isActive: isPgTrue(row["is_active"] as boolean | string | null | undefined),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapTaxClassRow(row: Record<string, unknown>): TaxClassRecord {
  return {
    slug: String(row["slug"]),
    name: String(row["name"]),
    description: row["description"] ? String(row["description"]) : undefined,
    createdAt: String(row["created_at"]),
  };
}

function mapTaxRateRow(row: Record<string, unknown>): TaxRateRecord {
  return {
    id: String(row["id"]),
    channelSlug: String(row["channel_slug"]),
    countryCode: String(row["country_code"]).trim().toUpperCase(),
    regionCode: row["region_code"] ? String(row["region_code"]).trim().toUpperCase() : undefined,
    postalPrefix: row["postal_prefix"]
      ? normalizePostalCode(String(row["postal_prefix"]))
      : undefined,
    taxClassSlug: String(row["tax_class_slug"] ?? "STANDARD").trim().toUpperCase(),
    rateBps: Number(row["rate_bps"]),
    taxShipping: isPgTrue(row["tax_shipping"] as boolean | string | null | undefined),
    priority: Number(row["priority"] ?? 100),
    isActive: isPgTrue(row["is_active"] as boolean | string | null | undefined),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function evaluateMethodBasePrice(
  method: ShippingMethodRecord,
  totalWeightGrams: number,
  subtotalNetAmount: MinorUnits
): bigint {
  if (method.pricingType === "FLAT" || method.tiers.length === 0) {
    return method.baseAmountMinor;
  }

  if (method.pricingType === "WEIGHT_TIERED") {
    const weight = Math.max(0, Math.trunc(totalWeightGrams));
    const matches = method.tiers.filter((tier) => {
      const minOk = tier.minWeightGrams === undefined || weight >= tier.minWeightGrams;
      const maxOk = tier.maxWeightGrams === undefined || weight <= tier.maxWeightGrams;
      return minOk && maxOk;
    });
    if (matches.length === 0) return method.baseAmountMinor;
    matches.sort((a, b) => {
      const minDiff = (b.minWeightGrams ?? -1) - (a.minWeightGrams ?? -1);
      if (minDiff !== 0) return minDiff;
      return (a.maxWeightGrams ?? Number.MAX_SAFE_INTEGER) - (b.maxWeightGrams ?? Number.MAX_SAFE_INTEGER);
    });
    return matches[0]!.amountMinor;
  }

  if (method.pricingType === "ORDER_VALUE_TIERED") {
    const subtotal = BigInt(subtotalNetAmount);
    const matches = method.tiers.filter((tier) => {
      const minOk = tier.minOrderMinor === undefined || subtotal >= BigInt(tier.minOrderMinor);
      const maxOk = tier.maxOrderMinor === undefined || subtotal <= BigInt(tier.maxOrderMinor);
      return minOk && maxOk;
    });
    if (matches.length === 0) return method.baseAmountMinor;
    matches.sort((a, b) => {
      const aMin = a.minOrderMinor !== undefined ? BigInt(a.minOrderMinor) : -1n;
      const bMin = b.minOrderMinor !== undefined ? BigInt(b.minOrderMinor) : -1n;
      if (bMin !== aMin) return bMin > aMin ? 1 : -1;
      const aMax = a.maxOrderMinor !== undefined ? BigInt(a.maxOrderMinor) : 9_999_999_999_999n;
      const bMax = b.maxOrderMinor !== undefined ? BigInt(b.maxOrderMinor) : 9_999_999_999_999n;
      return aMax !== bMax ? (aMax < bMax ? -1 : 1) : 0;
    });
    return matches[0]!.amountMinor;
  }

  return method.baseAmountMinor;
}

export class PgShippingAndTaxService implements ShippingRatePort, TaxCalculatorPort {
  readonly providerId = "pg-table-shipping-tax";
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  // --------------------------------------------------------------------------
  // Shipping Methods CRUD & Rate Quoting
  // --------------------------------------------------------------------------

  async upsertShippingMethod(
    input: UpsertShippingMethodInput,
    tx?: PgTxClient
  ): Promise<ShippingMethodRecord> {
    const channelSlug = input.channelSlug.trim().toLowerCase();
    const code = input.code.trim().toLowerCase();
    const carrier = input.carrier.trim();
    const serviceName = input.serviceName.trim();
    if (!channelSlug || !SLUG_RE.test(channelSlug)) {
      throw new ShippingTaxValidationError(400, "Invalid channelSlug");
    }
    if (!code || !SLUG_RE.test(code)) {
      throw new ShippingTaxValidationError(
        400,
        "Invalid shipping method code (lowercase alphanumeric, hyphen, underscore)"
      );
    }
    if (!carrier || !serviceName) {
      throw new ShippingTaxValidationError(400, "carrier and serviceName are required");
    }

    const pricingType: ShippingPricingType =
      input.pricingType === "WEIGHT_TIERED" || input.pricingType === "ORDER_VALUE_TIERED"
        ? input.pricingType
        : "FLAT";
    const baseAmountMinor = toMinorUnits(input.baseAmountMinor, "baseAmountMinor");
    const freeShippingMinOrderMinor =
      input.freeShippingMinOrderMinor === null || input.freeShippingMinOrderMinor === undefined
        ? null
        : toMinorUnits(input.freeShippingMinOrderMinor, "freeShippingMinOrderMinor");

    const countries = (input.countries ?? [])
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    for (const c of countries) {
      if (!COUNTRY_RE.test(c)) {
        throw new ShippingTaxValidationError(
          400,
          `Invalid country code '${c}' (expected 2-letter ISO-3166 or '*')`
        );
      }
    }

    const normalizedTiers: ShippingPricingTier[] = (input.tiers ?? []).map((t, idx) => {
      const amountMinor = toMinorUnits(t.amountMinor, `tiers[${idx}].amountMinor`);
      const minWeightGrams =
        t.minWeightGrams !== undefined ? Math.max(0, Math.trunc(t.minWeightGrams)) : undefined;
      const maxWeightGrams =
        t.maxWeightGrams !== undefined ? Math.max(0, Math.trunc(t.maxWeightGrams)) : undefined;
      if (
        minWeightGrams !== undefined &&
        maxWeightGrams !== undefined &&
        minWeightGrams > maxWeightGrams
      ) {
        throw new ShippingTaxValidationError(
          400,
          `tiers[${idx}].minWeightGrams cannot exceed maxWeightGrams`
        );
      }
      const minOrderMinor =
        t.minOrderMinor !== undefined
          ? toMinorUnits(t.minOrderMinor, `tiers[${idx}].minOrderMinor`)
          : undefined;
      const maxOrderMinor =
        t.maxOrderMinor !== undefined
          ? toMinorUnits(t.maxOrderMinor, `tiers[${idx}].maxOrderMinor`)
          : undefined;
      if (
        minOrderMinor !== undefined &&
        maxOrderMinor !== undefined &&
        minOrderMinor > maxOrderMinor
      ) {
        throw new ShippingTaxValidationError(
          400,
          `tiers[${idx}].minOrderMinor cannot exceed maxOrderMinor`
        );
      }
      return {
        minWeightGrams,
        maxWeightGrams,
        minOrderMinor,
        maxOrderMinor,
        amountMinor,
      };
    });

    const estMin =
      input.estimatedDaysMin !== null && input.estimatedDaysMin !== undefined
        ? Math.max(0, Math.trunc(input.estimatedDaysMin))
        : null;
    const estMax =
      input.estimatedDaysMax !== null && input.estimatedDaysMax !== undefined
        ? Math.max(0, Math.trunc(input.estimatedDaysMax))
        : null;
    if (estMin !== null && estMax !== null && estMin > estMax) {
      throw new ShippingTaxValidationError(
        400,
        "estimatedDaysMin cannot exceed estimatedDaysMax"
      );
    }

    const id = input.id?.trim() || `ship_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const isActive = input.isActive ?? true;
    const nowIso = new Date().toISOString();

    const res = await this.runner(tx).query<Record<string, unknown>>(
      `INSERT INTO shipping_methods (
         id, channel_slug, code, carrier, service_name,
         countries_json, pricing_type, base_amount_minor, tiers_json,
         free_shipping_min_order_minor, estimated_days_min, estimated_days_max,
         is_active, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::jsonb, $7, $8, $9::jsonb,
         $10, $11, $12,
         $13, $14::timestamptz, $14::timestamptz
       )
       ON CONFLICT (channel_slug, code) DO UPDATE SET
         carrier = excluded.carrier,
         service_name = excluded.service_name,
         countries_json = excluded.countries_json,
         pricing_type = excluded.pricing_type,
         base_amount_minor = excluded.base_amount_minor,
         tiers_json = excluded.tiers_json,
         free_shipping_min_order_minor = excluded.free_shipping_min_order_minor,
         estimated_days_min = excluded.estimated_days_min,
         estimated_days_max = excluded.estimated_days_max,
         is_active = excluded.is_active,
         updated_at = excluded.updated_at
       RETURNING *`,
      [
        id,
        channelSlug,
        code,
        carrier,
        serviceName,
        JSON.stringify(countries),
        pricingType,
        baseAmountMinor.toString(),
        serializeWithBigInt(normalizedTiers),
        freeShippingMinOrderMinor !== null ? freeShippingMinOrderMinor.toString() : null,
        estMin,
        estMax,
        isActive,
        nowIso,
      ]
    );

    return mapShippingMethodRow(res.rows[0]!);
  }

  async listShippingMethods(
    options?: {
      readonly channelSlug?: string;
      readonly includeInactive?: boolean;
    },
    tx?: PgTxClient
  ): Promise<readonly ShippingMethodRecord[]> {
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (options?.channelSlug && options.channelSlug !== "ALL") {
      params.push(options.channelSlug.trim().toLowerCase());
      whereParts.push(`channel_slug = $${params.length}`);
    }
    if (!options?.includeInactive) {
      whereParts.push(`is_active = true`);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM shipping_methods ${whereSql} ORDER BY channel_slug ASC, code ASC`,
      params
    );
    return res.rows.map(mapShippingMethodRow);
  }

  async quoteRates(
    request: ShippingRateRequest,
    tx?: PgTxClient
  ): Promise<readonly ShippingRateQuoteOption[]> {
    const channelSlug = request.channelSlug.trim().toLowerCase();
    const destCountry = request.destinationCountry.trim().toUpperCase();
    const subtotal = BigInt(request.subtotalNetAmount);

    const methods = await this.listShippingMethods(
      { channelSlug, includeInactive: false },
      tx
    );

    const options: ShippingRateQuoteOption[] = [];
    for (const method of methods) {
      const countryAllowed =
        method.countries.length === 0 ||
        method.countries.includes("*") ||
        (destCountry.length > 0 && method.countries.includes(destCountry));
      if (!countryAllowed) continue;

      const originalAmountMinor = evaluateMethodBasePrice(
        method,
        request.totalWeightGrams,
        subtotal
      );
      const qualifiesFree =
        method.freeShippingMinOrderMinor !== undefined &&
        subtotal >= method.freeShippingMinOrderMinor;
      const amountMinor = qualifiesFree ? 0n : originalAmountMinor;

      options.push({
        id: method.id,
        code: method.code,
        carrier: method.carrier,
        serviceName: method.serviceName,
        pricingType: method.pricingType,
        originalAmountMinor,
        amountMinor,
        freeShippingApplied: qualifiesFree,
        freeShippingMinOrderMinor: method.freeShippingMinOrderMinor,
        estimatedDaysMin: method.estimatedDaysMin,
        estimatedDaysMax: method.estimatedDaysMax,
      });
    }

    options.sort((a, b) => {
      if (a.amountMinor !== b.amountMinor) {
        return a.amountMinor < b.amountMinor ? -1 : 1;
      }
      const daysDiff =
        (a.estimatedDaysMin ?? Number.MAX_SAFE_INTEGER) -
        (b.estimatedDaysMin ?? Number.MAX_SAFE_INTEGER);
      if (daysDiff !== 0) return daysDiff;
      return a.code.localeCompare(b.code);
    });

    return options;
  }

  async calculateFreeShippingProgress(
    channelSlug: string,
    subtotalNetAmount: MinorUnits,
    tx?: PgTxClient
  ): Promise<FreeShippingProgressResult> {
    const normalizedChannel = channelSlug.trim().toLowerCase();
    const subtotal = BigInt(subtotalNetAmount);
    const methods = await this.listShippingMethods(
      { channelSlug: normalizedChannel, includeInactive: false },
      tx
    );

    let thresholdMinor: bigint | null = null;
    for (const m of methods) {
      if (m.freeShippingMinOrderMinor !== undefined) {
        if (thresholdMinor === null || m.freeShippingMinOrderMinor < thresholdMinor) {
          thresholdMinor = m.freeShippingMinOrderMinor;
        }
      }
    }

    if (thresholdMinor === null) {
      const chRes = await this.runner(tx).query<{
        free_shipping_threshold_minor?: string | number | null;
      }>(
        `SELECT free_shipping_threshold_minor FROM channels WHERE slug = $1`,
        [normalizedChannel]
      );
      const raw = chRes.rows[0]?.free_shipping_threshold_minor;
      if (raw !== null && raw !== undefined) {
        thresholdMinor = BigInt(String(raw));
      }
    }

    if (thresholdMinor === null) {
      return {
        channelSlug: normalizedChannel,
        eligible: false,
        thresholdMinor: null,
        remainingMinor: 0n,
        qualifies: false,
      };
    }

    const remainingMinor = subtotal >= thresholdMinor ? 0n : thresholdMinor - subtotal;
    return {
      channelSlug: normalizedChannel,
      eligible: true,
      thresholdMinor,
      remainingMinor,
      qualifies: remainingMinor === 0n,
    };
  }

  // --------------------------------------------------------------------------
  // Tax Classes & Destination Tax Rates
  // --------------------------------------------------------------------------

  async upsertTaxClass(
    input: UpsertTaxClassInput,
    tx?: PgTxClient
  ): Promise<TaxClassRecord> {
    const slug = input.slug.trim().toUpperCase();
    const name = input.name.trim();
    if (!slug || !TAX_CLASS_RE.test(slug)) {
      throw new ShippingTaxValidationError(
        400,
        "Invalid tax class slug (expected uppercase letters, digits, underscore, hyphen)"
      );
    }
    if (!name) {
      throw new ShippingTaxValidationError(400, "Tax class name is required");
    }
    const nowIso = new Date().toISOString();
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `INSERT INTO tax_classes (slug, name, description, created_at)
       VALUES ($1, $2, $3, $4::timestamptz)
       ON CONFLICT (slug) DO UPDATE SET
         name = excluded.name,
         description = excluded.description
       RETURNING *`,
      [slug, name, input.description?.trim() || null, nowIso]
    );
    return mapTaxClassRow(res.rows[0]!);
  }

  async listTaxClasses(tx?: PgTxClient): Promise<readonly TaxClassRecord[]> {
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM tax_classes ORDER BY slug ASC`
    );
    return res.rows.map(mapTaxClassRow);
  }

  async upsertTaxRate(
    input: UpsertTaxRateInput,
    tx?: PgTxClient
  ): Promise<TaxRateRecord> {
    const channelSlug = input.channelSlug.trim().toLowerCase();
    const countryCode = input.countryCode.trim().toUpperCase();
    const regionCode = input.regionCode?.trim()
      ? input.regionCode.trim().toUpperCase()
      : null;
    const postalPrefix = input.postalPrefix?.trim()
      ? normalizePostalCode(input.postalPrefix)
      : null;
    const taxClassSlug = (input.taxClassSlug ?? "STANDARD").trim().toUpperCase();

    if (!channelSlug || !SLUG_RE.test(channelSlug)) {
      throw new ShippingTaxValidationError(400, "Invalid channelSlug");
    }
    if (!COUNTRY_RE.test(countryCode)) {
      throw new ShippingTaxValidationError(
        400,
        "countryCode must be a 2-letter ISO-3166 code or '*'"
      );
    }
    if (!TAX_CLASS_RE.test(taxClassSlug)) {
      throw new ShippingTaxValidationError(400, "Invalid taxClassSlug");
    }
    if (!Number.isSafeInteger(input.rateBps) || input.rateBps < 0 || input.rateBps > 10_000) {
      throw new ShippingTaxValidationError(
        400,
        "rateBps must be an integer between 0 and 10000"
      );
    }
    const priority =
      input.priority !== undefined && Number.isSafeInteger(input.priority)
        ? input.priority
        : 100;
    const taxShipping = input.taxShipping ?? true;
    const isActive = input.isActive ?? true;
    const id = input.id?.trim() || `tax_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    const res = await this.runner(tx).query<Record<string, unknown>>(
      `INSERT INTO tax_rates (
         id, channel_slug, country_code, region_code, postal_prefix,
         tax_class_slug, rate_bps, tax_shipping, priority, is_active,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11::timestamptz, $11::timestamptz
       )
       ON CONFLICT (id) DO UPDATE SET
         channel_slug = excluded.channel_slug,
         country_code = excluded.country_code,
         region_code = excluded.region_code,
         postal_prefix = excluded.postal_prefix,
         tax_class_slug = excluded.tax_class_slug,
         rate_bps = excluded.rate_bps,
         tax_shipping = excluded.tax_shipping,
         priority = excluded.priority,
         is_active = excluded.is_active,
         updated_at = excluded.updated_at
       RETURNING *`,
      [
        id,
        channelSlug,
        countryCode,
        regionCode,
        postalPrefix,
        taxClassSlug,
        input.rateBps,
        taxShipping,
        priority,
        isActive,
        nowIso,
      ]
    );
    return mapTaxRateRow(res.rows[0]!);
  }

  async listTaxRates(
    options?: {
      readonly channelSlug?: string;
      readonly includeInactive?: boolean;
    },
    tx?: PgTxClient
  ): Promise<readonly TaxRateRecord[]> {
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (options?.channelSlug && options.channelSlug !== "ALL") {
      params.push(options.channelSlug.trim().toLowerCase());
      whereParts.push(`channel_slug = $${params.length}`);
    }
    if (!options?.includeInactive) {
      whereParts.push(`is_active = true`);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM tax_rates ${whereSql} ORDER BY channel_slug ASC, priority ASC, id ASC`,
      params
    );
    return res.rows.map(mapTaxRateRow);
  }

  /**
   * Resolves the highest-specificity active tax rule matching channel + destination + tax class.
   * Returns `null` when no rows in `tax_rates` match so callers can fall back to policy/channel defaults.
   */
  async resolveTaxRuleOrNull(
    request: TaxQuoteRequest,
    tx?: PgTxClient
  ): Promise<ResolvedTaxRule | null> {
    const channelSlug = request.channelSlug.trim().toLowerCase();
    const destCountry = request.destinationCountry.trim().toUpperCase();
    const destRegion = request.destinationRegionCode?.trim().toUpperCase() || "";
    const destPostal = normalizePostalCode(request.destinationPostalCode);
    const requestedClass = (request.taxClassSlug ?? "STANDARD").trim().toUpperCase();

    const rates = await this.listTaxRates({ channelSlug, includeInactive: false }, tx);
    if (rates.length === 0) return null;

    const matchCandidates = (targetClass: string): { rate: TaxRateRecord; score: number }[] => {
      const scored: { rate: TaxRateRecord; score: number }[] = [];
      for (const rate of rates) {
        if (rate.taxClassSlug !== targetClass) continue;
        if (rate.countryCode !== "*" && rate.countryCode !== destCountry) continue;
        if (rate.regionCode && rate.regionCode !== destRegion) continue;
        if (rate.postalPrefix && !destPostal.startsWith(rate.postalPrefix)) continue;

        let score = 0;
        if (rate.countryCode === destCountry && destCountry !== "*") score += 1_000;
        if (rate.regionCode && rate.regionCode === destRegion) score += 100;
        if (rate.postalPrefix) score += 10 + rate.postalPrefix.length;
        scored.push({ rate, score });
      }
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.rate.priority !== b.rate.priority) return a.rate.priority - b.rate.priority;
        return a.rate.id.localeCompare(b.rate.id);
      });
      return scored;
    };

    let matched = matchCandidates(requestedClass);
    if (matched.length === 0 && requestedClass !== "STANDARD") {
      matched = matchCandidates("STANDARD");
    }
    if (matched.length === 0) return null;

    const best = matched[0]!.rate;
    const taxableBase =
      BigInt(request.subtotalNetAmount) +
      (best.taxShipping ? BigInt(request.shippingNetAmount) : 0n);
    const totalTaxAmount = (taxableBase * BigInt(best.rateBps) + 5_000n) / 10_000n;

    return {
      rate: best,
      taxRateBps: best.rateBps,
      taxShipping: best.taxShipping,
      totalTaxAmount,
      providerId: this.providerId,
    };
  }

  async quoteTax(request: TaxQuoteRequest, tx?: PgTxClient): Promise<TaxQuoteResult> {
    const resolved = await this.resolveTaxRuleOrNull(request, tx);
    if (resolved) {
      return {
        taxRateBps: resolved.taxRateBps,
        totalTaxAmount: resolved.totalTaxAmount,
        providerId: resolved.providerId,
        taxShipping: resolved.taxShipping,
        matchedRateId: resolved.rate.id,
        taxClassSlug: resolved.rate.taxClassSlug,
      };
    }

    // Fallback to channel's default tax rate when no explicit tax_rates rule exists
    const chRes = await this.runner(tx).query<{ default_tax_rate_bps?: string | number | null }>(
      `SELECT default_tax_rate_bps FROM channels WHERE slug = $1`,
      [request.channelSlug.trim().toLowerCase()]
    );
    const fallbackRateBps = Number(chRes.rows[0]?.default_tax_rate_bps ?? 0);
    const taxableBase = BigInt(request.subtotalNetAmount) + BigInt(request.shippingNetAmount);
    const totalTaxAmount = (taxableBase * BigInt(fallbackRateBps) + 5_000n) / 10_000n;
    return {
      taxRateBps: fallbackRateBps,
      totalTaxAmount,
      providerId: `${this.providerId}:channel-default`,
      taxShipping: true,
      taxClassSlug: (request.taxClassSlug ?? "STANDARD").trim().toUpperCase(),
    };
  }
}
