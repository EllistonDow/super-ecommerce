/**
 * Zero-Dependency B2C Recurring Subscriptions, Auto-Replenishment & Dunning Engine
 * (`packages/core/src/subscriptions.ts`).
 *
 * Capabilities:
 * - Subscribe & Save recurring billing intervals (`WEEK` | `MONTH`, count 1..12) with
 *   exact zero-float `BigInt` half-up discount arithmetic (`discountBps`).
 * - Full self-service lifecycle: `ACTIVE`, `PAUSED`, `PAST_DUE`, `CANCELLED`, plus
 *   one-click `skipNextCycle` (advances schedule and records `SKIPPED` audit cycle).
 * - Multi-worker safe `processDueRenewals` using `SELECT ... FOR UPDATE SKIP LOCKED`
 *   in PostgreSQL:
 *   - Captures payment via `PaymentGatewayStrategy`, creates a real `OrderRecord` + balanced
 *     `PgDoubleEntryLedgerService` journal + automatic VIP `PgLoyaltyProgramService` earn,
 *     and emits `subscription.renewed.v1` Outbox event.
 *   - On payment decline, increments `failed_renewal_attempts`, transitions `PAST_DUE` with
 *     24h * attempt backoff (or `CANCELLED` once `max_dunning_attempts` reached), and emits
 *     `subscription.dunning_failed.v1` Outbox email notification.
 */

import { randomUUID } from "node:crypto";
import type { MinorUnits } from "@super-ecommerce/kernel";
import type { PgPoolLike, PgQueryable, PgTxClient } from "@super-ecommerce/db";
import type {
  OrderAddressSnapshot,
  OrderRecord,
  PaymentGatewayStrategy,
} from "./complete-checkout-workflow.ts";
import {
  generateHumanReadableOrderNumber,
  type PgOrdersRepository,
} from "./orders-repository.ts";
import type { PgDoubleEntryLedgerService } from "./double-entry-ledger.ts";
import type { OutboxStoreLike } from "./outbox-service.ts";
import {
  computeOrderLoyaltyBasePoints,
  type PgLoyaltyProgramService,
} from "./fx-carrier-loyalty.ts";

export type SubscriptionIntervalUnit = "WEEK" | "MONTH";
export type SubscriptionStatus = "ACTIVE" | "PAUSED" | "PAST_DUE" | "CANCELLED";

export class SubscriptionError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422;

  constructor(status: SubscriptionError["status"], message: string) {
    super(message);
    this.name = "SubscriptionError";
    this.status = status;
  }
}

