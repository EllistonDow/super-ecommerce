import { createHash } from "node:crypto";
import {
  calculateCart,
  type CandidateOrderDiscount,
  type CartCalculationResult,
  type TaxInclusionMode,
} from "@super-ecommerce/kernel";
import {
  deserializeWithBigInt, serializeWithBigInt,
  type AllocationStrategy, type PgPoolLike, type PgQueryable, type PgTxClient, type StockAvailabilityMode,
} from "@super-ecommerce/db";
import {
  InsufficientStockError, type OrderRecord, type PgDiscountsAndVouchersService,
  type PgDoubleEntryLedgerService, type PgMsiInventoryService,
  type PgOrdersRepository, type PgStripePaymentIntentService, type PgTransactionalOutboxService,
  type ShipmentSlice,
} from "@super-ecommerce/core";

export interface ProductionCheckoutPolicy {
  readonly channelSlug: string;
  readonly taxRateBps: number;
  readonly shippingMinor: bigint;
}

const QUOTE_TTL_MS = 15 * 60_000;
const MAX_STRIPE_AMOUNT = 99_999_999n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function productionCheckoutPolicyFromEnv(env: NodeJS.ProcessEnv): ProductionCheckoutPolicy | undefined {
  const channelSlug = env["SUPER_CHECKOUT_CHANNEL"]?.trim();
  const tax = env["SUPER_CHECKOUT_TAX_RATE_BPS"]?.trim();
  const shipping = env["SUPER_CHECKOUT_SHIPPING_MINOR"]?.trim();
  if (!channelSlug || !tax || !shipping || !/^\d{1,5}$/.test(tax) || !/^\d{1,8}$/.test(shipping)) return;
  const taxRateBps = Number(tax);
  if (taxRateBps > 10_000) return;
  return { channelSlug, taxRateBps, shippingMinor: BigInt(shipping) };
}

export class ProductionCheckoutError extends Error {
  readonly status: 404 | 409 | 422 | 502 | 503;

