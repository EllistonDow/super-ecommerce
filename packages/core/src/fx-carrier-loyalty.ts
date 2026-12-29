/**
 * Global Multi-Currency FX Engine, Signed Carrier Tracking Webhooks & VIP Loyalty Program
 * (`packages/core/src/fx-carrier-loyalty.ts`).
 *
 * Zero external npm dependencies, strict `BigInt` minor-unit determinism, and full
 * `OfflinePgPool` + PostgreSQL 16/17 transactional parity:
 * 1. `PgFxRateService` — Stores exact micro-unit exchange rates (`1_000_000` = `1.000000`)
 *    and converts amounts across ISO-4217 0/2/3/4-decimal currencies with half-up rounding.
 * 2. `PgCarrierTrackingService` — Verifies constant-time HMAC-SHA256 carrier webhooks
 *    (`X-Super-Carrier-Signature: t=<ts>,v1=<hex>`), deduplicates `event_id`, advances
 *    `order_fulfillments.delivery_status` + `delivered_at`, and emits `fulfillment.delivered.v1`.
 * 3. `PgLoyaltyProgramService` — VIP tiers (`BRONZE` / `SILVER` / `GOLD` / `PLATINUM`),
 *    idempotent points accrual with tier multipliers, and atomic points-to-store-credit redemption.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { PgPoolLike, PgQueryable, PgTxClient } from "@super-ecommerce/db";
import type { MinorUnits } from "@super-ecommerce/kernel";
import { PgCustomersService } from "./customers-ledger.ts";
import type { PgTransactionalOutboxService } from "./outbox-service.ts";

// ============================================================================
// 1. Multi-Currency Exact BigInt FX Engine
// ============================================================================

export class FxCarrierLoyaltyError extends Error {
  readonly status: 400 | 401 | 404 | 409;

  constructor(status: FxCarrierLoyaltyError["status"], message: string) {
    super(message);
    this.name = "FxCarrierLoyaltyError";
    this.status = status;
  }
}

export interface FxRateRecord {
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly rateMicros: bigint;
  readonly source: string;
  readonly effectiveAt: string;
  readonly updatedAt: string;
}

export interface FxConversionResult {
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly originalAmountMinor: MinorUnits;
  readonly convertedAmountMinor: MinorUnits;
  readonly rateMicros: bigint;
  readonly inverseUsed: boolean;
  readonly effectiveAt: string;
}

const ZERO_DEC = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "TWD"]);
const THREE_DEC = new Set(["KWD", "BHD", "OMR", "JOD", "TND"]);
const FOUR_DEC = new Set(["CLF", "UYW"]);
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

export function isoCurrencyExponent(currencyCode: string): number {
  const code = currencyCode.trim().toUpperCase();
  if (ZERO_DEC.has(code)) return 0;
  if (THREE_DEC.has(code)) return 3;
  if (FOUR_DEC.has(code)) return 4;
  return 2;
}

/**
 * Pure zero-float BigInt minor-unit currency conversion using micro-unit FX rates
 * (`rateMicros = 1_000_000n` means `1.000000` major units of `toCurrency` per 1 major unit of `fromCurrency`).
 */
export function convertMinorUnitsByFx(params: {
  readonly amountMinor: MinorUnits;
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly rateMicros: bigint;
}): bigint {
  const amount = BigInt(params.amountMinor);
  if (params.rateMicros <= 0n) {
    throw new FxCarrierLoyaltyError(400, "rateMicros must be strictly positive");
  }
  const from = params.fromCurrency.trim().toUpperCase();
  const to = params.toCurrency.trim().toUpperCase();
  if (from === to) return amount;

  const fromExp = isoCurrencyExponent(from);
  const toExp = isoCurrencyExponent(to);
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;

  const numerator = abs * params.rateMicros * 10n ** BigInt(toExp);
  const denominator = 1_000_000n * 10n ** BigInt(fromExp);
  const rounded = (numerator + denominator / 2n) / denominator;
  return neg ? -rounded : rounded;
}

