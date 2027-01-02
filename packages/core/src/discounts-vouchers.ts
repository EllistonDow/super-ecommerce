/**
 * `@super-ecommerce/core` — PostgreSQL 17 Discounts, Promotions & Vouchers Engine.
 *
 * Capabilities:
 * 1. Voucher CRUD, activation toggling, and strict BigInt/BPS validation (`vouchers` table).
 * 2. Cart-time voucher eligibility resolution (`resolveActiveVoucherForCart`), verifying active
 *    status, channel scoping, minimum net order subtotal, and usage limits, returning a kernel-
 *    compatible `DiscountRecord` (`CandidateOrderDiscount` with `kind: "ORDER_VOUCHER"`).
 * 3. Concurrency-safe atomic voucher redemption (`consumeVoucherUsage`) using guarded
 *    `UPDATE ... WHERE ... (usage_limit IS NULL OR used_count < usage_limit) RETURNING *`
 *    inside a transaction so parallel checkouts can never exceed `usage_limit`.
 * 4. Catalogue and order-level promotions CRUD (`promotions` table).
 */

import { randomUUID } from "node:crypto";
import type {
  Bps,
  CandidateLineDiscount,
  CandidateOrderDiscount,
  DiscountValue,
  MinorUnits,
} from "@super-ecommerce/kernel";
import type { PgPoolLike, PgQueryable, PgTxClient } from "@super-ecommerce/db";

export type DiscountType = "PERCENTAGE" | "FIXED";
export type PromotionType = "CATALOGUE" | "ORDER";

/**
 * Kernel-compatible discount record returned when resolving an active voucher for a cart.
 */
export type DiscountRecord = CandidateOrderDiscount;

export const VOUCHER_CODE_REGEX = /^[A-Z0-9_-]{2,40}$/;
export const MAX_PERCENTAGE_BPS = 10_000n;

export class DiscountsVouchersValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscountsVouchersValidationError";
  }
}

