/**
 * B2C Growth, Retention, Compliance (GDPR) & Executive BI Metrics Service
 * (`packages/core/src/b2c-growth-compliance.ts`).
 *
 * Implements:
 * 1. Verified-Purchase Product Reviews (`product_reviews`) — checks non-cancelled order history
 *    to verify purchase ownership, prevents spam, and computes rating aggregations.
 * 2. Persistent Customer Wishlists (`customer_wishlists`) — hydrated with live catalog prices.
 * 3. GDPR Data Subject Export & Right-to-Erasure Anonymization — scrubs PII & revokes sessions
 *    while strictly preserving immutable financial orders & double-entry ledger audit records.
 * 4. 2-Wave Abandoned Cart Recall Scanner (`abandoned_cart_reminders`) — 1h & 24h waves,
 *    automatically skipping shoppers who already converted, emitting `cart.abandoned.v1` Outbox events.
 * 5. Zero-Float `BigInt` B2C BI Executive Metrics — GMV, Net Sales, AOV, Conversion Rate (bps),
 *    Return Rate (bps), Estimated Gross Margin (bps), and Guest vs Member order mix.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  deserializeWithBigInt,
  serializeWithBigInt,
  type PgPoolLike,
  type PgQueryable,
  type PgTxClient,
} from "@super-ecommerce/db";
import type { OrderRecord } from "./complete-checkout-workflow.ts";
import type { PgTransactionalOutboxService } from "./outbox-service.ts";

export class B2cGrowthError extends Error {
  readonly status: 400 | 403 | 404 | 409;

  constructor(status: B2cGrowthError["status"], message: string) {
    super(message);
    this.name = "B2cGrowthError";
    this.status = status;
  }
}

export type ReviewModerationStatus = "PENDING" | "PUBLISHED" | "REJECTED";

export interface ProductReviewRecord {
  readonly id: string;
  readonly productId: string;
  readonly orderId: string | null;
  readonly customerId: string;
  readonly authorName: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly isVerifiedPurchase: boolean;
  readonly status: ReviewModerationStatus;
  readonly helpfulCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProductReviewsListing {
  readonly productId: string;
  readonly summary: {
    readonly totalCount: number;
    readonly verifiedCount: number;
    readonly averageRating: number;
    readonly distribution: Readonly<Record<1 | 2 | 3 | 4 | 5, number>>;
  };
  readonly reviews: readonly ProductReviewRecord[];
}

export interface WishlistItemRecord {
  readonly id: string;
  readonly customerId: string;
  readonly productId: string;
  readonly variantId?: string;
  readonly channelSlug: string;
  readonly productSlug?: string;
  readonly productName?: string;
  readonly currencyCode?: string;
  readonly minEffectivePrice?: bigint;
  readonly isInStock?: boolean;
  readonly createdAt: string;
}

export interface CustomerGdprExportBundle {
  readonly exportedAtIso: string;
  readonly customer: {
    readonly customerId: string;
    readonly email: string;
    readonly fullName: string;
    readonly defaultChannelSlug: string;
    readonly currencyCode: string;
    readonly storeCreditBalance: bigint;
    readonly createdAt: string;
    readonly anonymizedAt: string | null;
  };
  readonly addresses: readonly Record<string, unknown>[];
  readonly orders: readonly {
    readonly orderId: string;
    readonly orderNumber: string | null;
    readonly channelSlug: string;
    readonly currencyCode: string;
    readonly totalGrossAmount: bigint;
    readonly paymentStatus: string;
    readonly fulfillmentStatus: string;
    readonly createdAt: string;
  }[];
  readonly rmaRequests: readonly Record<string, unknown>[];
  readonly reviews: readonly ProductReviewRecord[];
  readonly wishlist: readonly WishlistItemRecord[];
}

export interface CustomerGdprAnonymizeResult {
  readonly customerId: string;
  readonly anonymizedEmail: string;
  readonly anonymizedAt: string;
  readonly scrubbedOrdersCount: number;
  readonly removedAddressesCount: number;
  readonly removedWishlistCount: number;
}

export interface AbandonedCartScanResult {
  readonly scannedCartsCount: number;
  readonly wave1EnqueuedCount: number;
  readonly wave2EnqueuedCount: number;
  readonly skippedConvertedCount: number;
  readonly recalledCartIds: readonly string[];
}

export interface B2cBusinessMetricsReport {
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly orderCount: number;
  readonly cancelledOrderCount: number;
  readonly returnedOrderCount: number;
  readonly guestOrderCount: number;
  readonly memberOrderCount: number;
  readonly gmvGrossMinor: bigint;
  readonly netSalesMinor: bigint;
  readonly refundedGrossMinor: bigint;
  readonly aovMinor: bigint;
  readonly totalCartsCount: number;
  readonly checkedOutCartsCount: number;
  readonly conversionRateBps: number;
  readonly returnRateBps: number;
  readonly estimatedGrossMarginBps: number | null;
  readonly computedAtIso: string;
}

function isPgTrue(value: boolean | string | null | undefined): boolean {
  return value === true || value === "true" || value === "t";
}

function mapReviewRow(row: Record<string, unknown>): ProductReviewRecord {
  return {
    id: String(row["id"]),
    productId: String(row["product_id"]),
    orderId: row["order_id"] ? String(row["order_id"]) : null,
    customerId: String(row["customer_id"]),
    authorName: String(row["author_name"]),
    rating: Number(row["rating"]),
    title: String(row["title"]),
    body: String(row["body"]),
    isVerifiedPurchase: isPgTrue(row["is_verified_purchase"] as boolean | string | null | undefined),
    status: String(row["status"]) as ReviewModerationStatus,
    helpfulCount: Number(row["helpful_count"] ?? 0),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export class PgB2cGrowthAndComplianceService {
  private readonly pool: PgPoolLike;
  private readonly outbox?: PgTransactionalOutboxService;

  constructor(deps: {
    readonly pool: PgPoolLike;
    readonly outbox?: PgTransactionalOutboxService;
  }) {
    this.pool = deps.pool;
    this.outbox = deps.outbox;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  // --------------------------------------------------------------------------
  // 1. Verified-Purchase Product Reviews
  // --------------------------------------------------------------------------

  private async findVerifiedPurchaseOrderId(
    customerId: string,
    productId: string,
    q: PgQueryable
  ): Promise<string | null> {
    // Collect all variant IDs and SKUs belonging to `productId`
    const varsRes = await q.query<{ id: string; sku: string }>(
      `SELECT id, sku FROM product_variants WHERE product_id = $1`,
      [productId]
    );
    const matchVariantKeys = new Set<string>([productId]);
    for (const v of varsRes.rows) {
      matchVariantKeys.add(v.id);
      matchVariantKeys.add(v.sku);
    }

    const ordersRes = await q.query<{
      id: string;
      fulfillment_status: string | null;
      payment_status: string;
    }>(
      `SELECT id, fulfillment_status, payment_status
       FROM orders
       WHERE customer_id = $1
       ORDER BY created_at DESC`,
      [customerId]
    );
    for (const ord of ordersRes.rows) {
      if (ord.fulfillment_status === "CANCELLED" || ord.payment_status === "VOIDED" || ord.payment_status === "FAILED") {
        continue;
      }
      const linesRes = await q.query<{ variant_id: string }>(
        `SELECT variant_id FROM order_lines WHERE order_id = $1`,
        [ord.id]
      );
      if (linesRes.rows.some((l) => matchVariantKeys.has(l.variant_id))) {
        return ord.id;
      }
    }
    return null;
  }

  async submitReview(input: {
    readonly customerId: string;
    readonly productId: string;
    readonly rating: number;
    readonly title: string;
    readonly body: string;
    readonly requireVerifiedPurchase?: boolean;
  }): Promise<ProductReviewRecord> {
    const customerId = input.customerId.trim();
    const productId = input.productId.trim();
    const title = input.title.trim();
    const body = input.body.trim();
    if (!customerId || !productId) {
      throw new B2cGrowthError(400, "customerId and productId are required");
    }
    if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
      throw new B2cGrowthError(400, "rating must be an integer between 1 and 5");
    }
    if (!title || title.length > 160 || !body || body.length > 4_000) {
      throw new B2cGrowthError(400, "title (1-160 chars) and body (1-4000 chars) are required");
    }

    const requireVerified = input.requireVerifiedPurchase ?? true;
    const nowIso = new Date().toISOString();

    return await this.pool.withTransaction(async (tx) => {
      const custRes = await tx.query<{ full_name: string }>(
        `SELECT full_name FROM customers WHERE customer_id = $1`,
        [customerId]
      );
      const customer = custRes.rows[0];
      if (!customer) {
        throw new B2cGrowthError(404, "Customer account not found");
      }

      const verifiedOrderId = await this.findVerifiedPurchaseOrderId(customerId, productId, tx);
      if (requireVerified && !verifiedOrderId) {
        throw new B2cGrowthError(
          403,
          "Only customers with a verified purchase of this product may submit a review"
        );
      }

      const reviewId = `rev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO product_reviews (
           id, product_id, order_id, customer_id, author_name,
           rating, title, body, is_verified_purchase, status, helpful_count,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, 'PUBLISHED', 0,
           $10::timestamptz, $10::timestamptz
         )
         ON CONFLICT (product_id, customer_id) DO UPDATE SET
           order_id = COALESCE(EXCLUDED.order_id, product_reviews.order_id),
           rating = EXCLUDED.rating,
           title = EXCLUDED.title,
           body = EXCLUDED.body,
           is_verified_purchase = EXCLUDED.is_verified_purchase,
           status = 'PUBLISHED',
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          reviewId,
          productId,
          verifiedOrderId,
          customerId,
          customer.full_name,
          input.rating,
          title,
          body,
          Boolean(verifiedOrderId),
          nowIso,
        ]
      );
      return mapReviewRow(res.rows[0]!);
    });
  }

  async listProductReviews(
    productId: string,
    options?: { readonly includeUnpublished?: boolean; readonly limit?: number }
  ): Promise<ProductReviewsListing> {
    const pid = productId.trim();
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 50)));
    const res = options?.includeUnpublished
      ? await this.pool.query<Record<string, unknown>>(
          `SELECT * FROM product_reviews WHERE product_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [pid, safeLimit]
        )
      : await this.pool.query<Record<string, unknown>>(
          `SELECT * FROM product_reviews WHERE product_id = $1 AND status = 'PUBLISHED' ORDER BY created_at DESC LIMIT $2`,
          [pid, safeLimit]
        );
    const reviews = res.rows.map(mapReviewRow);
    const distribution: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let ratingSum = 0;
    let verifiedCount = 0;
    for (const r of reviews) {
      const bucket = Math.max(1, Math.min(5, r.rating)) as 1 | 2 | 3 | 4 | 5;
      distribution[bucket] += 1;
      ratingSum += r.rating;
      if (r.isVerifiedPurchase) verifiedCount += 1;
    }
    const averageRating =
      reviews.length > 0 ? Math.round((ratingSum / reviews.length) * 100) / 100 : 0;

    return {
      productId: pid,
      summary: {
        totalCount: reviews.length,
        verifiedCount,
        averageRating,
        distribution,
      },
      reviews,
    };
  }

  async moderateReview(input: {
    readonly reviewId: string;
    readonly status: ReviewModerationStatus;
  }): Promise<ProductReviewRecord> {
    if (!["PENDING", "PUBLISHED", "REJECTED"].includes(input.status)) {
      throw new B2cGrowthError(400, "Invalid review moderation status");
    }
    const res = await this.pool.query<Record<string, unknown>>(
      `UPDATE product_reviews
       SET status = $1, updated_at = $2::timestamptz
       WHERE id = $3
       RETURNING *`,
      [input.status, new Date().toISOString(), input.reviewId.trim()]
    );
    if (!res.rows[0]) {
      throw new B2cGrowthError(404, `Review '${input.reviewId}' not found`);
    }
    return mapReviewRow(res.rows[0]);
  }

  // --------------------------------------------------------------------------
  // 2. Persistent Customer Wishlists
  // --------------------------------------------------------------------------

  async addToWishlist(input: {
    readonly customerId: string;
    readonly productId: string;
    readonly variantId?: string;
    readonly channelSlug: string;
  }): Promise<WishlistItemRecord> {
    const customerId = input.customerId.trim();
    const productId = input.productId.trim();
    const channelSlug = input.channelSlug.trim().toLowerCase() || "us-retail";
    if (!customerId || !productId) {
      throw new B2cGrowthError(400, "customerId and productId are required");
    }
    const id = `wl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO customer_wishlists (id, customer_id, product_id, variant_id, channel_slug, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
       ON CONFLICT (customer_id, product_id) DO UPDATE SET
         variant_id = COALESCE(EXCLUDED.variant_id, customer_wishlists.variant_id),
         channel_slug = EXCLUDED.channel_slug`,
      [id, customerId, productId, input.variantId?.trim() || null, channelSlug, nowIso]
    );
    const list = await this.listWishlist(customerId);
    const match = list.find((item) => item.productId === productId);
    return (
      match ?? {
        id,
        customerId,
        productId,
        variantId: input.variantId?.trim() || undefined,
        channelSlug,
        createdAt: nowIso,
      }
    );
  }

  async removeFromWishlist(input: {
    readonly customerId: string;
    readonly productId: string;
  }): Promise<{ readonly removed: boolean }> {
    const res = await this.pool.query<{ id: string }>(
      `DELETE FROM customer_wishlists
       WHERE customer_id = $1 AND product_id = $2
       RETURNING id`,
      [input.customerId.trim(), input.productId.trim()]
    );
    return { removed: res.rows.length > 0 };
  }

  async listWishlist(customerId: string, tx?: PgTxClient): Promise<readonly WishlistItemRecord[]> {
    const q = this.runner(tx);
    const res = await q.query<{
      id: string;
      customer_id: string;
      product_id: string;
      variant_id: string | null;
      channel_slug: string;
      created_at: string;
    }>(
      `SELECT id, customer_id, product_id, variant_id, channel_slug, created_at
       FROM customer_wishlists
       WHERE customer_id = $1
       ORDER BY created_at DESC`,
      [customerId.trim()]
    );
    const items: WishlistItemRecord[] = [];
    for (const row of res.rows) {
      const projRes = await q.query<{
        product_slug: string;
        product_name: string;
        currency_code: string;
        min_effective_price: string;
        is_in_stock: boolean | string;
      }>(
        `SELECT product_slug, product_name, currency_code, min_effective_price, is_in_stock
         FROM catalog_channel_projections
         WHERE channel_slug = $1 AND product_id::text = $2
         LIMIT 1`,
        [row.channel_slug, row.product_id]
      );
      const proj = projRes.rows[0];
      items.push({
        id: row.id,
        customerId: row.customer_id,
        productId: row.product_id,
        variantId: row.variant_id ?? undefined,
        channelSlug: row.channel_slug,
        productSlug: proj?.product_slug,
        productName: proj?.product_name,
        currencyCode: proj?.currency_code,
        minEffectivePrice: proj ? BigInt(proj.min_effective_price) : undefined,
        isInStock: proj ? isPgTrue(proj.is_in_stock) : undefined,
        createdAt: row.created_at,
      });
    }
    return items;
  }

  // --------------------------------------------------------------------------
  // 3. GDPR Data Subject Export & Account Anonymization
  // --------------------------------------------------------------------------

  async exportCustomerData(customerId: string): Promise<CustomerGdprExportBundle> {
    const cid = customerId.trim();
    const custRes = await this.pool.query<Record<string, unknown>>(
      `SELECT customer_id, email, full_name, default_channel_slug, currency_code,
              created_at, anonymized_at
       FROM customers
       WHERE customer_id = $1`,
      [cid]
    );
    const cust = custRes.rows[0];
    if (!cust) {
      throw new B2cGrowthError(404, "Customer not found");
    }

    const [balRes, addrRes, ordRes, rmaRes, revRes, wishlist] = await Promise.all([
      this.pool.query<{ balance_after: string | number | bigint }>(
        `SELECT balance_after
         FROM store_credit_ledger
         WHERE customer_id = $1
         ORDER BY entry_id DESC
         LIMIT 1`,
        [cid]
      ),
      this.pool.query<Record<string, unknown>>(
        `SELECT address_id, label, recipient_name, line1, line2, city, postal_code, country_code, phone, is_default_shipping, created_at
         FROM customer_addresses WHERE customer_id = $1 ORDER BY created_at DESC`,
        [cid]
      ),
      this.pool.query<Record<string, unknown>>(
        `SELECT id, order_number, channel_slug, currency_code, total_gross_amount,
                payment_status, fulfillment_status, created_at
         FROM orders WHERE customer_id = $1 ORDER BY created_at DESC`,
        [cid]
      ),
      this.pool.query<Record<string, unknown>>(
        `SELECT request_id, order_id, request_type, status, reason, created_at
         FROM customer_rma_requests WHERE customer_id = $1 ORDER BY created_at DESC`,
        [cid]
      ),
      this.pool.query<Record<string, unknown>>(
        `SELECT * FROM product_reviews WHERE customer_id = $1 ORDER BY created_at DESC`,
        [cid]
      ),
      this.listWishlist(cid),
    ]);

    return {
      exportedAtIso: new Date().toISOString(),
      customer: {
        customerId: String(cust["customer_id"]),
        email: String(cust["email"]),
        fullName: String(cust["full_name"]),
        defaultChannelSlug: String(cust["default_channel_slug"]),
        currencyCode: String(cust["currency_code"]),
        storeCreditBalance: BigInt(String(balRes.rows[0]?.balance_after ?? "0")),
        createdAt: String(cust["created_at"]),
        anonymizedAt: cust["anonymized_at"] ? String(cust["anonymized_at"]) : null,
      },
      addresses: addrRes.rows,
      orders: ordRes.rows.map((o) => ({
        orderId: String(o["id"]),
        orderNumber: o["order_number"] ? String(o["order_number"]) : null,
        channelSlug: String(o["channel_slug"]),
        currencyCode: String(o["currency_code"]),
        totalGrossAmount: BigInt(String(o["total_gross_amount"] ?? "0")),
        paymentStatus: String(o["payment_status"]),
        fulfillmentStatus: String(o["fulfillment_status"] ?? "UNFULFILLED"),
        createdAt: String(o["created_at"]),
      })),
      rmaRequests: rmaRes.rows,
      reviews: revRes.rows.map(mapReviewRow),
      wishlist,
    };
  }

  /**
   * Executes GDPR Right-to-Erasure anonymization atomically:
   * - Scrubs PII from `customers`, `customer_credentials`, `customer_addresses`,
   *   `customer_wishlists`, `orders` shipping/billing snapshots, and `product_reviews.author_name`.
   * - Increments `session_version` and disables login so all active JWT/HMAC tokens are revoked immediately.
   * - Strictly preserves immutable order totals, `order_lines`, and `ledger_journal_entries` for tax/SOX compliance.
   */
  async anonymizeCustomerAccount(input: {
    readonly customerId: string;
    readonly reason?: string;
  }): Promise<CustomerGdprAnonymizeResult> {
    const cid = input.customerId.trim();
    const reason = input.reason?.trim() || "Customer GDPR right-to-erasure request";
    const nowIso = new Date().toISOString();
    const anonHash = createHash("sha256").update(`${cid}:${nowIso}`).digest("hex").slice(0, 16);
    const anonymizedEmail = `deleted+${anonHash}@anonymized.local`;

    return await this.pool.withTransaction(async (tx) => {
      const custRes = await tx.query<{ customer_id: string }>(
        `SELECT customer_id FROM customers WHERE customer_id = $1 FOR UPDATE`,
        [cid]
      );
      if (!custRes.rows[0]) {
        throw new B2cGrowthError(404, "Customer not found");
      }

      await tx.query(
        `UPDATE customers
         SET email = $1,
             full_name = 'Deleted Customer',
             anonymized_at = $2::timestamptz,
             gdpr_erasure_reason = $3,
             updated_at = $2::timestamptz
         WHERE customer_id = $4`,
        [anonymizedEmail, nowIso, reason, cid]
      );

      await tx.query(
        `UPDATE customer_credentials
         SET email = $1,
             is_active = false,
             session_version = session_version + 1,
             updated_at = $2::timestamptz
         WHERE customer_id = $3`,
        [anonymizedEmail, nowIso, cid]
      );

      const delAddr = await tx.query<{ address_id: string }>(
        `DELETE FROM customer_addresses WHERE customer_id = $1 RETURNING address_id`,
        [cid]
      );
      const delWish = await tx.query<{ id: string }>(
        `DELETE FROM customer_wishlists WHERE customer_id = $1 RETURNING id`,
        [cid]
      );
      await tx.query(`DELETE FROM customer_password_reset_tokens WHERE customer_id = $1`, [cid]);
      await tx.query(
        `UPDATE product_reviews SET author_name = 'Deleted User', updated_at = $1::timestamptz WHERE customer_id = $2`,
        [nowIso, cid]
      );

      // Scrub PII on orders while keeping financial totals & ledger entries intact
      const ordRes = await tx.query<{ id: string; payload_json: string | null }>(
        `SELECT id, payload_json FROM orders WHERE customer_id = $1 FOR UPDATE`,
        [cid]
      );
      for (const ord of ordRes.rows) {
        let scrubbedPayload = ord.payload_json;
        if (ord.payload_json) {
          const parsed = deserializeWithBigInt<OrderRecord>(ord.payload_json);
          const scrubbed: OrderRecord = {
            ...parsed,
            guestEmail: undefined,
            shippingAddress: undefined,
            billingAddress: undefined,
          };
          scrubbedPayload = serializeWithBigInt(scrubbed);
        }
        await tx.query(
          `UPDATE orders
           SET guest_email = NULL,
               guest_access_token_hash = NULL,
               shipping_address_json = NULL,
               billing_address_json = NULL,
               payload_json = $1::jsonb,
               updated_at = $2::timestamptz
           WHERE id = $3`,
          [scrubbedPayload, nowIso, ord.id]
        );
      }

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "customer.gdpr_anonymized",
            aggregateType: "Customer",
            aggregateId: cid,
            channelSlug: "global",
            payload: {
              customerId: cid,
              anonymizedAt: nowIso,
              scrubbedOrdersCount: ordRes.rows.length,
            },
          },
          tx
        );
      }

      return {
        customerId: cid,
        anonymizedEmail,
        anonymizedAt: nowIso,
        scrubbedOrdersCount: ordRes.rows.length,
        removedAddressesCount: delAddr.rows.length,
        removedWishlistCount: delWish.rows.length,
      };
    });
  }

  // --------------------------------------------------------------------------
  // 4. 2-Wave Abandoned Cart Recall Scanner (1h / 24h)
  // --------------------------------------------------------------------------

  async scanAbandonedCarts(options?: {
    readonly nowMs?: number;
    readonly wave1DelayMs?: number;
    readonly wave2DelayMs?: number;
    readonly limit?: number;
  }): Promise<AbandonedCartScanResult> {
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const wave1DelayMs = Math.max(60_000, options?.wave1DelayMs ?? 60 * 60_000); // 1 hour
    const wave2DelayMs = Math.max(wave1DelayMs + 60_000, options?.wave2DelayMs ?? 24 * 60 * 60_000); // 24 hours
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(options?.limit ?? 100)));

    const cartsRes = await this.pool.query<{
      cart_id: string;
      channel_slug: string;
      currency_code: string;
      customer_id: string | null;
      customer_email?: string | null;
      updated_at: string;
    }>(
      `SELECT cart_id, channel_slug, currency_code, customer_id, customer_email, updated_at
       FROM carts
       WHERE status = 'ACTIVE'
       ORDER BY updated_at ASC
       LIMIT $1`,
      [safeLimit]
    );

    let wave1EnqueuedCount = 0;
    let wave2EnqueuedCount = 0;
    let skippedConvertedCount = 0;
    const recalledCartIds: string[] = [];

    for (const cart of cartsRes.rows) {
      const updatedAtMs = Date.parse(cart.updated_at);
      if (Number.isNaN(updatedAtMs)) continue;
      const idleMs = nowMs - updatedAtMs;
      if (idleMs < wave1DelayMs) continue;

      const linesRes = await this.pool.query<{
        quantity: string | number;
        base_unit_price: string;
      }>(`SELECT quantity, base_unit_price FROM cart_lines WHERE cart_id = $1`, [cart.cart_id]);
      if (linesRes.rows.length === 0) continue;

      let recipientEmail = cart.customer_email?.trim().toLowerCase() || "";
      if (!recipientEmail && cart.customer_id) {
        const cRes = await this.pool.query<{ email: string; anonymized_at?: string | null }>(
          `SELECT email, anonymized_at FROM customers WHERE customer_id = $1`,
          [cart.customer_id]
        );
        if (cRes.rows[0] && !cRes.rows[0].anonymized_at) {
          recipientEmail = cRes.rows[0].email.trim().toLowerCase();
        }
      }
      if (!recipientEmail || !recipientEmail.includes("@")) continue;

      // Automatically skip if this customer already placed a newer order in this channel
      if (cart.customer_id) {
        const recentOrderRes = await this.pool.query<{ id: string }>(
          `SELECT id FROM orders
           WHERE customer_id = $1 AND channel_slug = $2 AND created_at > $3::timestamptz
           LIMIT 1`,
          [cart.customer_id, cart.channel_slug, cart.updated_at]
        );
        if (recentOrderRes.rows.length > 0) {
          skippedConvertedCount += 1;
          continue;
        }
      }

      const priorReminders = await this.pool.query<{ wave: string | number }>(
        `SELECT wave FROM abandoned_cart_reminders WHERE cart_id = $1`,
        [cart.cart_id]
      );
      const sentWaves = new Set(priorReminders.rows.map((r) => Number(r.wave)));
      const targetWave: 1 | 2 | null =
        idleMs >= wave2DelayMs && !sentWaves.has(2)
          ? 2
          : !sentWaves.has(1)
            ? 1
            : null;
      if (!targetWave) continue;

      const cartTotalMinor = linesRes.rows.reduce(
        (sum, l) => sum + BigInt(l.base_unit_price) * BigInt(Number(l.quantity)),
        0n
      );

      await this.pool.withTransaction(async (tx) => {
        const remId = `acr_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const ins = await tx.query<{ id: string }>(
          `INSERT INTO abandoned_cart_reminders (
             id, cart_id, wave, recipient_email, channel_slug,
             cart_total_minor, currency_code, sent_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
           ON CONFLICT (cart_id, wave) DO NOTHING
           RETURNING id`,
          [
            remId,
            cart.cart_id,
            targetWave,
            recipientEmail,
            cart.channel_slug,
            cartTotalMinor.toString(),
            cart.currency_code,
            nowIso,
          ]
        );
        if (ins.rows.length === 0) return;

        let outboxEventId: string | null = null;
        if (this.outbox) {
          const evt = await this.outbox.enqueue(
            {
              eventType: "cart.abandoned.v1",
              aggregateType: "Cart",
              aggregateId: cart.cart_id,
              channelSlug: cart.channel_slug,
              payload: {
                cartId: cart.cart_id,
                wave: targetWave,
                email: recipientEmail,
                customerId: cart.customer_id,
                channelSlug: cart.channel_slug,
                currencyCode: cart.currency_code,
                cartTotalMinor: cartTotalMinor.toString(),
                itemCount: linesRes.rows.reduce((s, l) => s + Number(l.quantity), 0),
              },
              nowIso,
            },
            tx
          );
          outboxEventId = evt.id;
          await tx.query(
            `UPDATE abandoned_cart_reminders SET outbox_event_id = $1 WHERE id = $2`,
            [outboxEventId, remId]
          );
        }

        if (targetWave === 1) wave1EnqueuedCount += 1;
        else wave2EnqueuedCount += 1;
        recalledCartIds.push(cart.cart_id);
      });
    }

    return {
      scannedCartsCount: cartsRes.rows.length,
      wave1EnqueuedCount,
      wave2EnqueuedCount,
      skippedConvertedCount,
      recalledCartIds,
    };
  }

  // --------------------------------------------------------------------------
  // 5. B2C Executive BI Metrics (GMV / AOV / CVR / Gross Margin / Return Rate)
  // --------------------------------------------------------------------------

  async getB2cBusinessMetrics(options?: {
    readonly channelSlug?: string;
    readonly currencyCode?: string;
  }): Promise<B2cBusinessMetricsReport> {
    const filterChannel =
      options?.channelSlug && options.channelSlug !== "ALL"
        ? options.channelSlug.trim().toLowerCase()
        : null;

    const ordersRes = filterChannel
      ? await this.pool.query<{
          id: string;
          customer_id: string | null;
          currency_code: string;
          total_gross_amount: string;
          subtotal_net_amount?: string | null;
          fulfillment_status: string | null;
          payment_status: string;
        }>(
          `SELECT id, customer_id, currency_code, total_gross_amount, subtotal_net_amount,
                  fulfillment_status, payment_status
           FROM orders WHERE channel_slug = $1`,
          [filterChannel]
        )
      : await this.pool.query<{
          id: string;
          customer_id: string | null;
          currency_code: string;
          total_gross_amount: string;
          subtotal_net_amount?: string | null;
          fulfillment_status: string | null;
          payment_status: string;
        }>(
          `SELECT id, customer_id, currency_code, total_gross_amount, subtotal_net_amount,
                  fulfillment_status, payment_status
           FROM orders`
        );

    let orderCount = 0;
    let cancelledOrderCount = 0;
    let guestOrderCount = 0;
    let memberOrderCount = 0;
    let gmvGrossMinor = 0n;
    const activeOrderIds = new Set<string>();
    let detectedCurrency = options?.currencyCode?.trim().toUpperCase() || "";

    for (const o of ordersRes.rows) {
      if (!detectedCurrency && o.currency_code) {
        detectedCurrency = o.currency_code.trim().toUpperCase();
      }
      if (o.fulfillment_status === "CANCELLED" || o.payment_status === "VOIDED") {
        cancelledOrderCount += 1;
        continue;
      }
      orderCount += 1;
      activeOrderIds.add(o.id);
      gmvGrossMinor += BigInt(o.total_gross_amount || "0");
      if (o.customer_id) memberOrderCount += 1;
      else guestOrderCount += 1;
    }

    const returnsRes = filterChannel
      ? await this.pool.query<{ order_id: string; total_refund_gross_amount: string }>(
          `SELECT order_id, total_refund_gross_amount FROM order_returns WHERE channel_slug = $1`,
          [filterChannel]
        )
      : await this.pool.query<{ order_id: string; total_refund_gross_amount: string }>(
          `SELECT order_id, total_refund_gross_amount FROM order_returns`
        );
    let refundedGrossMinor = 0n;
    const returnedOrders = new Set<string>();
    for (const r of returnsRes.rows) {
      refundedGrossMinor += BigInt(r.total_refund_gross_amount || "0");
      returnedOrders.add(r.order_id);
    }
    const returnedOrderCount = returnedOrders.size;
    const netSalesMinor =
      gmvGrossMinor > refundedGrossMinor ? gmvGrossMinor - refundedGrossMinor : 0n;
    const aovMinor = orderCount > 0 ? gmvGrossMinor / BigInt(orderCount) : 0n;
    const returnRateBps =
      orderCount > 0 ? Math.round((returnedOrderCount * 10_000) / orderCount) : 0;

    // Cart conversion rate (checked out carts / total carts)
    const cartsRes = filterChannel
      ? await this.pool.query<{ status: string }>(
          `SELECT status FROM carts WHERE channel_slug = $1`,
          [filterChannel]
        )
      : await this.pool.query<{ status: string }>(`SELECT status FROM carts`);
    const totalCartsCount = cartsRes.rows.length;
    const checkedOutCartsCount = cartsRes.rows.filter((c) => c.status === "CHECKED_OUT").length;
    const conversionRateBps =
      totalCartsCount > 0 ? Math.round((checkedOutCartsCount * 10_000) / totalCartsCount) : 0;

    // Estimated gross margin across order_lines where cost_amount is configured
    const costBySku = new Map<string, bigint>();
    const varsCostRes = await this.pool.query<{ sku: string; cost_amount: string | null }>(
      `SELECT v.sku, l.cost_amount
       FROM variant_channel_listings l
       JOIN product_variants v ON v.id = l.variant_id
       WHERE l.cost_amount IS NOT NULL`
    );
    for (const vc of varsCostRes.rows) {
      if (vc.cost_amount !== null) {
        costBySku.set(vc.sku, BigInt(vc.cost_amount));
      }
    }

    let estimatedGrossMarginBps: number | null = null;
    if (costBySku.size > 0 && activeOrderIds.size > 0) {
      const linesRes = filterChannel
        ? await this.pool.query<{
            order_id: string;
            variant_id: string;
            quantity: string | number;
            net_amount: string;
          }>(
            `SELECT order_id, variant_id, quantity, net_amount FROM order_lines WHERE channel_slug = $1`,
            [filterChannel]
          )
        : await this.pool.query<{
            order_id: string;
            variant_id: string;
            quantity: string | number;
            net_amount: string;
          }>(`SELECT order_id, variant_id, quantity, net_amount FROM order_lines`);

      let trackedNetRevenue = 0n;
      let trackedCogs = 0n;
      for (const l of linesRes.rows) {
        if (!activeOrderIds.has(l.order_id)) continue;
        const unitCost = costBySku.get(l.variant_id);
        if (unitCost === undefined) continue;
        trackedNetRevenue += BigInt(l.net_amount || "0");
        trackedCogs += unitCost * BigInt(Number(l.quantity));
      }
      if (trackedNetRevenue > 0n) {
        const profit = trackedNetRevenue - trackedCogs;
        estimatedGrossMarginBps = Number((profit * 10_000n) / trackedNetRevenue);
      }
    }

    return {
      channelSlug: filterChannel ?? "ALL",
      currencyCode: detectedCurrency || "USD",
      orderCount,
      cancelledOrderCount,
      returnedOrderCount,
      guestOrderCount,
      memberOrderCount,
      gmvGrossMinor,
      netSalesMinor,
      refundedGrossMinor,
      aovMinor,
      totalCartsCount,
      checkedOutCartsCount,
      conversionRateBps,
      returnRateBps,
      estimatedGrossMarginBps,
      computedAtIso: new Date().toISOString(),
    };
  }
}