export class PgFxRateService {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  async upsertRate(
    input: {
      readonly baseCurrency: string;
      readonly quoteCurrency: string;
      readonly rateMicros: bigint | number | string;
      readonly source?: string;
      readonly effectiveAt?: string;
    },
    tx?: PgTxClient
  ): Promise<FxRateRecord> {
    const base = input.baseCurrency.trim().toUpperCase();
    const quote = input.quoteCurrency.trim().toUpperCase();
    if (!ISO_CURRENCY_RE.test(base) || !ISO_CURRENCY_RE.test(quote)) {
      throw new FxCarrierLoyaltyError(400, "baseCurrency and quoteCurrency must be 3-letter ISO-4217 codes");
    }
    if (base === quote) {
      throw new FxCarrierLoyaltyError(400, "baseCurrency and quoteCurrency must differ");
    }
    const rateMicros =
      typeof input.rateMicros === "bigint"
        ? input.rateMicros
        : BigInt(String(input.rateMicros).replace(/n$/, "").trim());
    if (rateMicros <= 0n) {
      throw new FxCarrierLoyaltyError(400, "rateMicros must be strictly positive");
    }
    const nowIso = new Date().toISOString();
    const effectiveAt = input.effectiveAt?.trim() || nowIso;
    const source = input.source?.trim() || "MANUAL";

    const res = await this.runner(tx).query<Record<string, unknown>>(
      `INSERT INTO fx_exchange_rates (
         base_currency, quote_currency, rate_micros, source, effective_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (base_currency, quote_currency) DO UPDATE SET
         rate_micros = EXCLUDED.rate_micros,
         source = EXCLUDED.source,
         effective_at = EXCLUDED.effective_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [base, quote, rateMicros.toString(), source, effectiveAt, nowIso]
    );
    const r = res.rows[0]!;
    return {
      baseCurrency: String(r["base_currency"]).trim(),
      quoteCurrency: String(r["quote_currency"]).trim(),
      rateMicros: BigInt(String(r["rate_micros"])),
      source: String(r["source"]),
      effectiveAt: String(r["effective_at"]),
      updatedAt: String(r["updated_at"]),
    };
  }

  async listRates(baseCurrency?: string, tx?: PgTxClient): Promise<readonly FxRateRecord[]> {
    const res = baseCurrency?.trim()
      ? await this.runner(tx).query<Record<string, unknown>>(
          `SELECT * FROM fx_exchange_rates WHERE base_currency = $1 ORDER BY quote_currency ASC`,
          [baseCurrency.trim().toUpperCase()]
        )
      : await this.runner(tx).query<Record<string, unknown>>(
          `SELECT * FROM fx_exchange_rates ORDER BY base_currency ASC, quote_currency ASC`
        );
    return res.rows.map((r) => ({
      baseCurrency: String(r["base_currency"]).trim(),
      quoteCurrency: String(r["quote_currency"]).trim(),
      rateMicros: BigInt(String(r["rate_micros"])),
      source: String(r["source"]),
      effectiveAt: String(r["effective_at"]),
      updatedAt: String(r["updated_at"]),
    }));
  }

  async convertAmount(
    params: {
      readonly amountMinor: MinorUnits;
      readonly fromCurrency: string;
      readonly toCurrency: string;
    },
    tx?: PgTxClient
  ): Promise<FxConversionResult> {
    const from = params.fromCurrency.trim().toUpperCase();
    const to = params.toCurrency.trim().toUpperCase();
    const amount = BigInt(params.amountMinor);
    if (from === to) {
      return {
        fromCurrency: from,
        toCurrency: to,
        originalAmountMinor: amount,
        convertedAmountMinor: amount,
        rateMicros: 1_000_000n,
        inverseUsed: false,
        effectiveAt: new Date().toISOString(),
      };
    }

    const directRes = await this.runner(tx).query<{ rate_micros: string; effective_at: string }>(
      `SELECT rate_micros, effective_at FROM fx_exchange_rates
       WHERE base_currency = $1 AND quote_currency = $2`,
      [from, to]
    );
    if (directRes.rows[0]) {
      const rateMicros = BigInt(directRes.rows[0].rate_micros);
      return {
        fromCurrency: from,
        toCurrency: to,
        originalAmountMinor: amount,
        convertedAmountMinor: convertMinorUnitsByFx({
          amountMinor: amount,
          fromCurrency: from,
          toCurrency: to,
          rateMicros,
        }),
        rateMicros,
        inverseUsed: false,
        effectiveAt: directRes.rows[0].effective_at,
      };
    }

    // Fallback to stored inverse pair (to -> from)
    const invRes = await this.runner(tx).query<{ rate_micros: string; effective_at: string }>(
      `SELECT rate_micros, effective_at FROM fx_exchange_rates
       WHERE base_currency = $1 AND quote_currency = $2`,
      [to, from]
    );
    if (invRes.rows[0]) {
      const invMicros = BigInt(invRes.rows[0].rate_micros);
      // invertedRateMicros = round(10^12 / invMicros)
      const invertedMicros = (1_000_000_000_000n + invMicros / 2n) / invMicros;
      return {
        fromCurrency: from,
        toCurrency: to,
        originalAmountMinor: amount,
        convertedAmountMinor: convertMinorUnitsByFx({
          amountMinor: amount,
          fromCurrency: from,
          toCurrency: to,
          rateMicros: invertedMicros,
        }),
        rateMicros: invertedMicros,
        inverseUsed: true,
        effectiveAt: invRes.rows[0].effective_at,
      };
    }

    throw new FxCarrierLoyaltyError(404, `FX exchange rate not configured for ${from}/${to}`);
  }
}

// ============================================================================
// 2. Signed Carrier Tracking Webhooks & Parcel Delivery Timeline
// ============================================================================

export type CarrierDeliveryStatus =
  | "LABEL_CREATED"
  | "SHIPPED"
  | "IN_TRANSIT"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "EXCEPTION";

const VALID_CARRIER_STATUSES = new Set<string>([
  "LABEL_CREATED",
  "SHIPPED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "EXCEPTION",
]);

export interface CarrierWebhookPayload {
  readonly eventId: string;
  readonly carrier: string;
  readonly trackingNumber: string;
  readonly deliveryStatus: CarrierDeliveryStatus;
  readonly location?: string;
  readonly description?: string;
  readonly occurredAt?: string;
}

export interface CarrierTrackingEventRecord {
  readonly eventId: string;
  readonly fulfillmentId: string | null;
  readonly orderId: string | null;
  readonly carrier: string;
  readonly trackingNumber: string;
  readonly deliveryStatus: CarrierDeliveryStatus;
  readonly location: string | null;
  readonly description: string | null;
  readonly occurredAt: string;
  readonly receivedAt: string;
}

export function signCarrierWebhookPayload(params: {
  readonly rawBody: string;
  readonly secret: string;
  readonly timestampSeconds?: number;
}): string {
  const ts = params.timestampSeconds ?? Math.floor(Date.now() / 1000);
  const mac = createHmac("sha256", params.secret)
    .update(`${ts}.${params.rawBody}`, "utf8")
    .digest("hex");
  return `t=${ts},v1=${mac}`;
}

export function verifyCarrierWebhookSignature(params: {
  readonly rawBody: string;
  readonly signatureHeader: string | null | undefined;
  readonly endpointSecrets: string | readonly string[];
  readonly toleranceSeconds?: number;
  readonly nowSeconds?: number;
}): CarrierWebhookPayload {
  if (!params.signatureHeader?.trim()) {
    throw new FxCarrierLoyaltyError(401, "Missing carrier webhook signature header");
  }
  let ts = -1;
  const sigs: string[] = [];
  for (const part of params.signatureHeader.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) ts = Number(v);
    if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) sigs.push(v.toLowerCase());
  }
  if (ts <= 0 || sigs.length === 0) {
    throw new FxCarrierLoyaltyError(401, "Malformed carrier webhook signature header");
  }
  const tolerance = params.toleranceSeconds ?? 300;
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (tolerance > 0 && Math.abs(nowSec - ts) > tolerance) {
    throw new FxCarrierLoyaltyError(401, "Carrier webhook timestamp outside replay tolerance");
  }

  const secrets =
    typeof params.endpointSecrets === "string"
      ? [params.endpointSecrets]
      : params.endpointSecrets;
  const canonical = `${ts}.${params.rawBody}`;
  let matched = false;
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = createHmac("sha256", secret).update(canonical, "utf8").digest();
    for (const hex of sigs) {
      const actual = Buffer.from(hex, "hex");
      if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
        matched = true;
      }
    }
  }
  if (!matched) {
    throw new FxCarrierLoyaltyError(401, "Carrier webhook HMAC signature mismatch");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.rawBody);
  } catch {
    throw new FxCarrierLoyaltyError(400, "Invalid JSON payload in carrier webhook");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new FxCarrierLoyaltyError(400, "Carrier webhook payload must be a JSON object");
  }
  const rec = parsed as Record<string, unknown>;
  const eventId = typeof rec["eventId"] === "string" ? rec["eventId"].trim() : "";
  const carrier = typeof rec["carrier"] === "string" ? rec["carrier"].trim() : "";
  const trackingNumber =
    typeof rec["trackingNumber"] === "string" ? rec["trackingNumber"].trim() : "";
  const deliveryStatus =
    typeof rec["deliveryStatus"] === "string" ? rec["deliveryStatus"].trim().toUpperCase() : "";

  if (!eventId || !carrier || !trackingNumber || !VALID_CARRIER_STATUSES.has(deliveryStatus)) {
    throw new FxCarrierLoyaltyError(
      400,
      "Carrier webhook requires eventId, carrier, trackingNumber, and valid deliveryStatus"
    );
  }

  return {
    eventId,
    carrier,
    trackingNumber,
    deliveryStatus: deliveryStatus as CarrierDeliveryStatus,
    location: typeof rec["location"] === "string" ? rec["location"].trim() : undefined,
    description: typeof rec["description"] === "string" ? rec["description"].trim() : undefined,
    occurredAt: typeof rec["occurredAt"] === "string" ? rec["occurredAt"].trim() : undefined,
  };
}

export class PgCarrierTrackingService {
  private readonly pool: PgPoolLike;
  private readonly endpointSecrets: readonly string[];
  private readonly outbox?: PgTransactionalOutboxService;

  constructor(deps: {
    readonly pool: PgPoolLike;
    readonly endpointSecrets: string | readonly string[];
    readonly outbox?: PgTransactionalOutboxService;
  }) {
    this.pool = deps.pool;
    this.endpointSecrets =
      typeof deps.endpointSecrets === "string" ? [deps.endpointSecrets] : deps.endpointSecrets;
    this.outbox = deps.outbox;
  }

  async handleRawWebhook(params: {
    readonly rawBody: string;
    readonly signatureHeader: string | null | undefined;
    readonly nowSeconds?: number;
  }): Promise<{
    readonly eventId: string;
    readonly duplicate: boolean;
    readonly matchedFulfillmentId: string | null;
    readonly orderId: string | null;
    readonly deliveryStatus: CarrierDeliveryStatus;
  }> {
    const payload = verifyCarrierWebhookSignature({
      rawBody: params.rawBody,
      signatureHeader: params.signatureHeader,
      endpointSecrets: this.endpointSecrets,
      nowSeconds: params.nowSeconds,
    });
    const nowIso = new Date().toISOString();
    const occurredAt = payload.occurredAt || nowIso;

    return await this.pool.withTransaction(async (tx) => {
      const fulRes = await tx.query<{
        fulfillment_id: string;
        order_id: string;
        delivery_status: string | null;
      }>(
        `SELECT fulfillment_id, order_id, delivery_status
         FROM order_fulfillments
         WHERE tracking_number = $1
         FOR UPDATE`,
        [payload.trackingNumber]
      );
      const ful = fulRes.rows[0];

      const ins = await tx.query<{ event_id: string }>(
        `INSERT INTO carrier_tracking_events (
           event_id, fulfillment_id, order_id, carrier, tracking_number,
           delivery_status, location, description, occurred_at, raw_payload_json, received_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9::timestamptz, $10::jsonb, $11::timestamptz
         )
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          payload.eventId,
          ful?.fulfillment_id ?? null,
          ful?.order_id ?? null,
          payload.carrier,
          payload.trackingNumber,
          payload.deliveryStatus,
          payload.location ?? null,
          payload.description ?? null,
          occurredAt,
          params.rawBody,
          nowIso,
        ]
      );