export interface CustomerSubscriptionRecord {
  readonly subscriptionId: string;
  readonly customerId: string;
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly variantId: string;
  readonly sku: string;
  readonly productTitle: string;
  readonly quantity: number;
  readonly unitPriceMinor: MinorUnits;
  readonly discountBps: number;
  readonly cycleGrossMinor: MinorUnits;
  readonly intervalUnit: SubscriptionIntervalUnit;
  readonly intervalCount: number;
  readonly status: SubscriptionStatus;
  readonly paymentMethodToken: string | null;
  readonly shippingAddress: OrderAddressSnapshot | null;
  readonly nextBillingAt: string;
  readonly lastBilledAt: string | null;
  readonly failedRenewalAttempts: number;
  readonly maxDunningAttempts: number;
  readonly locale: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubscriptionBillingCycleRecord {
  readonly cycleId: string;
  readonly subscriptionId: string;
  readonly idempotencyKey: string;
  readonly scheduledFor: string;
  readonly status: "SUCCEEDED" | "FAILED_DUNNING" | "SKIPPED";
  readonly billedGrossMinor: MinorUnits;
  readonly orderId: string | null;
  readonly paymentTransactionId: string | null;
  readonly errorMessage: string | null;
  readonly attemptNumber: number;
  readonly createdAt: string;
}

export interface SubscriptionRenewalSweepResult {
  readonly scannedCount: number;
  readonly renewedCount: number;
  readonly dunningRetryCount: number;
  readonly cancelledAfterDunningCount: number;
  readonly orderIds: readonly string[];
}

export function computeSubscriptionCycleGrossMinor(
  unitPriceMinor: MinorUnits,
  quantity: number,
  discountBps = 0
): MinorUnits {
  const unit = BigInt(unitPriceMinor);
  const qty = BigInt(Math.max(1, Math.trunc(quantity)));
  const bps = BigInt(Math.max(0, Math.min(9_000, Math.trunc(discountBps))));
  const gross = unit * qty;
  if (bps === 0n) return gross;
  const discount = (gross * bps + 5_000n) / 10_000n;
  return gross - discount;
}

export function advanceSubscriptionDate(
  fromIso: string,
  intervalUnit: SubscriptionIntervalUnit,
  intervalCount: number
): string {
  const d = new Date(fromIso);
  const count = Math.max(1, Math.min(12, Math.trunc(intervalCount)));
  if (intervalUnit === "WEEK") {
    return new Date(d.getTime() + count * 7 * 86_400_000).toISOString();
  }
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + count;
  const day = d.getUTCDate();
  const candidate = new Date(
    Date.UTC(year, month, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
  );
  const lastDayOfMonth = new Date(
    Date.UTC(candidate.getUTCFullYear(), candidate.getUTCMonth() + 1, 0)
  ).getUTCDate();
  candidate.setUTCDate(Math.min(day, lastDayOfMonth));
  return candidate.toISOString();
}

function parseJsonField<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object") return raw as T;
  return null;
}

function mapSubscriptionRow(r: Record<string, unknown>): CustomerSubscriptionRecord {
  const unitPriceMinor = BigInt(String(r["unit_price_minor"]));
  const quantity = Number(r["quantity"]);
  const discountBps = Number(r["discount_bps"] ?? 0);
  return {
    subscriptionId: String(r["subscription_id"]),
    customerId: String(r["customer_id"]),
    channelSlug: String(r["channel_slug"]),
    currencyCode: String(r["currency_code"]).trim().toUpperCase(),
    variantId: String(r["variant_id"]),
    sku: String(r["sku"]),
    productTitle: String(r["product_title"]),
    quantity,
    unitPriceMinor,
    discountBps,
    cycleGrossMinor: computeSubscriptionCycleGrossMinor(unitPriceMinor, quantity, discountBps),
    intervalUnit: String(r["interval_unit"]) === "WEEK" ? "WEEK" : "MONTH",
    intervalCount: Number(r["interval_count"] ?? 1),
    status: String(r["status"]) as SubscriptionStatus,
    paymentMethodToken: r["payment_method_token"] ? String(r["payment_method_token"]) : null,
    shippingAddress: parseJsonField<OrderAddressSnapshot>(r["shipping_address_json"]),
    nextBillingAt: new Date(String(r["next_billing_at"])).toISOString(),
    lastBilledAt: r["last_billed_at"] ? new Date(String(r["last_billed_at"])).toISOString() : null,
    failedRenewalAttempts: Number(r["failed_renewal_attempts"] ?? 0),
    maxDunningAttempts: Number(r["max_dunning_attempts"] ?? 3),
    locale: String(r["locale"] ?? "en-US"),
    createdAt: new Date(String(r["created_at"])).toISOString(),
    updatedAt: new Date(String(r["updated_at"])).toISOString(),
  };
}

function mapCycleRow(r: Record<string, unknown>): SubscriptionBillingCycleRecord {
  return {
    cycleId: String(r["cycle_id"]),
    subscriptionId: String(r["subscription_id"]),
    idempotencyKey: String(r["idempotency_key"]),
    scheduledFor: new Date(String(r["scheduled_for"])).toISOString(),
    status: String(r["status"]) as SubscriptionBillingCycleRecord["status"],
    billedGrossMinor: BigInt(String(r["billed_gross_minor"])),
    orderId: r["order_id"] ? String(r["order_id"]) : null,
    paymentTransactionId: r["payment_transaction_id"] ? String(r["payment_transaction_id"]) : null,
    errorMessage: r["error_message"] ? String(r["error_message"]) : null,
    attemptNumber: Number(r["attempt_number"] ?? 1),
    createdAt: new Date(String(r["created_at"])).toISOString(),
  };
}

export interface CreateSubscriptionInput {
  readonly customerId: string;
  readonly channelSlug: string;
  readonly currencyCode?: string;
  readonly variantId: string;
  readonly sku: string;
  readonly productTitle: string;
  readonly quantity?: number;
  readonly unitPriceMinor: bigint | number | string;
  readonly discountBps?: number;
  readonly intervalUnit?: SubscriptionIntervalUnit;
  readonly intervalCount?: number;
  readonly paymentMethodToken?: string;
  readonly shippingAddress?: OrderAddressSnapshot;
  readonly firstBillingAt?: string;
  readonly maxDunningAttempts?: number;
  readonly locale?: string;
}

export class PgSubscriptionService {
  private readonly pool: PgPoolLike;
  private readonly paymentGateway?: PaymentGatewayStrategy;
  private readonly ordersRepo?: PgOrdersRepository;
  private readonly ledger?: PgDoubleEntryLedgerService;
  private readonly loyaltyService?: PgLoyaltyProgramService;
  private readonly outbox?: OutboxStoreLike;