  constructor(status: ProductionCheckoutError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

interface CheckoutRow {
  checkout_id: string;
  cart_id: string;
  customer_id: string;
  channel_slug: string;
  pricing_json: unknown;
  stock_availability_mode: StockAvailabilityMode;
  allocation_strategy: AllocationStrategy;
  expires_at: string;
  payment_intent_id: string | null;
  allocations_json: unknown;
  order_id: string | null;
  canceled_at: string | null;
  payment_blocked: boolean | string;
  voucher_code?: string | null;
  voucher_consumed?: boolean | string;
}

function isTrueFlag(value: boolean | string | undefined | null) {
  return value === true || value === "true" || value === "t";
}

function blockedPayment(quote: CheckoutRow) {
  return isTrueFlag(quote.payment_blocked);
}

interface CartRow { cart_id: string; channel_slug: string; status: string; voucher_code?: string | null }
interface ChannelRow {
  id: string;
  currency_code: string;
  tax_inclusion_mode: TaxInclusionMode;
  stock_availability_mode: StockAvailabilityMode;
  allocation_strategy: AllocationStrategy;
}

function storedJson<T>(value: unknown): T {
  return deserializeWithBigInt<T>(typeof value === "string" ? value : JSON.stringify(value));
}

export class ProductionCheckoutService {
  private readonly deps: {
    pool: PgPoolLike;
    payments: PgStripePaymentIntentService;
    inventory: PgMsiInventoryService;
    orders: PgOrdersRepository;
    ledger: PgDoubleEntryLedgerService;
    outbox: PgTransactionalOutboxService;
    discounts?: PgDiscountsAndVouchersService;
  };
  private readonly policy?: ProductionCheckoutPolicy;

  constructor(deps: ProductionCheckoutService["deps"], policy?: ProductionCheckoutPolicy) {
    this.deps = deps;
    this.policy = policy;
  }

  private readCheckout(checkoutId: string, customerId: string, runner: PgQueryable = this.deps.pool, lock = false) {
    return runner.query<CheckoutRow>(
      `SELECT * FROM production_checkouts WHERE checkout_id = $1 AND customer_id = $2${lock ? " FOR UPDATE" : ""}`,
      [checkoutId, customerId],
    ).then((res) => res.rows[0]);
  }

  private activeCart(cartId: string, customerId: string, runner: PgQueryable, lock = false) {
    return runner.query<CartRow>(
      `SELECT cart_id, channel_slug, status, voucher_code FROM carts
       WHERE cart_id = $1 AND customer_id = $2 AND status = 'ACTIVE'${lock ? " FOR UPDATE" : ""}`,
      [cartId, customerId],
    ).then((res) => res.rows[0]);
  }

  private async createQuote(input: { checkoutId: string; cartId: string; customerId: string }, policy: ProductionCheckoutPolicy) {
    return this.deps.pool.withTransaction(async (tx) => {
      const cart = await this.activeCart(input.cartId, input.customerId, tx);
      if (!cart) throw new ProductionCheckoutError(404, "Active cart not found");
      if (cart.channel_slug !== policy.channelSlug) throw new ProductionCheckoutError(422, "Checkout is not available for this channel");
      const { rows: [channel] } = await tx.query<ChannelRow>(
        `SELECT id, currency_code, tax_inclusion_mode, stock_availability_mode, allocation_strategy
         FROM channels WHERE slug = $1 AND is_active = true`, [policy.channelSlug],
      );
      if (!channel) throw new ProductionCheckoutError(422, "Checkout is not available for this channel");
      const { rows: lines } = await tx.query<{ variant_id: string; quantity: string | number }>(
        `SELECT variant_id, quantity FROM cart_lines WHERE cart_id = $1 ORDER BY variant_id ASC LIMIT 101`, [cart.cart_id],
      );
      if (lines.length < 1 || lines.length > 100 || lines.some((line) => !UUID.test(line.variant_id) ||
        !Number.isSafeInteger(Number(line.quantity)) || Number(line.quantity) < 1 || Number(line.quantity) > 10_000)) {
        throw new ProductionCheckoutError(422, "Cart must contain valid catalog variants and quantities");
      }
      const variantIds = lines.map((line) => line.variant_id);
      const placeholders = variantIds.map((_, i) => `$${i + 2}`).join(", ");
      const { rows: prices } = await tx.query<{ variant_id: string; sku: string; price_amount: string }>(
        `SELECT l.variant_id, v.sku, l.price_amount
         FROM variant_channel_listings l JOIN product_variants v ON v.id = l.variant_id
         WHERE l.channel_id = $1 AND l.is_published = true AND l.variant_id IN (${placeholders})`,
        [channel.id, ...variantIds],
      );
      const byVariant = new Map(prices.map((price) => [price.variant_id, price]));
      const kernelLines = lines.map((line) => {
        const price = byVariant.get(line.variant_id);
        if (!price || price.price_amount == null) {
          throw new ProductionCheckoutError(422, "A cart variant is not published in this channel");
        }
        const baseUnitPrice = BigInt(price.price_amount);
        if (baseUnitPrice > MAX_STRIPE_AMOUNT) {
          throw new ProductionCheckoutError(422, "Checkout total is outside the supported payment range");
        }
        return {
          lineId: `line_${line.variant_id}`,
          variantId: price.sku,
          quantity: Number(line.quantity),
          baseUnitPrice,
          taxRateBps: policy.taxRateBps,
        };
      });
      const baseCalcInput = {
        currencyCode: channel.currency_code,
        taxMode: channel.tax_inclusion_mode,
        shippingBaseAmount: policy.shippingMinor,
        shippingTaxRateBps: policy.taxRateBps,
        lines: kernelLines,
      };
      let appliedVoucherCode: string | null = null;
      let candidateOrderDiscounts: CandidateOrderDiscount[] | undefined;
      if (cart.voucher_code && this.deps.discounts) {
        const preDiscount = calculateCart(baseCalcInput);
        const resolved = await this.deps.discounts.resolveActiveVoucherForCart({
          code: cart.voucher_code,
          channelSlug: policy.channelSlug,
          subtotalNetAmount: preDiscount.subtotalNetAmount,
        }, tx);
        if (!resolved.valid || !resolved.voucher || !resolved.discountRecord) {
          throw new ProductionCheckoutError(
            422,
            `Cart voucher '${cart.voucher_code}' is not eligible (${resolved.reason ?? "INVALID"})`,
          );
        }
        appliedVoucherCode = resolved.voucher.code;
        candidateOrderDiscounts = [resolved.discountRecord];
      }
      const pricing = calculateCart(
        candidateOrderDiscounts ? { ...baseCalcInput, candidateOrderDiscounts } : baseCalcInput,
      );
      if (pricing.totalGrossAmount <= 0n || pricing.totalGrossAmount > MAX_STRIPE_AMOUNT) {
        throw new ProductionCheckoutError(422, "Checkout total is outside the supported payment range");
      }
      await tx.query(
        `INSERT INTO production_checkouts (checkout_id, cart_id, customer_id, channel_slug, pricing_json,
                                            stock_availability_mode, allocation_strategy, expires_at, voucher_code)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::timestamptz, $9)
         ON CONFLICT (checkout_id) DO NOTHING`,
        [input.checkoutId, input.cartId, input.customerId, policy.channelSlug, serializeWithBigInt(pricing),
          channel.stock_availability_mode, channel.allocation_strategy, new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
          appliedVoucherCode],
      );
      const quote = await this.readCheckout(input.checkoutId, input.customerId, tx);
      if (!quote) throw new Error("Checkout quote was not persisted");
      return quote;
    });
  }

  async createIntent(input: { cartId: string; customerId: string; retryKey: string }) {
    const policy = this.policy;
    const { payments, pool } = this.deps;
    if (!policy || !payments.isLiveStripeConfigured()) throw new ProductionCheckoutError(503, "Production checkout is not configured");
    const checkoutId = `pc_${createHash("sha256").update(JSON.stringify([input.customerId, input.retryKey])).digest("hex")}`;
    const quote = await this.readCheckout(checkoutId, input.customerId) ?? await this.createQuote({ ...input, checkoutId }, policy);
    if (quote.cart_id !== input.cartId) throw new ProductionCheckoutError(409, "Retry key belongs to a different cart");
    if (quote.canceled_at || blockedPayment(quote) || (!quote.allocations_json && !(Date.parse(quote.expires_at) > Date.now()))) {
      throw new ProductionCheckoutError(409, "Checkout quote is no longer valid");
    }
    const pricing = storedJson<CartCalculationResult>(quote.pricing_json);
    const intent = await payments.createPaymentIntent({
      idempotencyKey: checkoutId, checkoutId, customerId: input.customerId, channelSlug: quote.channel_slug,
      amount: pricing.totalGrossAmount, currencyCode: pricing.currencyCode, captureMethod: "manual", confirmImmediately: false,
    }).catch(() => { throw new ProductionCheckoutError(502, "Payment provider could not prepare the checkout; retry with the same key"); });
    if (intent.providerMode !== "STRIPE_LIVE_API" || intent.checkoutId !== checkoutId || intent.customerId !== input.customerId ||
      intent.channelSlug !== quote.channel_slug || intent.captureMethod !== "manual" ||
      intent.amount !== pricing.totalGrossAmount || intent.currencyCode !== pricing.currencyCode) {
      throw new ProductionCheckoutError(409, "Payment intent does not match the checkout quote");
    }
    const bound = await pool.query<{ checkout_id: string }>(
      `UPDATE production_checkouts SET payment_intent_id = $1
       WHERE checkout_id = $2 AND (payment_intent_id IS NULL OR payment_intent_id = $1)
         AND payment_blocked = false AND canceled_at IS NULL
       RETURNING checkout_id`,
      [intent.paymentIntentId, checkoutId],
    );
    if (!bound.rows.length) throw new ProductionCheckoutError(409, "Checkout quote is no longer available for this payment intent");
    return { checkoutId, paymentIntentId: intent.paymentIntentId, clientSecret: intent.clientSecret,
      amount: pricing.totalGrossAmount, currencyCode: pricing.currencyCode, pricing,
      voucherCode: quote.voucher_code ?? undefined, expiresAt: new Date(quote.expires_at).toISOString() };
  }

  private async boundCheckout(input: SettlementInput, tx?: PgTxClient) {
    const quote = await this.readCheckout(input.checkoutId, input.customerId, tx, tx !== undefined);
    if (!quote || !quote.payment_intent_id || quote.payment_intent_id !== input.paymentIntentId) {
      throw new ProductionCheckoutError(404, "Checkout payment not found");
    }
    return quote;
  }

  private async orderFor(quote: CheckoutRow, tx?: PgTxClient): Promise<OrderRecord> {
    const order = quote.order_id && await this.deps.orders.getOrder(quote.order_id, tx);
    if (!order || order.order.customerId !== quote.customer_id) throw new Error("Committed checkout order is missing");
    return order.order;
  }

  private async prepare(input: SettlementInput, pricing: CartCalculationResult, alreadyCaptured: boolean) {
    const { pool, inventory } = this.deps;
    return pool.withTransaction(async (tx) => {
      const quote = await this.boundCheckout(input, tx);
      if (quote.order_id) return quote;
      if (quote.canceled_at || blockedPayment(quote)) throw new ProductionCheckoutError(409, "Payment is no longer available for checkout");
      if (quote.allocations_json) return quote;
      if (alreadyCaptured || !(Date.parse(quote.expires_at) > Date.now())) {
        throw new ProductionCheckoutError(409, "Checkout was not prepared for capture or the quote expired");
      }
      // Serialize different quotes for the same cart before stock preparation. The unique
      // prepared-cart index is the database backstop for the check under this row lock.
      const cart = await this.activeCart(quote.cart_id, quote.customer_id, tx, true);
      if (!cart) throw new ProductionCheckoutError(409, "Cart is no longer active");
      const { rows } = await tx.query(
        `SELECT checkout_id FROM production_checkouts WHERE cart_id = $1 AND allocations_json IS NOT NULL LIMIT 1`, [quote.cart_id],
      );
      if (rows.length) throw new ProductionCheckoutError(409, "Cart already has a prepared payment");
      let voucherConsumed = isTrueFlag(quote.voucher_consumed);
      if (quote.voucher_code && !voucherConsumed && this.deps.discounts) {
        const consumed = await this.deps.discounts.consumeVoucherUsage(quote.voucher_code, tx);
        if (!consumed) {
          throw new ProductionCheckoutError(409, `Voucher '${quote.voucher_code}' usage limit reached or inactive`);
        }
        voucherConsumed = true;
      }
      const { allocations } = await inventory.allocateForCheckout({
        demands: pricing.lines.map(({ lineId, variantId, quantity }) => ({ lineId, variantId, quantity })),
        availabilityMode: quote.stock_availability_mode,
        strategy: quote.allocation_strategy,
      }, tx).catch((error) => {
        if (error instanceof InsufficientStockError) throw new ProductionCheckoutError(409, "Insufficient stock for this checkout");
        throw error;
      });
      await tx.query(
        `UPDATE production_checkouts SET allocations_json = $1::jsonb, voucher_consumed = $2 WHERE checkout_id = $3`,
        [serializeWithBigInt(allocations), voucherConsumed, quote.checkout_id],
      );
      return quote;
    });
  }

  private async releaseCanceled(input: SettlementInput) {
    await this.deps.pool.withTransaction(async (tx) => {
      const quote = await this.boundCheckout(input, tx);
      if (quote.order_id || quote.canceled_at) return;
      if (quote.allocations_json) {
        await this.deps.inventory.releaseAllocations(storedJson<ShipmentSlice[]>(quote.allocations_json), tx);
      }
      if (quote.voucher_code && isTrueFlag(quote.voucher_consumed) && this.deps.discounts) {
        await this.deps.discounts.releaseVoucherUsage(quote.voucher_code, tx);
      }
      await tx.query(
        `UPDATE production_checkouts
         SET allocations_json = NULL, voucher_consumed = false, canceled_at = $1::timestamptz
         WHERE checkout_id = $2`,
        [new Date().toISOString(), quote.checkout_id],
      );
    });
  }

  async complete(input: SettlementInput): Promise<OrderRecord> {
    const { pool, payments, orders, ledger, outbox } = this.deps;
    const quote = await this.boundCheckout(input);
    if (quote.order_id) return this.orderFor(quote);
    if (quote.canceled_at || blockedPayment(quote)) throw new ProductionCheckoutError(409, "Payment is no longer available for checkout");
    if (!payments.isLiveStripeConfigured()) throw new ProductionCheckoutError(503, "Production payment provider is not configured");

    const pricing = storedJson<CartCalculationResult>(quote.pricing_json);
    const amount = pricing.totalGrossAmount;
    const readPayment = async () => {
      const payment = await payments.readCheckoutPayment(input.paymentIntentId).catch(() => {
        throw new ProductionCheckoutError(502, "Payment status could not be verified; retry the same checkout");
      });
      if (payment.status === "canceled") {
        await this.releaseCanceled(input);
        throw new ProductionCheckoutError(409, "Payment was canceled");
      }
      return payment;
    };
    const matches = (payment: Awaited<ReturnType<typeof readPayment>>) =>
      payment.captureMethod === "manual" && payment.amount === amount && payment.currencyCode === pricing.currencyCode;
    let payment = await readPayment();
    if (!matches(payment) || (payment.status !== "succeeded" &&
      (payment.status !== "requires_capture" || payment.capturable !== amount || payment.received !== 0n))) {
      throw new ProductionCheckoutError(409, "Payment authorization does not match the checkout quote");
    }
    const prepared = await this.prepare(input, pricing, payment.status === "succeeded");
    if (prepared.order_id) return this.orderFor(prepared);
    if (payment.status === "requires_capture") {
      // Do not hold SQL locks during the provider call. A lost response leaves durable
      // allocations; retry reads Stripe first and uses the same capture idempotency key.
      await payments.captureCheckoutPayment(input.paymentIntentId, amount).catch(() => {
        throw new ProductionCheckoutError(502, "Capture result is uncertain; retry the same checkout");
      });
      payment = await readPayment();
    }
    if (!matches(payment) || payment.status !== "succeeded" || payment.received !== amount || !payment.matchingCharge) {
      throw new ProductionCheckoutError(409, "Captured payment does not match the checkout quote");
    }

    return pool.withTransaction(async (tx) => {
      const locked = await this.boundCheckout(input, tx);
      if (locked.order_id) return this.orderFor(locked, tx);
      if (locked.canceled_at || blockedPayment(locked)) {
        throw new ProductionCheckoutError(409, "Payment is no longer available for checkout");
      }
      if (!locked.allocations_json) throw new ProductionCheckoutError(409, "Checkout is not prepared");
      const createdAt = new Date().toISOString();
      const order: OrderRecord = {
        orderId: `ord_${locked.checkout_id}`, checkoutId: locked.checkout_id, customerId: locked.customer_id,
        channelSlug: locked.channel_slug, currencyCode: pricing.currencyCode, pricing,
        shipments: storedJson<ShipmentSlice[]>(locked.allocations_json), createdAt,
        paymentStatus: "CAPTURED", fulfillmentStatus: "UNFULFILLED",
        paymentTransactionId: input.paymentIntentId, paymentCapturedAmount: amount,
      };
      const consumed = await tx.query(
        `UPDATE payment_intents SET order_id = $1, status = 'succeeded', amount_received = $2,
                                    amount_capturable = 0, updated_at = $3::timestamptz
         WHERE payment_intent_id = $4 AND checkout_id = $5 AND customer_id = $6 AND order_id IS NULL
           AND provider_mode = 'STRIPE_LIVE_API' AND amount = $2 AND currency_code = $7 AND amount_refunded = 0
         RETURNING payment_intent_id`,
        [order.orderId, amount.toString(), createdAt, input.paymentIntentId, input.checkoutId, input.customerId, pricing.currencyCode],
      );
      if (!consumed.rows.length) throw new ProductionCheckoutError(409, "Payment cannot be consumed for this checkout");
      await orders.upsertOrder(order, { insertOnly: true }, tx);
      await ledger.recordOrderCaptureJournal(order, tx);
      await outbox.enqueue({
        eventType: "order.created", aggregateType: "Order", aggregateId: order.orderId, channelSlug: order.channelSlug,
        payload: { orderId: order.orderId, checkoutId: order.checkoutId, totalGrossAmount: amount.toString(),
          shipmentCount: new Set(order.shipments.map(({ warehouseId }) => warehouseId)).size },
      }, tx);
      await tx.query(`UPDATE carts SET status = 'CHECKED_OUT', updated_at = $1::timestamptz WHERE cart_id = $2`, [createdAt, locked.cart_id]);
      await tx.query(`UPDATE production_checkouts SET order_id = $1 WHERE checkout_id = $2`, [order.orderId, locked.checkout_id]);
      return order;
    });
  }
}

interface SettlementInput {
  readonly checkoutId: string;
  readonly paymentIntentId: string;
  readonly customerId: string;
}