export class VoucherNotFoundError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Voucher '${code}' not found`);
    this.name = "VoucherNotFoundError";
    this.code = code;
  }
}

export interface VoucherRecord {
  readonly code: string;
  readonly discountType: DiscountType;
  readonly discountValue: MinorUnits;
  readonly channelSlug: string | null;
  readonly minOrderAmount: MinorUnits;
  readonly usageLimit: number | null;
  readonly usedCount: number;
  readonly perCustomerLimit: number | null;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly applicableCategorySlugs: readonly string[];
  readonly excludedProductSlugs: readonly string[];
  readonly eligibleGroupSlugs: readonly string[];
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertVoucherInput {
  readonly code: string;
  readonly discountType: DiscountType;
  readonly discountValue: MinorUnits | number;
  readonly channelSlug?: string | null;
  readonly minOrderAmount?: MinorUnits | number;
  readonly usageLimit?: number | null;
  readonly perCustomerLimit?: number | null;
  readonly startsAt?: string | Date | null;
  readonly endsAt?: string | Date | null;
  readonly applicableCategorySlugs?: readonly string[];
  readonly excludedProductSlugs?: readonly string[];
  readonly eligibleGroupSlugs?: readonly string[];
  readonly isActive?: boolean;
}

export interface VoucherRedemptionRecord {
  readonly id: string;
  readonly voucherCode: string;
  readonly redeemerKey: string;
  readonly customerId: string | null;
  readonly guestEmail: string | null;
  readonly checkoutId: string;
  readonly orderId: string | null;
  readonly status: "CONSUMED" | "RELEASED";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ResolveVoucherForCartInput {
  readonly code: string;
  readonly channelSlug: string;
  readonly subtotalNetAmount: MinorUnits;
  readonly customerId?: string | null;
  readonly guestEmail?: string | null;
  readonly cartCategorySlugs?: readonly string[];
  readonly cartProductSlugs?: readonly string[];
  readonly customerGroupSlugs?: readonly string[];
  readonly nowIso?: string;
}

export type VoucherRejectionReason =
  | "INVALID_CODE"
  | "NOT_FOUND"
  | "INACTIVE"
  | "NOT_STARTED"
  | "EXPIRED"
  | "CHANNEL_MISMATCH"
  | "CATEGORY_NOT_ELIGIBLE"
  | "CUSTOMER_GROUP_NOT_ELIGIBLE"
  | "MIN_ORDER_NOT_MET"
  | "USAGE_LIMIT_REACHED"
  | "PER_CUSTOMER_LIMIT_REACHED";

export interface ConsumeVoucherOptions {
  readonly checkoutId?: string;
  readonly customerId?: string | null;
  readonly guestEmail?: string | null;
  readonly orderId?: string | null;
  readonly nowIso?: string;
}

export function buildVoucherRedeemerKey(params?: {
  readonly customerId?: string | null;
  readonly guestEmail?: string | null;
}): string | null {
  const cust = params?.customerId?.trim();
  if (cust) return `cust:${cust}`;
  const email = params?.guestEmail?.trim().toLowerCase();
  if (email) return `guest:${email}`;
  return null;
}

export interface ResolveVoucherForCartResult {
  readonly valid: boolean;
  readonly reason?: VoucherRejectionReason;
  readonly voucher?: VoucherRecord;
  readonly discountRecord?: DiscountRecord;
}

export interface PromotionRecord {
  readonly id: string;
  readonly name: string;
  readonly type: PromotionType;
  readonly discountType: DiscountType;
  readonly discountValue: MinorUnits;
  readonly channelSlugs: readonly string[];
  readonly eligibleGroupSlugs: readonly string[];
  readonly exclusivityGroup: string | null;
  readonly priority: number;
  readonly minSubtotalAmount: MinorUnits;
  readonly isActive: boolean;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertPromotionInput {
  readonly id: string;
  readonly name: string;
  readonly type: PromotionType;
  readonly discountType: DiscountType;
  readonly discountValue: MinorUnits | number;
  readonly channelSlugs?: readonly string[];
  readonly eligibleGroupSlugs?: readonly string[];
  readonly exclusivityGroup?: string | null;
  readonly priority?: number;
  readonly minSubtotalAmount?: MinorUnits | number;
  readonly isActive?: boolean;
  readonly startsAt?: string | Date | null;
  readonly endsAt?: string | Date | null;
}

interface PgVoucherRow {
  code: string;
  discount_type: string;
  discount_value: string;
  channel_slug: string | null;
  min_order_amount: string;
  usage_limit: string | null;
  used_count: string;
  per_customer_limit?: string | number | null;
  starts_at?: string | null;
  ends_at?: string | null;
  applicable_category_slugs_json?: string | readonly string[] | null;
  excluded_product_slugs_json?: string | readonly string[] | null;
  eligible_group_slugs?: string | readonly string[] | null;
  is_active: boolean | string;
  created_at: string;
  updated_at: string;
}

interface PgPromotionRow {
  id: string;
  name: string;
  type: string;
  discount_type: string;
  discount_value: string;
  channel_slugs: string | readonly string[];
  eligible_group_slugs?: string | readonly string[] | null;
  exclusivity_group?: string | null;
  priority?: number | string | null;
  min_subtotal_amount: string;
  is_active: boolean | string;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
}

function parsePgBool(raw: boolean | string | null | undefined): boolean {
  return raw === true || raw === "true" || raw === "t" || raw === "1";
}

function normalizeIso(raw: string): string {
  const dt = new Date(raw);
  return Number.isNaN(dt.getTime()) ? raw : dt.toISOString();
}

function normalizeNullableIso(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  return normalizeIso(raw);
}

function parseNonNegativeBigInt(
  value: MinorUnits | number,
  fieldName: string
): MinorUnits {
  let out: bigint;
  if (typeof value === "bigint") {
    out = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new DiscountsVouchersValidationError(
        `${fieldName} must be a bigint or safe integer`
      );
    }
    out = BigInt(value);
  } else {
    throw new DiscountsVouchersValidationError(
      `${fieldName} must be a bigint or safe integer`
    );
  }
  if (out < 0n) {
    throw new DiscountsVouchersValidationError(
      `${fieldName} must be >= 0n`
    );
  }
  return out;
}

function validateDiscountType(raw: string): DiscountType {
  if (raw !== "PERCENTAGE" && raw !== "FIXED") {
    throw new DiscountsVouchersValidationError(
      `discountType must be 'PERCENTAGE' or 'FIXED', got '${String(raw)}'`
    );
  }
  return raw;
}

function validateDiscountValue(
  discountType: DiscountType,
  rawValue: MinorUnits | number
): MinorUnits {
  const value = parseNonNegativeBigInt(rawValue, "discountValue");
  if (discountType === "PERCENTAGE" && value > MAX_PERCENTAGE_BPS) {
    throw new DiscountsVouchersValidationError(
      `PERCENTAGE discountValue must be <= ${MAX_PERCENTAGE_BPS.toString()} bps (100%)`
    );
  }
  return value;
}

function normalizeVoucherCode(rawCode: string): string {
  if (typeof rawCode !== "string") {
    throw new DiscountsVouchersValidationError("Voucher code must be a string");
  }
  const normalized = rawCode.trim().toUpperCase();
  if (!VOUCHER_CODE_REGEX.test(normalized)) {
    throw new DiscountsVouchersValidationError(
      `Voucher code '${normalized}' must match ${VOUCHER_CODE_REGEX.source}`
    );
  }
  return normalized;
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 50;
  return Math.max(1, Math.min(500, Math.trunc(limit)));
}

function normalizeOptionalTimestamp(
  raw: string | Date | null | undefined,
  fieldName: string
): string | null {
  if (raw === undefined || raw === null) return null;
  const dt = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(dt.getTime())) {
    throw new DiscountsVouchersValidationError(
      `${fieldName} must be a valid timestamp`
    );
  }
  return dt.toISOString();
}

function parseChannelSlugsJson(raw: string | readonly string[] | null | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function mapVoucherRow(row: PgVoucherRow): VoucherRecord {
  return {
    code: row.code,
    discountType: validateDiscountType(row.discount_type),
    discountValue: BigInt(row.discount_value),
    channelSlug: row.channel_slug ?? null,
    minOrderAmount: BigInt(row.min_order_amount),
    usageLimit:
      row.usage_limit === null || row.usage_limit === undefined
        ? null
        : Number(row.usage_limit),
    usedCount: Number(row.used_count),
    perCustomerLimit:
      row.per_customer_limit === null || row.per_customer_limit === undefined
        ? null
        : Number(row.per_customer_limit),
    startsAt: normalizeNullableIso(row.starts_at),
    endsAt: normalizeNullableIso(row.ends_at),
    applicableCategorySlugs: parseChannelSlugsJson(row.applicable_category_slugs_json),
    excludedProductSlugs: parseChannelSlugsJson(row.excluded_product_slugs_json),
    eligibleGroupSlugs: parseChannelSlugsJson(row.eligible_group_slugs).map((s) => s.toLowerCase()),
    isActive: parsePgBool(row.is_active),
    createdAt: normalizeIso(row.created_at),
    updatedAt: normalizeIso(row.updated_at),
  };
}

function mapPromotionRow(row: PgPromotionRow): PromotionRecord {
  return {
    id: row.id,
    name: row.name,
    type: row.type === "CATALOGUE" ? "CATALOGUE" : "ORDER",
    discountType: validateDiscountType(row.discount_type),
    discountValue: BigInt(row.discount_value),
    channelSlugs: parseChannelSlugsJson(row.channel_slugs),
    eligibleGroupSlugs: parseChannelSlugsJson(row.eligible_group_slugs).map((s) => s.toLowerCase()),
    exclusivityGroup: row.exclusivity_group ? String(row.exclusivity_group).trim() || null : null,
    priority:
      row.priority === null || row.priority === undefined
        ? 0
        : Number(row.priority),
    minSubtotalAmount: BigInt(row.min_subtotal_amount),
    isActive: parsePgBool(row.is_active),
    startsAt: normalizeNullableIso(row.starts_at),
    endsAt: normalizeNullableIso(row.ends_at),
    createdAt: normalizeIso(row.created_at),
    updatedAt: normalizeIso(row.updated_at),
  };
}

export class PgDiscountsAndVouchersService {
  private readonly pgPool: PgPoolLike;

  constructor(pgPool: PgPoolLike) {
    this.pgPool = pgPool;
  }

  private getQueryable(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pgPool;
  }

  private async runInTx<T>(
    tx: PgTxClient | undefined,
    callback: (client: PgTxClient) => Promise<T>
  ): Promise<T> {
    return tx
      ? tx.withTransaction(callback)
      : this.pgPool.withTransaction(callback);
  }

  async listVouchers(
    limit: number = 50,
    tx?: PgTxClient
  ): Promise<VoucherRecord[]> {
    const q = this.getQueryable(tx);
    const safeLimit = clampLimit(limit);
    const res = await q.query<PgVoucherRow>(
      `SELECT code, discount_type, discount_value, channel_slug,
              min_order_amount, usage_limit, used_count,
              per_customer_limit, starts_at, ends_at,
              applicable_category_slugs_json, excluded_product_slugs_json,
              eligible_group_slugs, is_active, created_at, updated_at
       FROM vouchers
       ORDER BY created_at DESC, code ASC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map(mapVoucherRow);
  }

  async getVoucher(
    code: string,
    tx?: PgTxClient
  ): Promise<VoucherRecord | null> {
    if (typeof code !== "string") return null;
    const normalized = code.trim().toUpperCase();
    if (!VOUCHER_CODE_REGEX.test(normalized)) {
      return null;
    }
    const q = this.getQueryable(tx);
    const res = await q.query<PgVoucherRow>(
      `SELECT code, discount_type, discount_value, channel_slug,
              min_order_amount, usage_limit, used_count,
              per_customer_limit, starts_at, ends_at,
              applicable_category_slugs_json, excluded_product_slugs_json,
              eligible_group_slugs, is_active, created_at, updated_at
       FROM vouchers
       WHERE code = $1`,
      [normalized]
    );
    const row = res.rows[0];
    return row ? mapVoucherRow(row) : null;
  }

  async upsertVoucher(
    input: UpsertVoucherInput,
    tx?: PgTxClient
  ): Promise<VoucherRecord> {
    const code = normalizeVoucherCode(input.code);
    const discountType = validateDiscountType(input.discountType);
    const discountValue = validateDiscountValue(
      discountType,
      input.discountValue
    );

    const channelSlug =
      input.channelSlug === undefined || input.channelSlug === null
        ? null
        : input.channelSlug.trim() || null;

    const minOrderAmount =
      input.minOrderAmount === undefined
        ? 0n
        : parseNonNegativeBigInt(input.minOrderAmount, "minOrderAmount");

    let usageLimit: number | null = null;
    if (input.usageLimit !== undefined && input.usageLimit !== null) {
      if (
        typeof input.usageLimit !== "number" ||
        !Number.isInteger(input.usageLimit) ||
        input.usageLimit < 1
      ) {
        throw new DiscountsVouchersValidationError(
          "usageLimit must be null or an integer >= 1"
        );
      }
      usageLimit = input.usageLimit;
    }

    let perCustomerLimit: number | null = null;
    if (input.perCustomerLimit !== undefined && input.perCustomerLimit !== null) {
      if (
        typeof input.perCustomerLimit !== "number" ||
        !Number.isInteger(input.perCustomerLimit) ||
        input.perCustomerLimit < 1
      ) {
        throw new DiscountsVouchersValidationError(
          "perCustomerLimit must be null or an integer >= 1"
        );
      }
      perCustomerLimit = input.perCustomerLimit;
    }

    const startsAt = normalizeOptionalTimestamp(input.startsAt, "startsAt");
    const endsAt = normalizeOptionalTimestamp(input.endsAt, "endsAt");
    if (startsAt !== null && endsAt !== null && Date.parse(endsAt) < Date.parse(startsAt)) {
      throw new DiscountsVouchersValidationError(
        "Voucher endsAt must not be earlier than startsAt"
      );
    }

    const applicableCategorySlugs = Array.from(
      new Set(
        (input.applicableCategorySlugs ?? [])
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    );
    const excludedProductSlugs = Array.from(
      new Set(
        (input.excludedProductSlugs ?? [])
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    );

    const isActive = input.isActive === undefined ? true : input.isActive;
    if (typeof isActive !== "boolean") {
      throw new DiscountsVouchersValidationError("isActive must be a boolean");
    }

    const eligibleGroupSlugs = [
      ...new Set(
        (input.eligibleGroupSlugs ?? [])
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      ),
    ];

    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const res = await q.query<PgVoucherRow>(
        `INSERT INTO vouchers (
          code, discount_type, discount_value, channel_slug,
          min_order_amount, usage_limit, used_count,
          per_customer_limit, starts_at, ends_at,
          applicable_category_slugs_json, excluded_product_slugs_json,
          eligible_group_slugs, is_active, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4,
          $5, $6, 0,
          $7, $8::timestamptz, $9::timestamptz,
          $10::jsonb, $11::jsonb,
          $12::jsonb, $13, $14::timestamptz, $14::timestamptz
        )
        ON CONFLICT (code) DO UPDATE
        SET discount_type = EXCLUDED.discount_type,
            discount_value = EXCLUDED.discount_value,
            channel_slug = EXCLUDED.channel_slug,
            min_order_amount = EXCLUDED.min_order_amount,
            usage_limit = EXCLUDED.usage_limit,
            per_customer_limit = EXCLUDED.per_customer_limit,
            starts_at = EXCLUDED.starts_at,
            ends_at = EXCLUDED.ends_at,
            applicable_category_slugs_json = EXCLUDED.applicable_category_slugs_json,
            excluded_product_slugs_json = EXCLUDED.excluded_product_slugs_json,
            eligible_group_slugs = EXCLUDED.eligible_group_slugs,
            is_active = EXCLUDED.is_active,
            updated_at = EXCLUDED.updated_at
        RETURNING code, discount_type, discount_value, channel_slug,
                  min_order_amount, usage_limit, used_count,
                  per_customer_limit, starts_at, ends_at,
                  applicable_category_slugs_json, excluded_product_slugs_json,
                  eligible_group_slugs, is_active, created_at, updated_at`,
        [
          code,
          discountType,
          discountValue.toString(),
          channelSlug,
          minOrderAmount.toString(),
          usageLimit,
          perCustomerLimit,
          startsAt,
          endsAt,
          JSON.stringify(applicableCategorySlugs),
          JSON.stringify(excludedProductSlugs),
          JSON.stringify(eligibleGroupSlugs),
          isActive,
          nowIso,
        ]
      );
      return mapVoucherRow(res.rows[0]!);
    });
  }

  async toggleVoucher(code: string, tx?: PgTxClient): Promise<VoucherRecord> {
    const normalized = normalizeVoucherCode(code);
    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const res = await q.query<PgVoucherRow>(
        `UPDATE vouchers
         SET is_active = NOT is_active,
             updated_at = $2::timestamptz
         WHERE code = $1
         RETURNING code, discount_type, discount_value, channel_slug,
                   min_order_amount, usage_limit, used_count,
                   per_customer_limit, starts_at, ends_at,
                   applicable_category_slugs_json, excluded_product_slugs_json,
                   eligible_group_slugs, is_active, created_at, updated_at`,
        [normalized, nowIso]
      );
      const row = res.rows[0];
      if (!row) {
        throw new VoucherNotFoundError(normalized);
      }
      return mapVoucherRow(row);
    });
  }

  async resolveActiveVoucherForCart(
    input: ResolveVoucherForCartInput,
    tx?: PgTxClient
  ): Promise<ResolveVoucherForCartResult> {
    if (typeof input.code !== "string") {
      return { valid: false, reason: "INVALID_CODE" };
    }
    const normalized = input.code.trim().toUpperCase();
    if (!VOUCHER_CODE_REGEX.test(normalized)) {
      return { valid: false, reason: "INVALID_CODE" };
    }

    const voucher = await this.getVoucher(normalized, tx);
    if (!voucher) {
      return { valid: false, reason: "NOT_FOUND" };
    }

    if (!voucher.isActive) {
      return { valid: false, reason: "INACTIVE", voucher };
    }

    const nowMs = Date.parse(input.nowIso ?? new Date().toISOString());
    if (voucher.startsAt && Date.parse(voucher.startsAt) > nowMs) {
      return { valid: false, reason: "NOT_STARTED", voucher };
    }
    if (voucher.endsAt && Date.parse(voucher.endsAt) < nowMs) {
      return { valid: false, reason: "EXPIRED", voucher };
    }

    if (voucher.channelSlug && voucher.channelSlug !== input.channelSlug) {
      return { valid: false, reason: "CHANNEL_MISMATCH", voucher };
    }

    if (voucher.eligibleGroupSlugs.length > 0) {
      const custGroups = new Set(
        (input.customerGroupSlugs ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)
      );
      const matched = voucher.eligibleGroupSlugs.some((slug) => custGroups.has(slug));
      if (!matched) {
        return { valid: false, reason: "CUSTOMER_GROUP_NOT_ELIGIBLE", voucher };
      }
    }

    if (
      voucher.applicableCategorySlugs.length > 0 &&
      input.cartCategorySlugs !== undefined
    ) {
      const allowedSet = new Set(voucher.applicableCategorySlugs.map((s) => s.toLowerCase()));
      const hasMatch = input.cartCategorySlugs.some((slug) =>
        allowedSet.has(slug.trim().toLowerCase())
      );
      if (!hasMatch) {
        return { valid: false, reason: "CATEGORY_NOT_ELIGIBLE", voucher };
      }
    }

    if (
      voucher.excludedProductSlugs.length > 0 &&
      input.cartProductSlugs !== undefined &&
      input.cartProductSlugs.length > 0
    ) {
      const excludedSet = new Set(voucher.excludedProductSlugs.map((s) => s.toLowerCase()));
      const hasEligibleProduct = input.cartProductSlugs.some(
        (slug) => !excludedSet.has(slug.trim().toLowerCase())
      );
      if (!hasEligibleProduct) {
        return { valid: false, reason: "CATEGORY_NOT_ELIGIBLE", voucher };
      }
    }

    if (
      typeof input.subtotalNetAmount !== "bigint" ||
      input.subtotalNetAmount < voucher.minOrderAmount
    ) {
      return { valid: false, reason: "MIN_ORDER_NOT_MET", voucher };
    }

    if (voucher.usageLimit !== null && voucher.usedCount >= voucher.usageLimit) {
      return { valid: false, reason: "USAGE_LIMIT_REACHED", voucher };
    }

    if (voucher.perCustomerLimit !== null) {
      const redeemerKey = buildVoucherRedeemerKey({
        customerId: input.customerId,
        guestEmail: input.guestEmail,
      });
      if (redeemerKey) {
        const q = this.getQueryable(tx);
        const usedByCustomerRes = await q.query<{ cnt: string | number }>(
          `SELECT COUNT(*) AS cnt
           FROM voucher_redemptions
           WHERE voucher_code = $1 AND redeemer_key = $2 AND status = 'CONSUMED'`,
          [voucher.code, redeemerKey]
        );
        const priorUsed = Number(usedByCustomerRes.rows[0]?.cnt ?? 0);
        if (priorUsed >= voucher.perCustomerLimit) {
          return { valid: false, reason: "PER_CUSTOMER_LIMIT_REACHED", voucher };
        }
      }
    }

    const value: DiscountValue =
      voucher.discountType === "PERCENTAGE"
        ? { type: "PERCENTAGE", bps: Number(voucher.discountValue) as Bps }
        : { type: "FIXED", amount: voucher.discountValue };

    const discountRecord: DiscountRecord = {
      discountId: `voucher:${voucher.code}`,
      name: `Voucher ${voucher.code}`,
      kind: "ORDER_VOUCHER",
      value,
    };

    return {
      valid: true,
      voucher,
      discountRecord,
    };
  }

  /**
   * Concurrency-safe atomic voucher consumption enforcing global `usage_limit`,
   * active validity window (`starts_at` / `ends_at`), and `per_customer_limit`
   * via row-level `FOR UPDATE` locking on the voucher row + `voucher_redemptions`.
   */
  async consumeVoucherUsage(
    code: string,
    tx?: PgTxClient,
    options?: ConsumeVoucherOptions
  ): Promise<boolean> {
    const normalized = normalizeVoucherCode(code);
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    return await this.runInTx(tx, async (q) => {
      const lockRes = await q.query<PgVoucherRow>(
        `SELECT code, discount_type, discount_value, channel_slug,
                min_order_amount, usage_limit, used_count,
                per_customer_limit, starts_at, ends_at,
                applicable_category_slugs_json, excluded_product_slugs_json,
                is_active, created_at, updated_at
         FROM vouchers
         WHERE code = $1
         FOR UPDATE`,
        [normalized]
      );
      const row = lockRes.rows[0];
      if (!row) return false;
      const voucher = mapVoucherRow(row);
      if (!voucher.isActive) return false;
      if (voucher.startsAt && Date.parse(voucher.startsAt) > nowMs) return false;
      if (voucher.endsAt && Date.parse(voucher.endsAt) < nowMs) return false;
      if (voucher.usageLimit !== null && voucher.usedCount >= voucher.usageLimit) {
        return false;
      }

      const redeemerKey = buildVoucherRedeemerKey({
        customerId: options?.customerId,
        guestEmail: options?.guestEmail,
      });

      if (options?.checkoutId) {
        const existingRedemption = await q.query<{ id: string; status: string }>(
          `SELECT id, status FROM voucher_redemptions
           WHERE voucher_code = $1 AND checkout_id = $2`,
          [normalized, options.checkoutId]
        );
        if (existingRedemption.rows[0]?.status === "CONSUMED") {
          return true;
        }
      }

      if (voucher.perCustomerLimit !== null) {
        if (!redeemerKey) return false;
        const countRes = await q.query<{ cnt: string | number }>(
          `SELECT COUNT(*) AS cnt
           FROM voucher_redemptions
           WHERE voucher_code = $1 AND redeemer_key = $2 AND status = 'CONSUMED'`,
          [normalized, redeemerKey]
        );
        if (Number(countRes.rows[0]?.cnt ?? 0) >= voucher.perCustomerLimit) {
          return false;
        }
      }

      const upd = await q.query<PgVoucherRow>(
        `UPDATE vouchers
         SET used_count = used_count + 1,
             updated_at = $2::timestamptz
         WHERE code = $1
           AND is_active = true
           AND (usage_limit IS NULL OR used_count < usage_limit)
         RETURNING code`,
        [normalized, nowIso]
      );
      if (upd.rows.length === 0) return false;

      if (redeemerKey || options?.checkoutId) {
        const checkoutRef = options?.checkoutId ?? `chk_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const effectiveRedeemer = redeemerKey ?? `anon:${checkoutRef}`;
        const redemptionId = `vred_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        await q.query(
          `INSERT INTO voucher_redemptions (
             id, voucher_code, redeemer_key, customer_id, guest_email,
             checkout_id, order_id, status, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'CONSUMED', $8::timestamptz, $8::timestamptz)
           ON CONFLICT (voucher_code, checkout_id) DO UPDATE SET
             status = 'CONSUMED',
             order_id = COALESCE(EXCLUDED.order_id, voucher_redemptions.order_id),
             updated_at = EXCLUDED.updated_at`,
          [
            redemptionId,
            normalized,
            effectiveRedeemer,
            options?.customerId ?? null,
            options?.guestEmail ? options.guestEmail.trim().toLowerCase() : null,
            checkoutRef,
            options?.orderId ?? null,
            nowIso,
          ]
        );
      }

      return true;
    });
  }

  async releaseVoucherUsage(
    code: string,
    tx?: PgTxClient,
    options?: { readonly checkoutId?: string }
  ): Promise<boolean> {
    const normalized = normalizeVoucherCode(code);
    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      if (options?.checkoutId) {
        const rel = await q.query<{ id: string }>(
          `UPDATE voucher_redemptions
           SET status = 'RELEASED', updated_at = $1::timestamptz
           WHERE voucher_code = $2 AND checkout_id = $3 AND status = 'CONSUMED'
           RETURNING id`,
          [nowIso, normalized, options.checkoutId]
        );
        if (rel.rows.length === 0) {
          // Fallback: if no redemption row existed (legacy), still decrement counter below
        }
      }
      const res = await q.query<PgVoucherRow>(
        `UPDATE vouchers
         SET used_count = used_count - 1,
             updated_at = $2::timestamptz
         WHERE code = $1
           AND used_count > 0
         RETURNING code`,
        [normalized, nowIso]
      );
      return res.rows.length > 0;
    });
  }

  async listVoucherRedemptions(
    options?: { readonly voucherCode?: string; readonly limit?: number },
    tx?: PgTxClient
  ): Promise<readonly VoucherRedemptionRecord[]> {
    const q = this.getQueryable(tx);
    const safeLimit = clampLimit(options?.limit ?? 50);
    const res = options?.voucherCode
      ? await q.query<Record<string, unknown>>(
          `SELECT * FROM voucher_redemptions
           WHERE voucher_code = $1
           ORDER BY created_at DESC
           LIMIT $2`,
          [normalizeVoucherCode(options.voucherCode), safeLimit]
        )
      : await q.query<Record<string, unknown>>(
          `SELECT * FROM voucher_redemptions
           ORDER BY created_at DESC
           LIMIT $1`,
          [safeLimit]
        );
    return res.rows.map((r) => ({
      id: String(r["id"]),
      voucherCode: String(r["voucher_code"]),
      redeemerKey: String(r["redeemer_key"]),
      customerId: r["customer_id"] ? String(r["customer_id"]) : null,
      guestEmail: r["guest_email"] ? String(r["guest_email"]) : null,
      checkoutId: String(r["checkout_id"]),
      orderId: r["order_id"] ? String(r["order_id"]) : null,
      status: String(r["status"]) === "RELEASED" ? "RELEASED" : "CONSUMED",
      createdAt: normalizeIso(String(r["created_at"])),
      updatedAt: normalizeIso(String(r["updated_at"])),
    }));
  }

  async listPromotions(
    limit: number = 50,
    tx?: PgTxClient
  ): Promise<PromotionRecord[]> {
    const q = this.getQueryable(tx);
    const safeLimit = clampLimit(limit);
    const res = await q.query<PgPromotionRow>(
      `SELECT id, name, type, discount_type, discount_value,
              channel_slugs, eligible_group_slugs, exclusivity_group, priority,
              min_subtotal_amount, is_active,
              starts_at, ends_at, created_at, updated_at
       FROM promotions
       ORDER BY priority DESC, created_at DESC, id ASC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map(mapPromotionRow);
  }

  /**
   * Lists currently active promotions eligible for `channelSlug` at `nowIso`.
   * Empty `channelSlugs` means the promotion applies globally to all channels.
   */
  async listActivePromotionsForChannel(
    channelSlug: string,
    nowIso = new Date().toISOString(),
    tx?: PgTxClient,
    options?: { readonly customerGroupSlugs?: readonly string[] }
  ): Promise<PromotionRecord[]> {
    const all = await this.listPromotions(200, tx);
    const nowMs = Date.parse(nowIso);
    const normalizedChannel = channelSlug.trim();
    const customerGroups = new Set(
      (options?.customerGroupSlugs ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)
    );
    const eligible = all.filter((promo) => {
      if (!promo.isActive) return false;
      if (promo.startsAt && Date.parse(promo.startsAt) > nowMs) return false;
      if (promo.endsAt && Date.parse(promo.endsAt) < nowMs) return false;
      if (promo.channelSlugs.length > 0 && !promo.channelSlugs.includes(normalizedChannel)) {
        return false;
      }
      if (promo.eligibleGroupSlugs.length > 0) {
        const groupMatched = promo.eligibleGroupSlugs.some((slug) =>
          customerGroups.has(slug.toLowerCase())
        );
        if (!groupMatched) return false;
      }
      return true;
    });

    // Resolve exclusivity groups so promotions sharing the same `exclusivityGroup`
    // (e.g., `vip-tier-discount` with Gold 10% vs Diamond 30%) NEVER stack.
    // Winner is chosen deterministically: highest `priority`, then highest `discountValue`,
    // then lexicographic `id`.
    const winners = new Map<string, PromotionRecord>();
    const standalone: PromotionRecord[] = [];
    for (const promo of eligible) {
      if (!promo.exclusivityGroup) {
        standalone.push(promo);
        continue;
      }
      const key = `${promo.type}:${promo.exclusivityGroup}`;
      const existing = winners.get(key);
      if (!existing) {
        winners.set(key, promo);
        continue;
      }
      const better =
        promo.priority > existing.priority ||
        (promo.priority === existing.priority &&
          promo.discountType === existing.discountType &&
          promo.discountValue > existing.discountValue) ||
        (promo.priority === existing.priority &&
          promo.discountType === existing.discountType &&
          promo.discountValue === existing.discountValue &&
          promo.id.localeCompare(existing.id) < 0);
      if (better) {
        winners.set(key, promo);
      }
    }
    return [...standalone, ...winners.values()];
  }

  /**
   * Converts persisted active `CATALOGUE` and `ORDER` promotions into kernel-compatible
   * candidate line/order discount records for Rust `calculateCart()`.
   */
  buildKernelDiscountsFromPromotions(
    promotions: readonly PromotionRecord[],
    subtotalNetAmount: MinorUnits
  ): {
    readonly candidateLineDiscounts: readonly CandidateLineDiscount[];
    readonly candidateOrderDiscounts: readonly CandidateOrderDiscount[];
    readonly eligiblePromotionIds: readonly string[];
  } {
    const candidateLineDiscounts: CandidateLineDiscount[] = [];
    const candidateOrderDiscounts: CandidateOrderDiscount[] = [];
    const eligiblePromotionIds: string[] = [];

    for (const promo of promotions) {
      const value: DiscountValue =
        promo.discountType === "PERCENTAGE"
          ? { type: "PERCENTAGE", bps: Number(promo.discountValue) as Bps }
          : { type: "FIXED", amount: promo.discountValue };

      if (promo.type === "CATALOGUE") {
        candidateLineDiscounts.push({
          discountId: `promo:${promo.id}`,
          name: promo.name,
          kind: "CATALOGUE_PROMOTION",
          value,
        });
        eligiblePromotionIds.push(promo.id);
      } else if (promo.type === "ORDER" && subtotalNetAmount >= promo.minSubtotalAmount) {
        candidateOrderDiscounts.push({
          discountId: `promo:${promo.id}`,
          name: promo.name,
          kind: "ORDER_PROMOTION",
          value,
        });
        eligiblePromotionIds.push(promo.id);
      }
    }

    return {
      candidateLineDiscounts,
      candidateOrderDiscounts,
      eligiblePromotionIds,
    };
  }

  async upsertPromotion(
    input: UpsertPromotionInput,
    tx?: PgTxClient
  ): Promise<PromotionRecord> {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) {
      throw new DiscountsVouchersValidationError("Promotion id must not be empty");
    }

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      throw new DiscountsVouchersValidationError(
        "Promotion name must not be empty"
      );
    }

    if (input.type !== "CATALOGUE" && input.type !== "ORDER") {
      throw new DiscountsVouchersValidationError(
        `Promotion type must be 'CATALOGUE' or 'ORDER', got '${String(input.type)}'`
      );
    }

    const discountType = validateDiscountType(input.discountType);
    const discountValue = validateDiscountValue(
      discountType,
      input.discountValue
    );

    const channelSlugs = (input.channelSlugs ?? [])
      .map((s) => s.trim())
      .filter(Boolean);

    const eligibleGroupSlugs = [
      ...new Set(
        (input.eligibleGroupSlugs ?? [])
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      ),
    ];
    const exclusivityGroup = input.exclusivityGroup?.trim() || null;
    const priority =
      input.priority === undefined || !Number.isFinite(input.priority)
        ? 0
        : Math.trunc(input.priority);

    const minSubtotalAmount =
      input.minSubtotalAmount === undefined
        ? 0n
        : parseNonNegativeBigInt(input.minSubtotalAmount, "minSubtotalAmount");

    const isActive = input.isActive === undefined ? true : input.isActive;
    if (typeof isActive !== "boolean") {
      throw new DiscountsVouchersValidationError("isActive must be a boolean");
    }

    const startsAt = normalizeOptionalTimestamp(input.startsAt, "startsAt");
    const endsAt = normalizeOptionalTimestamp(input.endsAt, "endsAt");
    if (
      startsAt !== null &&
      endsAt !== null &&
      Date.parse(endsAt) < Date.parse(startsAt)
    ) {
      throw new DiscountsVouchersValidationError(
        "Promotion endsAt must not be earlier than startsAt"
      );
    }

    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const res = await q.query<PgPromotionRow>(
        `INSERT INTO promotions (
          id, name, type, discount_type, discount_value,
          channel_slugs, eligible_group_slugs, exclusivity_group, priority,
          min_subtotal_amount, is_active,
          starts_at, ends_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz, $14::timestamptz, $14::timestamptz)
        ON CONFLICT (id) DO UPDATE
        SET name = EXCLUDED.name,
            type = EXCLUDED.type,
            discount_type = EXCLUDED.discount_type,
            discount_value = EXCLUDED.discount_value,
            channel_slugs = EXCLUDED.channel_slugs,
            eligible_group_slugs = EXCLUDED.eligible_group_slugs,
            exclusivity_group = EXCLUDED.exclusivity_group,
            priority = EXCLUDED.priority,
            min_subtotal_amount = EXCLUDED.min_subtotal_amount,
            is_active = EXCLUDED.is_active,
            starts_at = EXCLUDED.starts_at,
            ends_at = EXCLUDED.ends_at,
            updated_at = EXCLUDED.updated_at
        RETURNING id, name, type, discount_type, discount_value,
                  channel_slugs, eligible_group_slugs, exclusivity_group, priority,
                  min_subtotal_amount, is_active,
                  starts_at, ends_at, created_at, updated_at`,
        [
          id,
          name,
          input.type,
          discountType,
          discountValue.toString(),
          JSON.stringify(channelSlugs),
          JSON.stringify(eligibleGroupSlugs),
          exclusivityGroup,
          priority,
          minSubtotalAmount.toString(),
          isActive,
          startsAt,
          endsAt,
          nowIso,
        ]
      );
      return mapPromotionRow(res.rows[0]!);
    });
  }

  async togglePromotion(id: string, tx?: PgTxClient): Promise<PromotionRecord> {
    const cleanId = id.trim();
    if (!cleanId) {
      throw new DiscountsVouchersValidationError("Promotion id must not be empty");
    }
    const nowIso = new Date().toISOString();
    return await this.runInTx(tx, async (q) => {
      const res = await q.query<PgPromotionRow>(
        `UPDATE promotions
         SET is_active = NOT is_active,
             updated_at = $2::timestamptz
         WHERE id = $1
         RETURNING id, name, type, discount_type, discount_value,
                   channel_slugs, eligible_group_slugs, exclusivity_group, priority,
                   min_subtotal_amount, is_active,
                   starts_at, ends_at, created_at, updated_at`,
        [cleanId, nowIso]
      );
      const row = res.rows[0];
      if (!row) {
        throw new DiscountsVouchersValidationError(`Promotion '${cleanId}' not found`);
      }
      return mapPromotionRow(row);
    });
  }
}