  constructor(deps: {
    readonly pool: PgPoolLike;
    readonly paymentGateway?: PaymentGatewayStrategy;
    readonly ordersRepo?: PgOrdersRepository;
    readonly ledger?: PgDoubleEntryLedgerService;
    readonly loyaltyService?: PgLoyaltyProgramService;
    readonly outbox?: OutboxStoreLike;
  }) {
    this.pool = deps.pool;
    this.paymentGateway = deps.paymentGateway;
    this.ordersRepo = deps.ordersRepo;
    this.ledger = deps.ledger;
    this.loyaltyService = deps.loyaltyService;
    this.outbox = deps.outbox;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  async createSubscription(
    input: CreateSubscriptionInput,
    tx?: PgTxClient
  ): Promise<CustomerSubscriptionRecord> {
    const customerId = input.customerId.trim();
    const channelSlug = input.channelSlug.trim().toLowerCase();
    const currencyCode = (input.currencyCode ?? "USD").trim().toUpperCase();
    const variantId = input.variantId.trim();
    const sku = input.sku.trim();
    const productTitle = input.productTitle.trim();
    const quantity = Math.trunc(input.quantity ?? 1);
    const unitPriceMinor =
      typeof input.unitPriceMinor === "bigint"
        ? input.unitPriceMinor
        : BigInt(String(input.unitPriceMinor).replace(/n$/, "").trim());
    const discountBps = Math.trunc(input.discountBps ?? 1_000);
    const intervalUnit: SubscriptionIntervalUnit = input.intervalUnit === "WEEK" ? "WEEK" : "MONTH";
    const intervalCount = Math.trunc(input.intervalCount ?? 1);
    const maxDunningAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxDunningAttempts ?? 3)));
    const locale = input.locale?.trim() || "en-US";

    if (!customerId || !channelSlug || !variantId || !sku || !productTitle) {
      throw new SubscriptionError(
        400,
        "customerId, channelSlug, variantId, sku, and productTitle are required"
      );
    }
    if (!/^[A-Z]{3}$/.test(currencyCode)) {
      throw new SubscriptionError(400, "currencyCode must be a 3-letter ISO-4217 code");
    }
    if (quantity < 1 || quantity > 100) {
      throw new SubscriptionError(400, "quantity must be between 1 and 100");
    }
    if (unitPriceMinor < 0n) {
      throw new SubscriptionError(400, "unitPriceMinor cannot be negative");
    }
    if (discountBps < 0 || discountBps > 9_000) {
      throw new SubscriptionError(400, "discountBps must be between 0 and 9000");
    }
    if (intervalCount < 1 || intervalCount > 12) {
      throw new SubscriptionError(400, "intervalCount must be between 1 and 12");
    }