      if (ins.rows.length === 0) {
        return {
          eventId: payload.eventId,
          duplicate: true,
          matchedFulfillmentId: ful?.fulfillment_id ?? null,
          orderId: ful?.order_id ?? null,
          deliveryStatus: payload.deliveryStatus,
        };
      }

      if (ful) {
        const alreadyDelivered = ful.delivery_status === "DELIVERED";
        if (!alreadyDelivered) {
          if (payload.deliveryStatus === "DELIVERED") {
            await tx.query(
              `UPDATE order_fulfillments
               SET delivery_status = 'DELIVERED', delivered_at = $1::timestamptz
               WHERE fulfillment_id = $2`,
              [occurredAt, ful.fulfillment_id]
            );
            if (this.outbox) {
              const ordRes = await tx.query<{
                channel_slug: string;
                order_number?: string | null;
                customer_id: string | null;
                guest_email?: string | null;
                locale?: string | null;
              }>(
                `SELECT channel_slug, order_number, customer_id, guest_email, locale
                 FROM orders WHERE id = $1`,
                [ful.order_id]
              );
              const ord = ordRes.rows[0];
              await this.outbox.enqueue(
                {
                  eventType: "fulfillment.delivered.v1",
                  aggregateType: "OrderFulfillment",
                  aggregateId: ful.fulfillment_id,
                  channelSlug: ord?.channel_slug ?? "global",
                  payload: {
                    fulfillmentId: ful.fulfillment_id,
                    orderId: ful.order_id,
                    orderNumber: ord?.order_number ?? null,
                    customerId: ord?.customer_id ?? null,
                    guestEmail: ord?.guest_email ?? null,
                    locale: ord?.locale ?? "en-US",
                    carrier: payload.carrier,
                    trackingNumber: payload.trackingNumber,
                    location: payload.location ?? null,
                    deliveredAt: occurredAt,
                  },
                  nowIso,
                },
                tx
              );
            }
          } else {
            await tx.query(
              `UPDATE order_fulfillments
               SET delivery_status = $1
               WHERE fulfillment_id = $2`,
              [payload.deliveryStatus, ful.fulfillment_id]
            );
          }
        }
      }