    const nowIso = new Date().toISOString();
    const nextBillingAt = input.firstBillingAt?.trim()
      ? new Date(input.firstBillingAt.trim()).toISOString()
      : advanceSubscriptionDate(nowIso, intervalUnit, intervalCount);
    const subscriptionId = `sub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const execute = async (q: PgTxClient) => {
      const res = await q.query<Record<string, unknown>>(
        `INSERT INTO customer_subscriptions (
           subscription_id, customer_id, channel_slug, currency_code,
           variant_id, sku, product_title, quantity, unit_price_minor, discount_bps,
           interval_unit, interval_count, status, payment_method_token,
           shipping_address_json, next_billing_at, failed_renewal_attempts,
           max_dunning_attempts, locale, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9, $10,
           $11, $12, 'ACTIVE', $13,
           $14::jsonb, $15::timestamptz, 0,
           $16, $17, $18::timestamptz, $18::timestamptz
         )
         RETURNING *`,
        [
          subscriptionId,
          customerId,
          channelSlug,
          currencyCode,
          variantId,
          sku,
          productTitle,
          quantity,
          unitPriceMinor.toString(),
          discountBps,
          intervalUnit,
          intervalCount,
          input.paymentMethodToken?.trim() || "pm_card_recurring_default",
          input.shippingAddress ? JSON.stringify(input.shippingAddress) : null,
          nextBillingAt,
          maxDunningAttempts,
          locale,
          nowIso,
        ]
      );
      const record = mapSubscriptionRow(res.rows[0]!);
      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "subscription.created.v1",
            aggregateType: "Subscription",
            aggregateId: record.subscriptionId,
            channelSlug: record.channelSlug,
            payload: {
              subscriptionId: record.subscriptionId,
              customerId: record.customerId,
              sku: record.sku,
              productTitle: record.productTitle,
              intervalUnit: record.intervalUnit,
              intervalCount: record.intervalCount,
              nextBillingAt: record.nextBillingAt,
              cycleGrossMinor: record.cycleGrossMinor.toString(),
              currencyCode: record.currencyCode,
              locale: record.locale,
            },
            nowIso,
          },
          q
        );
      }
      return record;
    };

    return tx ? await execute(tx) : await this.pool.withTransaction(execute);
  }

  async listCustomerSubscriptions(
    customerId: string,
    tx?: PgTxClient
  ): Promise<readonly CustomerSubscriptionRecord[]> {
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM customer_subscriptions
       WHERE customer_id = $1
       ORDER BY created_at DESC`,
      [customerId.trim()]
    );
    return res.rows.map(mapSubscriptionRow);
  }

  async listAllSubscriptions(
    limit = 50,
    tx?: PgTxClient
  ): Promise<readonly CustomerSubscriptionRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM customer_subscriptions
       ORDER BY next_billing_at ASC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map(mapSubscriptionRow);
  }

  async listBillingCycles(params: {
    readonly subscriptionId: string;
    readonly customerId?: string;
    readonly limit?: number;
  }): Promise<readonly SubscriptionBillingCycleRecord[]> {
    if (params.customerId) {
      const ownerRes = await this.pool.query<{ customer_id: string }>(
        `SELECT customer_id FROM customer_subscriptions WHERE subscription_id = $1`,
        [params.subscriptionId.trim()]
      );
      if (!ownerRes.rows[0] || ownerRes.rows[0].customer_id !== params.customerId.trim()) {
        throw new SubscriptionError(404, "Subscription not found");
      }
    }
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(params.limit ?? 30)));
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM subscription_billing_cycles
       WHERE subscription_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [params.subscriptionId.trim(), safeLimit]
    );
    return res.rows.map(mapCycleRow);
  }

  async updateStatus(params: {
    readonly subscriptionId: string;
    readonly customerId?: string;
    readonly action: "PAUSE" | "RESUME" | "CANCEL";
  }): Promise<CustomerSubscriptionRecord> {
    const subId = params.subscriptionId.trim();
    const nowIso = new Date().toISOString();
    return await this.pool.withTransaction(async (tx) => {
      const found = await tx.query<Record<string, unknown>>(
        `SELECT * FROM customer_subscriptions WHERE subscription_id = $1 FOR UPDATE`,
        [subId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new SubscriptionError(404, `Subscription '${subId}' not found`);
      }
      if (params.customerId && String(row["customer_id"]) !== params.customerId.trim()) {
        throw new SubscriptionError(404, `Subscription '${subId}' not found`);
      }
      const current = mapSubscriptionRow(row);
      if (current.status === "CANCELLED" && params.action !== "CANCEL") {
        throw new SubscriptionError(409, "Cancelled subscriptions cannot be paused or resumed");
      }

      const nextStatus: SubscriptionStatus =
        params.action === "PAUSE"
          ? "PAUSED"
          : params.action === "RESUME"
            ? "ACTIVE"
            : "CANCELLED";

      const nextBillingAt =
        params.action === "RESUME" && Date.parse(current.nextBillingAt) <= Date.now()
          ? advanceSubscriptionDate(nowIso, current.intervalUnit, current.intervalCount)
          : current.nextBillingAt;

      const nextFailedAttempts = nextStatus === "ACTIVE" ? 0 : current.failedRenewalAttempts;
      const updated = await tx.query<Record<string, unknown>>(
        `UPDATE customer_subscriptions
         SET status = $1,
             next_billing_at = $2::timestamptz,
             failed_renewal_attempts = $3,
             updated_at = $4::timestamptz
         WHERE subscription_id = $5
         RETURNING *`,
        [nextStatus, nextBillingAt, nextFailedAttempts, nowIso, subId]
      );
      return mapSubscriptionRow(updated.rows[0]!);
    });
  }

  async skipNextCycle(params: {
    readonly subscriptionId: string;
    readonly customerId?: string;
  }): Promise<{
    readonly subscription: CustomerSubscriptionRecord;
    readonly skippedCycle: SubscriptionBillingCycleRecord;
  }> {
    const subId = params.subscriptionId.trim();
    const nowIso = new Date().toISOString();
    return await this.pool.withTransaction(async (tx) => {
      const found = await tx.query<Record<string, unknown>>(
        `SELECT * FROM customer_subscriptions WHERE subscription_id = $1 FOR UPDATE`,
        [subId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new SubscriptionError(404, `Subscription '${subId}' not found`);
      }
      if (params.customerId && String(row["customer_id"]) !== params.customerId.trim()) {
        throw new SubscriptionError(404, `Subscription '${subId}' not found`);
      }
      const current = mapSubscriptionRow(row);
      if (current.status !== "ACTIVE" && current.status !== "PAST_DUE") {
        throw new SubscriptionError(
          409,
          `Cannot skip cycle while subscription is '${current.status}'`
        );
      }

      const nextBillingAt = advanceSubscriptionDate(
        current.nextBillingAt,
        current.intervalUnit,
        current.intervalCount
      );
      const updatedRes = await tx.query<Record<string, unknown>>(
        `UPDATE customer_subscriptions
         SET next_billing_at = $1::timestamptz,
             updated_at = $2::timestamptz
         WHERE subscription_id = $3
         RETURNING *`,
        [nextBillingAt, nowIso, subId]
      );

      const cycleId = `cyc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const cycRes = await tx.query<Record<string, unknown>>(
        `INSERT INTO subscription_billing_cycles (
           cycle_id, subscription_id, idempotency_key, scheduled_for,
           status, billed_gross_minor, attempt_number, created_at
         ) VALUES ($1, $2, $3, $4::timestamptz, 'SKIPPED', 0, 0, $5::timestamptz)
         RETURNING *`,
        [
          cycleId,
          subId,
          `sub_skip:${subId}:${current.nextBillingAt}:${cycleId}`,
          current.nextBillingAt,
          nowIso,
        ]
      );

      return {
        subscription: mapSubscriptionRow(updatedRes.rows[0]!),
        skippedCycle: mapCycleRow(cycRes.rows[0]!),
      };
    });
  }

  /**
   * Processes due `ACTIVE` and `PAST_DUE` subscriptions (`next_billing_at <= nowIso`).
   * Safe for multi-replica worker execution via `FOR UPDATE SKIP LOCKED` + cycle idempotency keys.
   */
  async processDueRenewals(options?: {
    readonly nowMs?: number;
    readonly limit?: number;
    readonly paymentGateway?: PaymentGatewayStrategy;
  }): Promise<SubscriptionRenewalSweepResult> {
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 25)));
    const gateway = options?.paymentGateway ?? this.paymentGateway;

    const dueIdsRes = await this.pool.query<{ subscription_id: string }>(
      `SELECT subscription_id FROM customer_subscriptions
       WHERE status IN ('ACTIVE', 'PAST_DUE')
         AND next_billing_at <= $1::timestamptz
       ORDER BY next_billing_at ASC
       LIMIT $2`,
      [nowIso, limit]
    );

    let scannedCount = 0;
    let renewedCount = 0;
    let dunningRetryCount = 0;
    let cancelledAfterDunningCount = 0;
    const orderIds: string[] = [];

    for (const candidate of dueIdsRes.rows) {
      const outcome = await this.pool.withTransaction(async (tx) => {
        const lockedRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM customer_subscriptions
           WHERE subscription_id = $1
             AND status IN ('ACTIVE', 'PAST_DUE')
             AND next_billing_at <= $2::timestamptz
           FOR UPDATE SKIP LOCKED`,
          [candidate.subscription_id, nowIso]
        );
        if (!lockedRes.rows[0]) {
          return null;
        }
        const sub = mapSubscriptionRow(lockedRes.rows[0]);
        const attemptNumber = sub.failedRenewalAttempts + 1;
        const cycleKey = `sub_bill:${sub.subscriptionId}:${sub.nextBillingAt}:a${attemptNumber}`;

        const alreadyBilled = await tx.query<{ cycle_id: string }>(
          `SELECT cycle_id FROM subscription_billing_cycles WHERE idempotency_key = $1`,
          [cycleKey]
        );
        if (alreadyBilled.rows[0]) {
          return null;
        }

        const billedGross = sub.cycleGrossMinor;
        const checkoutId = `sub_chk_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

        let paymentTxId = `pi_sub_${checkoutId}`;
        let captureError: string | null = null;
        if (gateway && billedGross > 0n) {
          try {
            const cap = await gateway.capture({
              checkoutId,
              amount: billedGross,
              currencyCode: sub.currencyCode,
              paymentToken: sub.paymentMethodToken ?? "pm_card_recurring_default",
            });
            paymentTxId = cap.transactionId;
          } catch (err) {
            captureError = err instanceof Error ? err.message : String(err);
          }
        }

        if (captureError) {
          const exhausted = attemptNumber >= sub.maxDunningAttempts;
          const nextStatus: SubscriptionStatus = exhausted ? "CANCELLED" : "PAST_DUE";
          const nextRetryAt = exhausted
            ? sub.nextBillingAt
            : new Date(nowMs + attemptNumber * 24 * 3_600_000).toISOString();

          await tx.query(
            `UPDATE customer_subscriptions
             SET status = $1,
                 failed_renewal_attempts = $2,
                 next_billing_at = $3::timestamptz,
                 updated_at = $4::timestamptz
             WHERE subscription_id = $5`,
            [nextStatus, attemptNumber, nextRetryAt, nowIso, sub.subscriptionId]
          );

          await tx.query(
            `INSERT INTO subscription_billing_cycles (
               cycle_id, subscription_id, idempotency_key, scheduled_for,
               status, billed_gross_minor, error_message, attempt_number, created_at
             ) VALUES ($1, $2, $3, $4::timestamptz, 'FAILED_DUNNING', $5, $6, $7, $8::timestamptz)`,
            [
              `cyc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
              sub.subscriptionId,
              cycleKey,
              sub.nextBillingAt,
              billedGross.toString(),
              captureError,
              attemptNumber,
              nowIso,
            ]
          );

          if (this.outbox) {
            await this.outbox.enqueue(
              {
                eventType: "subscription.dunning_failed.v1",
                aggregateType: "Subscription",
                aggregateId: sub.subscriptionId,
                channelSlug: sub.channelSlug,
                payload: {
                  subscriptionId: sub.subscriptionId,
                  customerId: sub.customerId,
                  productTitle: sub.productTitle,
                  attemptNumber,
                  maxDunningAttempts: sub.maxDunningAttempts,
                  finalCancellation: exhausted,
                  nextRetryAt: exhausted ? null : nextRetryAt,
                  errorMessage: captureError,
                  locale: sub.locale,
                },
                nowIso,
              },
              tx
            );
          }

          return { kind: exhausted ? ("CANCELLED" as const) : ("DUNNING" as const) };
        }

        // Payment succeeded -> create real OrderRecord, double-entry journal, loyalty earn & advance schedule!
        const orderId = `ord_${checkoutId}`;
        const orderNumber = generateHumanReadableOrderNumber(sub.channelSlug, checkoutId, nowIso);
        const rawMerchandiseGross = sub.unitPriceMinor * BigInt(sub.quantity);
        const lineDiscount = rawMerchandiseGross - billedGross;

        const renewalOrder: OrderRecord = {
          orderId,
          orderNumber,
          checkoutId,
          channelSlug: sub.channelSlug,
          customerId: sub.customerId,
          locale: sub.locale,
          currencyCode: sub.currencyCode,
          shippingAddress: sub.shippingAddress ?? undefined,
          pricing: {
            currencyCode: sub.currencyCode,
            taxMode: "TAX_EXCLUSIVE",
            shippingNetAmount: 0n,
            shippingTaxAmount: 0n,
            shippingGrossAmount: 0n,
            shippingDiscountAmount: 0n,
            totalNetAmount: billedGross,
            totalTaxAmount: 0n,
            totalGrossAmount: billedGross,
            lines: [
              {
                lineId: `sub_line_1`,
                variantId: sub.sku,
                quantity: sub.quantity,
                isGift: false,
                effectiveBaseUnitPrice: sub.unitPriceMinor,
                lineLevelDiscountAmount: lineDiscount,
                allocatedOrderDiscountAmount: 0n,
                totalNetAmount: billedGross,
                totalTaxAmount: 0n,
                totalGrossAmount: billedGross,
                discounts: [],
              },
            ],
          },
          shipments: [],
          paymentStatus: "CAPTURED",
          fulfillmentStatus: "UNFULFILLED",
          paymentTransactionId: paymentTxId,
          paymentCapturedAmount: billedGross,
          createdAt: nowIso,
        };

        if (this.ordersRepo) {
          await this.ordersRepo.upsertOrder(renewalOrder, { insertOnly: true }, tx);
        }
        if (this.ledger && billedGross > 0n) {
          await this.ledger.recordOrderCaptureJournal(renewalOrder, tx);
        }
        if (this.loyaltyService && billedGross > 0n) {
          const basePts = computeOrderLoyaltyBasePoints(billedGross, sub.currencyCode);
          if (basePts > 0n) {
            await this.loyaltyService.earnPoints(
              {
                customerId: sub.customerId,
                basePoints: basePts,
                applyTierMultiplier: true,
                entryType: "EARN_ORDER",
                reason: `Subscription renewal ${orderNumber}`,
                referenceType: "SUBSCRIPTION_ORDER",
                referenceId: orderId,
                idempotencyKey: `order_earn:${orderId}`,
              },
              tx
            );
          }
        }

        const nextBillingAt = advanceSubscriptionDate(nowIso, sub.intervalUnit, sub.intervalCount);
        await tx.query(
          `UPDATE customer_subscriptions
           SET status = 'ACTIVE',
               failed_renewal_attempts = 0,
               last_billed_at = $1::timestamptz,
               next_billing_at = $2::timestamptz,
               updated_at = $1::timestamptz
           WHERE subscription_id = $3`,
          [nowIso, nextBillingAt, sub.subscriptionId]
        );

        await tx.query(
          `INSERT INTO subscription_billing_cycles (
             cycle_id, subscription_id, idempotency_key, scheduled_for,
             status, billed_gross_minor, order_id, payment_transaction_id, attempt_number, created_at
           ) VALUES ($1, $2, $3, $4::timestamptz, 'SUCCEEDED', $5, $6, $7, $8, $9::timestamptz)`,
          [
            `cyc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
            sub.subscriptionId,
            cycleKey,
            sub.nextBillingAt,
            billedGross.toString(),
            orderId,
            paymentTxId,
            attemptNumber,
            nowIso,
          ]
        );

        if (this.outbox) {
          await this.outbox.enqueue(
            {
              eventType: "subscription.renewed.v1",
              aggregateType: "Subscription",
              aggregateId: sub.subscriptionId,
              channelSlug: sub.channelSlug,
              payload: {
                subscriptionId: sub.subscriptionId,
                customerId: sub.customerId,
                orderId,
                orderNumber,
                productTitle: sub.productTitle,
                billedGrossMinor: billedGross.toString(),
                currencyCode: sub.currencyCode,
                nextBillingAt,
                locale: sub.locale,
              },
              nowIso,
            },
            tx
          );
        }

        return { kind: "RENEWED" as const, orderId };
      });

      if (!outcome) continue;
      scannedCount += 1;
      if (outcome.kind === "RENEWED") {
        renewedCount += 1;
        orderIds.push(outcome.orderId);
      } else if (outcome.kind === "DUNNING") {
        dunningRetryCount += 1;
      } else {
        cancelledAfterDunningCount += 1;
      }
    }

    return {
      scannedCount,
      renewedCount,
      dunningRetryCount,
      cancelledAfterDunningCount,
      orderIds,
    };
  }
}