      return {
        eventId: payload.eventId,
        duplicate: false,
        matchedFulfillmentId: ful?.fulfillment_id ?? null,
        orderId: ful?.order_id ?? null,
        deliveryStatus: payload.deliveryStatus,
      };
    });
  }

  async listTrackingEvents(params: {
    readonly orderId?: string;
    readonly fulfillmentId?: string;
    readonly trackingNumber?: string;
    readonly limit?: number;
  }): Promise<readonly CarrierTrackingEventRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 50)));
    const where: string[] = [];
    const args: unknown[] = [];
    if (params.orderId?.trim()) {
      args.push(params.orderId.trim());
      where.push(`order_id = $${args.length}`);
    }
    if (params.fulfillmentId?.trim()) {
      args.push(params.fulfillmentId.trim());
      where.push(`fulfillment_id = $${args.length}`);
    }
    if (params.trackingNumber?.trim()) {
      args.push(params.trackingNumber.trim());
      where.push(`tracking_number = $${args.length}`);
    }
    args.push(safeLimit);
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM carrier_tracking_events ${whereSql} ORDER BY occurred_at DESC LIMIT $${args.length}`,
      args
    );
    return res.rows.map((r) => ({
      eventId: String(r["event_id"]),
      fulfillmentId: r["fulfillment_id"] ? String(r["fulfillment_id"]) : null,
      orderId: r["order_id"] ? String(r["order_id"]) : null,
      carrier: String(r["carrier"]),
      trackingNumber: String(r["tracking_number"]),
      deliveryStatus: String(r["delivery_status"]) as CarrierDeliveryStatus,
      location: r["location"] ? String(r["location"]) : null,
      description: r["description"] ? String(r["description"]) : null,
      occurredAt: String(r["occurred_at"]),
      receivedAt: String(r["received_at"]),
    }));
  }
}

// ============================================================================
// 3. B2C Loyalty Points & VIP Membership Tier Engine
// ============================================================================

export type LoyaltyTier = "BRONZE" | "SILVER" | "GOLD" | "PLATINUM";

export interface LoyaltyAccountSummary {
  readonly customerId: string;
  readonly pointsBalance: bigint;
  readonly lifetimePointsEarned: bigint;
  readonly tier: LoyaltyTier;
  readonly earnMultiplierBps: number;
  readonly nextTier: LoyaltyTier | null;
  readonly pointsToNextTier: bigint;
}

export interface LoyaltyLedgerEntryRecord {
  readonly entryId: string;
  readonly idempotencyKey: string;
  readonly customerId: string;
  readonly entryType: "EARN_ORDER" | "EARN_BONUS" | "REDEEM_STORE_CREDIT" | "ADJUSTMENT";
  readonly pointsDelta: bigint;
  readonly balanceAfter: bigint;
  readonly referenceType: string | null;
  readonly referenceId: string | null;
  readonly reason: string;
  readonly createdAt: string;
}

export function computeOrderLoyaltyBasePoints(
  netAmountMinor: MinorUnits,
  currencyCode: string
): bigint {
  const amt = BigInt(netAmountMinor);
  if (amt <= 0n) return 0n;
  const exp = isoCurrencyExponent(currencyCode);
  const unitDivisor = exp === 0 ? 100n : 10n ** BigInt(exp);
  const pts = amt / unitDivisor;
  return pts > 0n ? pts : 1n;
}

export function resolveLoyaltyTier(lifetimePointsEarned: bigint): {
  readonly tier: LoyaltyTier;
  readonly earnMultiplierBps: number;
  readonly nextTier: LoyaltyTier | null;
  readonly pointsToNextTier: bigint;
} {
  if (lifetimePointsEarned >= 25_000n) {
    return { tier: "PLATINUM", earnMultiplierBps: 20_000, nextTier: null, pointsToNextTier: 0n };
  }
  if (lifetimePointsEarned >= 10_000n) {
    return {
      tier: "GOLD",
      earnMultiplierBps: 15_000,
      nextTier: "PLATINUM",
      pointsToNextTier: 25_000n - lifetimePointsEarned,
    };
  }
  if (lifetimePointsEarned >= 2_500n) {
    return {
      tier: "SILVER",
      earnMultiplierBps: 12_500,
      nextTier: "GOLD",
      pointsToNextTier: 10_000n - lifetimePointsEarned,
    };
  }
  return {
    tier: "BRONZE",
    earnMultiplierBps: 10_000,
    nextTier: "SILVER",
    pointsToNextTier: 2_500n - lifetimePointsEarned,
  };
}

export class PgLoyaltyProgramService {
  private readonly pool: PgPoolLike;
  private readonly customersService: PgCustomersService;
  private readonly outbox?: PgTransactionalOutboxService;

  constructor(deps: {
    readonly pool: PgPoolLike;
    readonly customersService?: PgCustomersService;
    readonly outbox?: PgTransactionalOutboxService;
  }) {
    this.pool = deps.pool;
    this.customersService = deps.customersService ?? new PgCustomersService(deps.pool);
    this.outbox = deps.outbox;
  }

  private async ensureAccountRow(customerId: string, tx: PgTxClient): Promise<{
    pointsBalance: bigint;
    lifetimePointsEarned: bigint;
    tier: LoyaltyTier;
  }> {
    const nowIso = new Date().toISOString();
    await tx.query(
      `INSERT INTO loyalty_accounts (customer_id, points_balance, lifetime_points_earned, tier, created_at, updated_at)
       VALUES ($1, 0, 0, 'BRONZE', $2::timestamptz, $2::timestamptz)
       ON CONFLICT (customer_id) DO NOTHING`,
      [customerId, nowIso]
    );
    const rowRes = await tx.query<{
      points_balance: string;
      lifetime_points_earned: string;
      tier: LoyaltyTier;
    }>(
      `SELECT points_balance, lifetime_points_earned, tier
       FROM loyalty_accounts WHERE customer_id = $1 FOR UPDATE`,
      [customerId]
    );
    const row = rowRes.rows[0]!;
    return {
      pointsBalance: BigInt(row.points_balance),
      lifetimePointsEarned: BigInt(row.lifetime_points_earned),
      tier: row.tier,
    };
  }

  async getAccount(customerId: string): Promise<LoyaltyAccountSummary> {
    const cid = customerId.trim();
    const res = await this.pool.query<{
      points_balance: string;
      lifetime_points_earned: string;
    }>(
      `SELECT points_balance, lifetime_points_earned FROM loyalty_accounts WHERE customer_id = $1`,
      [cid]
    );
    const balance = res.rows[0] ? BigInt(res.rows[0].points_balance) : 0n;
    const lifetime = res.rows[0] ? BigInt(res.rows[0].lifetime_points_earned) : 0n;
    const resolved = resolveLoyaltyTier(lifetime);
    return {
      customerId: cid,
      pointsBalance: balance,
      lifetimePointsEarned: lifetime,
      ...resolved,
    };
  }

  async earnPoints(
    input: {
      readonly customerId: string;
      readonly basePoints: bigint | number;
      readonly applyTierMultiplier?: boolean;
      readonly entryType?: "EARN_ORDER" | "EARN_BONUS" | "ADJUSTMENT";
      readonly reason: string;
      readonly referenceType?: string;
      readonly referenceId?: string;
      readonly idempotencyKey: string;
    },
    txOuter?: PgTxClient
  ): Promise<{
    readonly account: LoyaltyAccountSummary;
    readonly awardedPoints: bigint;
    readonly duplicate: boolean;
    readonly tierUpgraded: boolean;
  }> {
    const cid = input.customerId.trim();
    const basePts = BigInt(input.basePoints);
    if (basePts <= 0n) {
      throw new FxCarrierLoyaltyError(400, "Points to earn must be strictly positive");
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) {
      throw new FxCarrierLoyaltyError(400, "idempotencyKey is required");
    }

    const execute = async (tx: PgTxClient) => {
      const existing = await tx.query<{ points_delta: string }>(
        `SELECT points_delta FROM loyalty_ledger_entries WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rows[0]) {
        const current = await this.ensureAccountRow(cid, tx);
        return {
          account: {
            customerId: cid,
            pointsBalance: current.pointsBalance,
            lifetimePointsEarned: current.lifetimePointsEarned,
            ...resolveLoyaltyTier(current.lifetimePointsEarned),
          },
          awardedPoints: BigInt(existing.rows[0].points_delta),
          duplicate: true,
          tierUpgraded: false,
        };
      }

      const current = await this.ensureAccountRow(cid, tx);
      const beforeTier = resolveLoyaltyTier(current.lifetimePointsEarned);
      const awardedPoints =
        input.applyTierMultiplier !== false
          ? (basePts * BigInt(beforeTier.earnMultiplierBps) + 5_000n) / 10_000n
          : basePts;

      const nextBalance = current.pointsBalance + awardedPoints;
      const nextLifetime = current.lifetimePointsEarned + awardedPoints;
      const afterTier = resolveLoyaltyTier(nextLifetime);
      const tierUpgraded = afterTier.tier !== beforeTier.tier;
      const nowIso = new Date().toISOString();

      await tx.query(
        `UPDATE loyalty_accounts
         SET points_balance = $1,
             lifetime_points_earned = $2,
             tier = $3,
             updated_at = $4::timestamptz
         WHERE customer_id = $5`,
        [nextBalance.toString(), nextLifetime.toString(), afterTier.tier, nowIso, cid]
      );

      await tx.query(
        `INSERT INTO loyalty_ledger_entries (
           entry_id, idempotency_key, customer_id, entry_type,
           points_delta, balance_after, reference_type, reference_id, reason, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
        [
          `loy_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          idempotencyKey,
          cid,
          input.entryType ?? "EARN_ORDER",
          awardedPoints.toString(),
          nextBalance.toString(),
          input.referenceType ?? null,
          input.referenceId ?? null,
          input.reason.trim() || "Loyalty points earned",
          nowIso,
        ]
      );

      if (tierUpgraded && this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "loyalty.tier_upgraded.v1",
            aggregateType: "Customer",
            aggregateId: cid,
            channelSlug: "global",
            payload: {
              customerId: cid,
              previousTier: beforeTier.tier,
              newTier: afterTier.tier,
              lifetimePointsEarned: nextLifetime.toString(),
            },
            nowIso,
          },
          tx
        );
      }

      return {
        account: {
          customerId: cid,
          pointsBalance: nextBalance,
          lifetimePointsEarned: nextLifetime,
          ...afterTier,
        },
        awardedPoints,
        duplicate: false,
        tierUpgraded,
      };
    };

    return txOuter ? await execute(txOuter) : await this.pool.withTransaction(execute);
  }

  /**
   * Idempotently claws back loyalty points on order cancellation or partial/full RMA refund.
   * Clamps spendable balance at 0 (never violates `CHECK (points_balance >= 0)`).
   */
  async clawbackPoints(
    input: {
      readonly customerId: string;
      readonly pointsToClawback: bigint | number;
      readonly reason: string;
      readonly referenceType?: string;
      readonly referenceId?: string;
      readonly idempotencyKey: string;
    },
    txOuter?: PgTxClient
  ): Promise<{
    readonly account: LoyaltyAccountSummary;
    readonly clawedBackPoints: bigint;
    readonly duplicate: boolean;
  }> {
    const cid = input.customerId.trim();
    const requested = BigInt(input.pointsToClawback);
    if (requested <= 0n) {
      const acct = await this.getAccount(cid);
      return { account: acct, clawedBackPoints: 0n, duplicate: false };
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) {
      throw new FxCarrierLoyaltyError(400, "idempotencyKey is required");
    }

    const execute = async (tx: PgTxClient) => {
      const existing = await tx.query<{ points_delta: string }>(
        `SELECT points_delta FROM loyalty_ledger_entries WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rows[0]) {
        const current = await this.ensureAccountRow(cid, tx);
        return {
          account: {
            customerId: cid,
            pointsBalance: current.pointsBalance,
            lifetimePointsEarned: current.lifetimePointsEarned,
            ...resolveLoyaltyTier(current.lifetimePointsEarned),
          },
          clawedBackPoints: -BigInt(existing.rows[0].points_delta),
          duplicate: true,
        };
      }

      const acctRes = await tx.query<{
        points_balance: string;
        lifetime_points_earned: string;
      }>(
        `SELECT points_balance, lifetime_points_earned
         FROM loyalty_accounts
         WHERE customer_id = $1
         FOR UPDATE`,
        [cid]
      );
      if (!acctRes.rows[0]) {
        return {
          account: {
            customerId: cid,
            pointsBalance: 0n,
            lifetimePointsEarned: 0n,
            ...resolveLoyaltyTier(0n),
          },
          clawedBackPoints: 0n,
          duplicate: false,
        };
      }
      const current = {
        pointsBalance: BigInt(acctRes.rows[0].points_balance),
        lifetimePointsEarned: BigInt(acctRes.rows[0].lifetime_points_earned),
      };
      const actualClawback =
        requested > current.pointsBalance ? current.pointsBalance : requested;
      const nextBalance = current.pointsBalance - actualClawback;
      const nextLifetime =
        current.lifetimePointsEarned >= actualClawback
          ? current.lifetimePointsEarned - actualClawback
          : 0n;
      const afterTier = resolveLoyaltyTier(nextLifetime);
      const nowIso = new Date().toISOString();

      await tx.query(
        `UPDATE loyalty_accounts
         SET points_balance = $1,
             lifetime_points_earned = $2,
             tier = $3,
             updated_at = $4::timestamptz
         WHERE customer_id = $5`,
        [nextBalance.toString(), nextLifetime.toString(), afterTier.tier, nowIso, cid]
      );

      await tx.query(
        `INSERT INTO loyalty_ledger_entries (
           entry_id, idempotency_key, customer_id, entry_type,
           points_delta, balance_after, reference_type, reference_id, reason, created_at
         ) VALUES ($1, $2, $3, 'ADJUSTMENT', $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          `loy_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          idempotencyKey,
          cid,
          (-actualClawback).toString(),
          nextBalance.toString(),
          input.referenceType ?? "RMA_CLAWBACK",
          input.referenceId ?? null,
          input.reason.trim() || "Loyalty points clawed back on refund/cancellation",
          nowIso,
        ]
      );

      return {
        account: {
          customerId: cid,
          pointsBalance: nextBalance,
          lifetimePointsEarned: nextLifetime,
          ...afterTier,
        },
        clawedBackPoints: actualClawback,
        duplicate: false,
      };
    };

    return txOuter ? await execute(txOuter) : await this.pool.withTransaction(execute);
  }

  /**
   * Atomically converts loyalty points into spendable customer Store Credit inside ONE
   * PostgreSQL transaction (`loyalty_accounts` debit + `store_credit_ledger` credit).
   */
  async redeemPointsToStoreCredit(input: {
    readonly customerId: string;
    readonly pointsToRedeem: bigint | number;
    readonly currencyCode?: string;
    readonly minorUnitsPerPoint?: number;
    readonly idempotencyKey: string;
  }): Promise<{
    readonly account: LoyaltyAccountSummary;
    readonly redeemedPoints: bigint;
    readonly storeCreditAwardedMinor: bigint;
    readonly newStoreCreditBalanceMinor: bigint;
    readonly duplicate: boolean;
  }> {
    const cid = input.customerId.trim();
    const pts = BigInt(input.pointsToRedeem);
    const rateMinorPerPt = BigInt(Math.max(1, Math.trunc(input.minorUnitsPerPoint ?? 1)));
    const idempotencyKey = input.idempotencyKey.trim();
    if (pts <= 0n) {
      throw new FxCarrierLoyaltyError(400, "pointsToRedeem must be strictly positive");
    }
    if (!idempotencyKey) {
      throw new FxCarrierLoyaltyError(400, "idempotencyKey is required");
    }

    return await this.pool.withTransaction(async (tx) => {
      const existing = await tx.query<{ points_delta: string }>(
        `SELECT points_delta FROM loyalty_ledger_entries WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rows[0]) {
        const acct = await this.ensureAccountRow(cid, tx);
        const creditBal = await this.customersService.getBalance(cid, tx);
        const redeemed = -BigInt(existing.rows[0].points_delta);
        return {
          account: {
            customerId: cid,
            pointsBalance: acct.pointsBalance,
            lifetimePointsEarned: acct.lifetimePointsEarned,
            ...resolveLoyaltyTier(acct.lifetimePointsEarned),
          },
          redeemedPoints: redeemed,
          storeCreditAwardedMinor: redeemed * rateMinorPerPt,
          newStoreCreditBalanceMinor: creditBal,
          duplicate: true,
        };
      }

      const acct = await this.ensureAccountRow(cid, tx);
      if (acct.pointsBalance < pts) {
        throw new FxCarrierLoyaltyError(
          409,
          `Insufficient loyalty points: requested ${pts.toString()}, available ${acct.pointsBalance.toString()}`
        );
      }

      const nextBalance = acct.pointsBalance - pts;
      const creditMinor = pts * rateMinorPerPt;
      const nowIso = new Date().toISOString();

      await tx.query(
        `UPDATE loyalty_accounts SET points_balance = $1, updated_at = $2::timestamptz WHERE customer_id = $3`,
        [nextBalance.toString(), nowIso, cid]
      );

      const entryId = `loy_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      await tx.query(
        `INSERT INTO loyalty_ledger_entries (
           entry_id, idempotency_key, customer_id, entry_type,
           points_delta, balance_after, reference_type, reference_id, reason, created_at
         ) VALUES ($1, $2, $3, 'REDEEM_STORE_CREDIT', $4, $5, 'STORE_CREDIT', $1, $6, $7::timestamptz)`,
        [
          entryId,
          idempotencyKey,
          cid,
          (-pts).toString(),
          nextBalance.toString(),
          `Redeemed ${pts.toString()} loyalty points for store credit`,
          nowIso,
        ]
      );

      const creditRes = await this.customersService.addStoreCredit(
        {
          customerId: cid,
          amount: creditMinor,
          currencyCode: input.currencyCode ?? "USD",
          reason: `LOYALTY_POINTS_REDEEM:${pts.toString()}pts`,
          referenceType: "LOYALTY_REDEMPTION",
          referenceId: entryId,
        },
        tx
      );

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "loyalty.points_redeemed.v1",
            aggregateType: "Customer",
            aggregateId: cid,
            channelSlug: "global",
            payload: {
              customerId: cid,
              redeemedPoints: pts.toString(),
              storeCreditAwardedMinor: creditMinor.toString(),
              currencyCode: input.currencyCode ?? "USD",
            },
            nowIso,
          },
          tx
        );
      }

      return {
        account: {
          customerId: cid,
          pointsBalance: nextBalance,
          lifetimePointsEarned: acct.lifetimePointsEarned,
          ...resolveLoyaltyTier(acct.lifetimePointsEarned),
        },
        redeemedPoints: pts,
        storeCreditAwardedMinor: creditMinor,
        newStoreCreditBalanceMinor: creditRes.balanceAfter,
        duplicate: false,
      };
    });
  }

  async listLedger(customerId: string, limit = 50): Promise<readonly LoyaltyLedgerEntryRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM loyalty_ledger_entries
       WHERE customer_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [customerId.trim(), safeLimit]
    );
    return res.rows.map((r) => ({
      entryId: String(r["entry_id"]),
      idempotencyKey: String(r["idempotency_key"]),
      customerId: String(r["customer_id"]),
      entryType: String(r["entry_type"]) as LoyaltyLedgerEntryRecord["entryType"],
      pointsDelta: BigInt(String(r["points_delta"])),
      balanceAfter: BigInt(String(r["balance_after"])),
      referenceType: r["reference_type"] ? String(r["reference_type"]) : null,
      referenceId: r["reference_id"] ? String(r["reference_id"]) : null,
      reason: String(r["reason"]),
      createdAt: String(r["created_at"]),
    }));
  }
}
