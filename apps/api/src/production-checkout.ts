import { createHash, randomBytes } from "node:crypto";
import {
  calculateCart,
  type CandidateOrderDiscount,
  type CartCalculationResult,
  type PriceTier,
  type TaxInclusionMode,
} from "@super-ecommerce/kernel";
import {
  deserializeWithBigInt, serializeWithBigInt,
  type AllocationStrategy, type PgPoolLike, type PgQueryable, type PgTxClient, type StockAvailabilityMode,
} from "@super-ecommerce/db";
import {
  computeOrderLoyaltyBasePoints,
  generateHumanReadableOrderNumber,
  GiftCardError,
  InsufficientStockError,
  type OrderAddressSnapshot,
  type OrderRecord,
  type PgCustomersService,
  type PgCustomerSegmentsService,
  type PgDiscountsAndVouchersService,
  type PgDoubleEntryLedgerService,
  type PgGiftCardService,
  type PgLoyaltyProgramService,
  type PgMsiInventoryService,
  type PgOrdersRepository,
  type PgShippingAndTaxService,
  type PgStripePaymentIntentService,
  type PgTransactionalOutboxService,
  type ShipmentSlice,
  type ShippingRatePort,
  type TaxCalculatorPort,
} from "@super-ecommerce/core";

export interface ProductionCheckoutPolicy {
  /** Single channel slug, or `"*"` to accept any active channel with `checkout_enabled = true`. */
  readonly channelSlug: string;
  readonly taxRateBps: number;
  readonly shippingMinor: bigint;
  readonly minMarginBps?: number;
  readonly allowAllActiveChannels?: boolean;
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
  const rawMargin = env["SUPER_CHECKOUT_MIN_MARGIN_BPS"]?.trim();
  const minMarginBps = rawMargin && /^\d{1,4}$/.test(rawMargin) ? Number(rawMargin) : undefined;
  return {
    channelSlug,
    taxRateBps,
    shippingMinor: BigInt(shipping),
    minMarginBps,
    allowAllActiveChannels: channelSlug === "*",
  };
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
  customer_id: string | null;
  guest_email?: string | null;
  guest_token_hash?: string | null;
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
  shipping_address_json?: unknown;
  billing_address_json?: unknown;
  shipping_method_code?: string | null;
  store_credit_applied_minor?: string | number | null;
  store_credit_ledger_tx_id?: string | null;
  gift_card_code?: string | null;
  gift_card_applied_minor?: string | number | null;
  gift_card_redeemed?: boolean | string;
  applied_promotion_ids_json?: unknown;
}

type CheckoutOwner =
  | { readonly kind: "CUSTOMER"; readonly customerId: string }
  | { readonly kind: "GUEST"; readonly guestToken: string; readonly guestTokenHash: string };

function hashGuestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function resolveCheckoutOwner(input: {
  readonly customerId?: string;
  readonly guestToken?: string;
}): CheckoutOwner {
  const customerId = input.customerId?.trim();
  if (customerId) {
    return { kind: "CUSTOMER", customerId };
  }
  const guestToken = input.guestToken?.trim();
  if (guestToken) {
    return { kind: "GUEST", guestToken, guestTokenHash: hashGuestToken(guestToken) };
  }
  throw new ProductionCheckoutError(422, "Checkout requires either customerId or guestToken");
}

function isTrueFlag(value: boolean | string | undefined | null) {
  return value === true || value === "true" || value === "t";
}

function blockedPayment(quote: CheckoutRow) {
  return isTrueFlag(quote.payment_blocked);
}

interface CartRow {
  cart_id: string;
  channel_slug: string;
  status: string;
  voucher_code?: string | null;
  shipping_address_json?: unknown;
}

interface ChannelRow {
  id: string;
  currency_code: string;
  default_country?: string | null;
  tax_inclusion_mode: TaxInclusionMode;
  stock_availability_mode: StockAvailabilityMode;
  allocation_strategy: AllocationStrategy;
  checkout_enabled?: boolean | string | null;
  default_tax_rate_bps?: string | number | null;
  default_shipping_minor?: string | number | null;
  min_margin_bps?: string | number | null;
}

function storedJson<T>(value: unknown): T {
  return deserializeWithBigInt<T>(typeof value === "string" ? value : JSON.stringify(value));
}

function parseOptionalJson<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) return undefined;
  return storedJson<T>(value);
}

function parseTierPrices(raw: unknown): PriceTier[] {
  if (!raw) return [];
  const parsed = storedJson<unknown>(raw);
  if (!Array.isArray(parsed)) return [];
  const tiers: PriceTier[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const minQty = Number(rec["minQuantity"] ?? rec["min_quantity"] ?? 0);
    const rawPrice = rec["unitPrice"] ?? rec["unit_price"];
    if (Number.isInteger(minQty) && minQty >= 1 && rawPrice !== undefined && rawPrice !== null) {
      tiers.push({ minQuantity: minQty, unitPrice: BigInt(String(rawPrice)) });
    }
  }
  return tiers;
}

function normalizeAddressSnapshot(raw: unknown): OrderAddressSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const recipientName = typeof r["recipientName"] === "string" ? r["recipientName"].trim() : "";
  const line1 = typeof r["line1"] === "string" ? r["line1"].trim() : "";
  const city = typeof r["city"] === "string" ? r["city"].trim() : "";
  const postalCode = typeof r["postalCode"] === "string" ? r["postalCode"].trim() : "";
  const countryCode = typeof r["countryCode"] === "string" ? r["countryCode"].trim().toUpperCase() : "";
  if (!recipientName || !line1 || !city || !postalCode || !countryCode) return undefined;
  const regionCode =
    typeof r["regionCode"] === "string" && r["regionCode"].trim()
      ? r["regionCode"].trim().toUpperCase()
      : undefined;
  return {
    label: typeof r["label"] === "string" && r["label"].trim() ? r["label"].trim() : "Shipping",
    recipientName,
    line1,
    line2: typeof r["line2"] === "string" && r["line2"].trim() ? r["line2"].trim() : undefined,
    city,
    regionCode,
    postalCode,
    countryCode,
    phone: typeof r["phone"] === "string" && r["phone"].trim() ? r["phone"].trim() : undefined,
  };
}

export interface CreateCheckoutIntentInput {
  readonly cartId: string;
  readonly customerId?: string;
  readonly guestToken?: string;
  readonly guestEmail?: string;
  readonly retryKey: string;
  readonly shippingAddress?: OrderAddressSnapshot;
  readonly billingAddress?: OrderAddressSnapshot;
  readonly shippingAddressId?: string;
  readonly shippingMethodCode?: string;
  readonly applyStoreCredit?: boolean;
  readonly giftCardCode?: string;
  readonly locale?: string;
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
    customers?: PgCustomersService;
    customerSegments?: PgCustomerSegmentsService;
    giftCards?: PgGiftCardService;
    loyalty?: PgLoyaltyProgramService;
    shippingTaxService?: PgShippingAndTaxService;
    taxCalculator?: TaxCalculatorPort;
    shippingRatePort?: ShippingRatePort;
  };
  private readonly policy?: ProductionCheckoutPolicy;

  constructor(deps: ProductionCheckoutService["deps"], policy?: ProductionCheckoutPolicy) {
    this.deps = deps;
    this.policy = policy;
  }

  private readCheckout(checkoutId: string, owner: CheckoutOwner, runner: PgQueryable = this.deps.pool, lock = false) {
    if (owner.kind === "CUSTOMER") {
      return runner.query<CheckoutRow>(
        `SELECT * FROM production_checkouts WHERE checkout_id = $1 AND customer_id = $2${lock ? " FOR UPDATE" : ""}`,
        [checkoutId, owner.customerId],
      ).then((res) => res.rows[0]);
    }
    return runner.query<CheckoutRow>(
      `SELECT * FROM production_checkouts WHERE checkout_id = $1 AND customer_id IS NULL AND guest_token_hash = $2${lock ? " FOR UPDATE" : ""}`,
      [checkoutId, owner.guestTokenHash],
    ).then((res) => res.rows[0]);
  }

  private activeCart(cartId: string, owner: CheckoutOwner, runner: PgQueryable, lock = false) {
    if (owner.kind === "CUSTOMER") {
      return runner.query<CartRow>(
        `SELECT cart_id, channel_slug, status, voucher_code, shipping_address_json FROM carts
         WHERE cart_id = $1 AND customer_id = $2 AND status = 'ACTIVE'${lock ? " FOR UPDATE" : ""}`,
        [cartId, owner.customerId],
      ).then((res) => res.rows[0]);
    }
    return runner.query<CartRow>(
      `SELECT cart_id, channel_slug, status, voucher_code, shipping_address_json FROM carts
       WHERE cart_id = $1 AND customer_id IS NULL AND guest_token = $2 AND status = 'ACTIVE'${lock ? " FOR UPDATE" : ""}`,
      [cartId, owner.guestToken],
    ).then((res) => res.rows[0]);
  }

  private async resolveShippingAddress(
    input: CreateCheckoutIntentInput,
    owner: CheckoutOwner,
    cart: CartRow,
    tx: PgTxClient
  ): Promise<OrderAddressSnapshot | undefined> {
    if (input.shippingAddress) {
      return normalizeAddressSnapshot(input.shippingAddress);
    }
    if (input.shippingAddressId) {
      if (owner.kind !== "CUSTOMER") {
        throw new ProductionCheckoutError(404, "Selected shipping address not found");
      }
      const addrRes = await tx.query<{
        label: string;
        recipient_name: string;
        line1: string;
        line2: string | null;
        city: string;
        postal_code: string;
        country_code: string;
        phone: string | null;
      }>(
        `SELECT label, recipient_name, line1, line2, city, postal_code, country_code, phone
         FROM customer_addresses
         WHERE address_id = $1 AND customer_id = $2`,
        [input.shippingAddressId, owner.customerId]
      );
      const a = addrRes.rows[0];
      if (!a) {
        throw new ProductionCheckoutError(404, "Selected shipping address not found");
      }
      return {
        label: a.label,
        recipientName: a.recipient_name,
        line1: a.line1,
        line2: a.line2 ?? undefined,
        city: a.city,
        postalCode: a.postal_code,
        countryCode: a.country_code,
        phone: a.phone ?? undefined,
      };
    }
    const cartAddr = normalizeAddressSnapshot(parseOptionalJson(cart.shipping_address_json));
    if (cartAddr) return cartAddr;

    if (owner.kind !== "CUSTOMER") return undefined;

    const defaultAddrRes = await tx.query<{
      label: string;
      recipient_name: string;
      line1: string;
      line2: string | null;
      city: string;
      postal_code: string;
      country_code: string;
      phone: string | null;
    }>(
      `SELECT label, recipient_name, line1, line2, city, postal_code, country_code, phone
       FROM customer_addresses
       WHERE customer_id = $1 AND is_default_shipping = true
       LIMIT 1`,
      [owner.customerId]
    );
    const def = defaultAddrRes.rows[0];
    if (!def) return undefined;
    return {
      label: def.label,
      recipientName: def.recipient_name,
      line1: def.line1,
      line2: def.line2 ?? undefined,
      city: def.city,
      postalCode: def.postal_code,
      countryCode: def.country_code,
      phone: def.phone ?? undefined,
    };
  }

  private async createQuote(
    input: CreateCheckoutIntentInput & { checkoutId: string },
    owner: CheckoutOwner,
    policy: ProductionCheckoutPolicy
  ) {
    const normalizedGuestEmail =
      owner.kind === "GUEST" ? input.guestEmail?.trim().toLowerCase() ?? "" : undefined;
    if (
      owner.kind === "GUEST" &&
      (!normalizedGuestEmail || !normalizedGuestEmail.includes("@") || normalizedGuestEmail.length > 254)
    ) {
      throw new ProductionCheckoutError(422, "Valid guestEmail is required for guest checkout");
    }

    return this.deps.pool.withTransaction(async (tx) => {
      const cart = await this.activeCart(input.cartId, owner, tx);
      if (!cart) throw new ProductionCheckoutError(404, "Active cart not found");
      const multiChannelMode = policy.allowAllActiveChannels === true || policy.channelSlug === "*";
      if (!multiChannelMode && cart.channel_slug !== policy.channelSlug) {
        throw new ProductionCheckoutError(422, "Checkout is not available for this channel");
      }
      const { rows: [channel] } = await tx.query<ChannelRow>(
        `SELECT id, currency_code, default_country, tax_inclusion_mode, stock_availability_mode, allocation_strategy,
                checkout_enabled, default_tax_rate_bps, default_shipping_minor, min_margin_bps
         FROM channels WHERE slug = $1 AND is_active = true`, [cart.channel_slug],
      );
      if (!channel || (channel.checkout_enabled !== undefined && channel.checkout_enabled !== null && !isTrueFlag(channel.checkout_enabled))) {
        throw new ProductionCheckoutError(422, "Checkout is not available for this channel");
      }
      const { rows: lines } = await tx.query<{ variant_id: string; quantity: string | number }>(
        `SELECT variant_id, quantity FROM cart_lines WHERE cart_id = $1 ORDER BY variant_id ASC LIMIT 101`, [cart.cart_id],
      );
      if (lines.length < 1 || lines.length > 100 || lines.some((line) => !UUID.test(line.variant_id) ||
        !Number.isSafeInteger(Number(line.quantity)) || Number(line.quantity) < 1 || Number(line.quantity) > 10_000)) {
        throw new ProductionCheckoutError(422, "Cart must contain valid catalog variants and quantities");
      }
      const variantIds = lines.map((line) => line.variant_id);
      const placeholders = variantIds.map((_, i) => `$${i + 2}`).join(", ");
      const { rows: prices } = await tx.query<{
        variant_id: string;
        product_id: string;
        sku: string;
        price_amount: string;
        cost_amount: string | null;
        tier_prices: unknown;
        weight_grams: string | number | null;
      }>(
        `SELECT l.variant_id, v.product_id, v.sku, l.price_amount, l.cost_amount, l.tier_prices, v.weight_grams
         FROM variant_channel_listings l JOIN product_variants v ON v.id = l.variant_id
         WHERE l.channel_id = $1 AND l.is_published = true AND l.variant_id IN (${placeholders})`,
        [channel.id, ...variantIds],
      );
      const byVariant = new Map(prices.map((price) => [price.variant_id, price]));

      // Load product tax_class_slug map for multi-class destination tax resolution.
      const productTaxClassByProductId = new Map<string, string>();
      const productIds = Array.from(new Set(prices.map((p) => p.product_id).filter(Boolean)));
      if (productIds.length > 0 && this.deps.shippingTaxService && !this.deps.taxCalculator) {
        const prodPlaceholders = productIds.map((_, i) => `$${i + 1}`).join(", ");
        const prodRes = await tx.query<{ id: string; tax_class_slug?: string | null }>(
          `SELECT id, tax_class_slug FROM products WHERE id IN (${prodPlaceholders})`,
          productIds
        );
        for (const p of prodRes.rows) {
          productTaxClassByProductId.set(
            p.id,
            (p.tax_class_slug ?? "STANDARD").trim().toUpperCase() || "STANDARD"
          );
        }
      }

      const shippingAddress = await this.resolveShippingAddress(input, owner, cart, tx);
      const billingAddress = normalizeAddressSnapshot(input.billingAddress) ?? shippingAddress;
      const effectiveMinMarginBps =
        policy.minMarginBps ?? Number(channel.min_margin_bps ?? 0);

      // Resolve active customer segments (manual groups + dynamic loyalty/B2B cohorts)
      // and active channel promotions with exclusivity-group winner selection.
      const nowIso = new Date().toISOString();
      const customerGroupSlugs =
        owner.kind === "CUSTOMER" && this.deps.customerSegments
          ? await this.deps.customerSegments.resolveEffectiveSegmentSlugs(owner.customerId, tx)
          : [];
      const activePromos = this.deps.discounts
        ? await this.deps.discounts.listActivePromotionsForChannel(
            cart.channel_slug,
            nowIso,
            tx,
            { customerGroupSlugs }
          )
        : [];
      const lineLevelPromoBundle = this.deps.discounts
        ? this.deps.discounts.buildKernelDiscountsFromPromotions(activePromos, 0n)
        : { candidateLineDiscounts: [], candidateOrderDiscounts: [], eligiblePromotionIds: [] };

      let totalWeightGrams = 0;
      let rawMerchandiseEstimate = 0n;
      const baseTaxRateBps =
        multiChannelMode && channel.default_tax_rate_bps != null
          ? Number(channel.default_tax_rate_bps)
          : policy.taxRateBps;
      let effectiveShippingMinor =
        multiChannelMode && channel.default_shipping_minor != null
          ? BigInt(channel.default_shipping_minor)
          : policy.shippingMinor;
      let resolvedShippingMethodCode = input.shippingMethodCode?.trim() || "standard";

      for (const line of lines) {
        const price = byVariant.get(line.variant_id);
        if (!price || price.price_amount == null) {
          throw new ProductionCheckoutError(422, "A cart variant is not published in this channel");
        }
        const unitPrice = BigInt(price.price_amount);
        if (unitPrice > MAX_STRIPE_AMOUNT) {
          throw new ProductionCheckoutError(422, "Checkout total is outside the supported payment range");
        }
        totalWeightGrams += Math.max(0, Number(price.weight_grams ?? 0)) * Number(line.quantity);
        rawMerchandiseEstimate += unitPrice * BigInt(line.quantity);
      }

      const destinationCountry =
        shippingAddress?.countryCode || channel.default_country?.trim().toUpperCase() || "";

      if (this.deps.shippingRatePort && shippingAddress?.countryCode) {
        const rateOptions = await this.deps.shippingRatePort.quoteRates({
          channelSlug: cart.channel_slug,
          currencyCode: channel.currency_code.trim(),
          destinationCountry: shippingAddress.countryCode,
          destinationPostalCode: shippingAddress.postalCode,
          totalWeightGrams,
          subtotalNetAmount: rawMerchandiseEstimate,
        });
        const chosen = input.shippingMethodCode
          ? rateOptions.find((opt) => opt.code === input.shippingMethodCode)
          : rateOptions[0];
        if (chosen) {
          effectiveShippingMinor = chosen.amountMinor;
          resolvedShippingMethodCode = chosen.code;
        }
      } else if (this.deps.shippingTaxService && destinationCountry) {
        const rateOptions = await this.deps.shippingTaxService.quoteRates(
          {
            channelSlug: cart.channel_slug,
            currencyCode: channel.currency_code.trim(),
            destinationCountry,
            destinationPostalCode: shippingAddress?.postalCode,
            totalWeightGrams,
            subtotalNetAmount: rawMerchandiseEstimate,
          },
          tx
        );
        if (rateOptions.length > 0) {
          const requestedCode = input.shippingMethodCode?.trim().toLowerCase();
          const chosen = requestedCode
            ? rateOptions.find((opt) => opt.code === requestedCode)
            : rateOptions[0];
          if (!chosen) {
            throw new ProductionCheckoutError(
              422,
              `Shipping method '${input.shippingMethodCode}' is not available for this destination`
            );
          }
          effectiveShippingMinor = chosen.amountMinor;
          resolvedShippingMethodCode = chosen.code;
        }
      }

      let effectiveTaxRateBps = baseTaxRateBps;
      let effectiveShippingTaxRateBps = baseTaxRateBps;
      const taxRateByClass = new Map<string, number>();

      if (this.deps.taxCalculator && shippingAddress?.countryCode) {
        const taxQuote = await this.deps.taxCalculator.quoteTax({
          channelSlug: cart.channel_slug,
          currencyCode: channel.currency_code.trim(),
          destinationCountry: shippingAddress.countryCode,
          destinationRegionCode: shippingAddress.regionCode,
          destinationPostalCode: shippingAddress.postalCode,
          subtotalNetAmount: rawMerchandiseEstimate,
          shippingNetAmount: effectiveShippingMinor,
        });
        effectiveTaxRateBps = taxQuote.taxRateBps;
        effectiveShippingTaxRateBps =
          taxQuote.taxShipping === false ? 0 : taxQuote.taxRateBps;
      } else if (this.deps.shippingTaxService && destinationCountry) {
        const distinctClasses = new Set<string>(["STANDARD"]);
        for (const p of prices) {
          distinctClasses.add(productTaxClassByProductId.get(p.product_id) ?? "STANDARD");
        }
        for (const taxClassSlug of distinctClasses) {
          const resolvedRule = await this.deps.shippingTaxService.resolveTaxRuleOrNull(
            {
              channelSlug: cart.channel_slug,
              currencyCode: channel.currency_code.trim(),
              destinationCountry,
              destinationRegionCode: shippingAddress?.regionCode,
              destinationPostalCode: shippingAddress?.postalCode,
              taxClassSlug,
              subtotalNetAmount: rawMerchandiseEstimate,
              shippingNetAmount: effectiveShippingMinor,
            },
            tx
          );
          if (resolvedRule) {
            taxRateByClass.set(taxClassSlug, resolvedRule.taxRateBps);
            if (taxClassSlug === "STANDARD") {
              effectiveTaxRateBps = resolvedRule.taxRateBps;
              effectiveShippingTaxRateBps = resolvedRule.taxShipping
                ? resolvedRule.taxRateBps
                : 0;
            }
          }
        }
      }

      const kernelLines = lines.map((line) => {
        const price = byVariant.get(line.variant_id)!;
        const baseUnitPrice = BigInt(price.price_amount);
        const taxClassSlug = productTaxClassByProductId.get(price.product_id) ?? "STANDARD";
        const lineTaxRateBps = taxRateByClass.get(taxClassSlug) ?? effectiveTaxRateBps;
        return {
          lineId: `line_${line.variant_id}`,
          variantId: price.sku,
          quantity: Number(line.quantity),
          baseUnitPrice,
          tierPrices: parseTierPrices(price.tier_prices),
          taxRateBps: lineTaxRateBps,
          candidateLineDiscounts: [...lineLevelPromoBundle.candidateLineDiscounts],
          unitCostAmount:
            price.cost_amount !== null && price.cost_amount !== undefined
              ? BigInt(price.cost_amount)
              : undefined,
          minMarginBps: effectiveMinMarginBps,
        };
      });

      const baseCalcInput = {
        currencyCode: channel.currency_code.trim(),
        taxMode: channel.tax_inclusion_mode,
        shippingBaseAmount: effectiveShippingMinor,
        shippingTaxRateBps: effectiveShippingTaxRateBps,
        lines: kernelLines,
      };
      const preDiscount = calculateCart(baseCalcInput);
      const preDiscountMerchandiseNet =
        preDiscount.totalNetAmount - preDiscount.shippingNetAmount;

      const orderLevelPromoBundle = this.deps.discounts
        ? this.deps.discounts.buildKernelDiscountsFromPromotions(
            activePromos,
            preDiscountMerchandiseNet
          )
        : { candidateLineDiscounts: [], candidateOrderDiscounts: [], eligiblePromotionIds: [] };

      let appliedVoucherCode: string | null = null;
      const candidateOrderDiscounts: CandidateOrderDiscount[] = [
        ...orderLevelPromoBundle.candidateOrderDiscounts,
      ];
      if (cart.voucher_code && this.deps.discounts) {
        const cartProductSlugs: string[] = [];
        const cartCategorySlugs: string[] = [];
        if (productIds.length > 0) {
          const prodPlaceholders = productIds.map((_, i) => `$${i + 1}`).join(", ");
          const prodSlugsRes = await tx.query<{ slug: string }>(
            `SELECT slug FROM products WHERE id IN (${prodPlaceholders})`,
            productIds
          );
          for (const row of prodSlugsRes.rows) cartProductSlugs.push(row.slug);

          const pcRes = await tx.query<{ category_id: string }>(
            `SELECT category_id FROM product_categories WHERE product_id IN (${prodPlaceholders})`,
            productIds
          );
          const catIds = Array.from(new Set(pcRes.rows.map((r) => r.category_id)));
          if (catIds.length > 0) {
            const catPlaceholders = catIds.map((_, i) => `$${i + 1}`).join(", ");
            const catRes = await tx.query<{ slug: string }>(
              `SELECT slug FROM categories WHERE id IN (${catPlaceholders})`,
              catIds
            );
            for (const row of catRes.rows) cartCategorySlugs.push(row.slug);
          }
        }
        const resolved = await this.deps.discounts.resolveActiveVoucherForCart({
          code: cart.voucher_code,
          channelSlug: cart.channel_slug,
          subtotalNetAmount: preDiscountMerchandiseNet,
          customerId: owner.kind === "CUSTOMER" ? owner.customerId : null,
          guestEmail: normalizedGuestEmail ?? null,
          cartProductSlugs: cartProductSlugs.length > 0 ? cartProductSlugs : undefined,
          cartCategorySlugs,
          customerGroupSlugs,
          nowIso,
        }, tx);
        if (!resolved.valid || !resolved.voucher || !resolved.discountRecord) {
          throw new ProductionCheckoutError(
            422,
            `Cart voucher '${cart.voucher_code}' is not eligible (${resolved.reason ?? "INVALID"})`,
          );
        }
        appliedVoucherCode = resolved.voucher.code;
        candidateOrderDiscounts.push(resolved.discountRecord);
      }

      const pricing = calculateCart(
        candidateOrderDiscounts.length > 0
          ? { ...baseCalcInput, candidateOrderDiscounts }
          : baseCalcInput,
      );
      if (pricing.totalGrossAmount <= 0n || pricing.totalGrossAmount > MAX_STRIPE_AMOUNT) {
        throw new ProductionCheckoutError(422, "Checkout total is outside the supported payment range");
      }

      // Optional Store Credit split (members only; preserves positive net Stripe cash >= 1 minor unit for PI binding)
      let storeCreditApplied = 0n;
      if (
        owner.kind === "CUSTOMER" &&
        input.applyStoreCredit &&
        this.deps.customers &&
        pricing.totalGrossAmount > 1n
      ) {
        const availableCredit = await this.deps.customers.getBalance(owner.customerId, tx);
        if (availableCredit > 0n) {
          const maxCredit = pricing.totalGrossAmount - 1n;
          storeCreditApplied = availableCredit > maxCredit ? maxCredit : availableCredit;
        }
      }

      // Optional Gift Card split (guest or member; preserves >= 1 minor unit for Stripe PI binding)
      let appliedGiftCardCode: string | null = null;
      let giftCardApplied = 0n;
      const requestedGiftCard = input.giftCardCode?.trim();
      if (requestedGiftCard) {
        if (!this.deps.giftCards) {
          throw new ProductionCheckoutError(503, "Gift card redemption is not enabled");
        }
        try {
          const card = await this.deps.giftCards.validateForCheckout(
            {
              code: requestedGiftCard,
              currencyCode: pricing.currencyCode,
              nowIso,
            },
            tx
          );
          const remainingAfterCredit = pricing.totalGrossAmount - storeCreditApplied;
          if (remainingAfterCredit > 1n) {
            const maxGc = remainingAfterCredit - 1n;
            giftCardApplied = card.currentBalanceMinor > maxGc ? maxGc : card.currentBalanceMinor;
            appliedGiftCardCode = card.code;
          }
        } catch (err) {
          if (err instanceof GiftCardError) {
            throw new ProductionCheckoutError(
              err.status === 404 ? 422 : (err.status as 409 | 422),
              err.message
            );
          }
          throw err;
        }
      }

      const appliedPromotionIds = Array.from(
        new Set([
          ...lineLevelPromoBundle.eligiblePromotionIds,
          ...orderLevelPromoBundle.eligiblePromotionIds,
        ])
      );

      await tx.query(
        `INSERT INTO production_checkouts (
           checkout_id, cart_id, customer_id, guest_email, guest_token_hash, channel_slug, pricing_json,
           stock_availability_mode, allocation_strategy, expires_at, voucher_code,
           shipping_address_json, billing_address_json, shipping_method_code,
           store_credit_applied_minor, gift_card_code, gift_card_applied_minor, applied_promotion_ids_json
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::timestamptz, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18::jsonb)
         ON CONFLICT (checkout_id) DO NOTHING`,
        [
          input.checkoutId,
          input.cartId,
          owner.kind === "CUSTOMER" ? owner.customerId : null,
          normalizedGuestEmail ?? null,
          owner.kind === "GUEST" ? owner.guestTokenHash : null,
          cart.channel_slug,
          serializeWithBigInt(pricing),
          channel.stock_availability_mode,
          channel.allocation_strategy,
          new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
          appliedVoucherCode,
          shippingAddress ? JSON.stringify(shippingAddress) : null,
          billingAddress ? JSON.stringify(billingAddress) : null,
          resolvedShippingMethodCode,
          storeCreditApplied.toString(),
          appliedGiftCardCode,
          giftCardApplied.toString(),
          JSON.stringify(appliedPromotionIds),
        ],
      );
      const quote = await this.readCheckout(input.checkoutId, owner, tx);
      if (!quote) throw new Error("Checkout quote was not persisted");
      return quote;
    });
  }

  async createIntent(input: CreateCheckoutIntentInput) {
    const policy = this.policy;
    const { payments, pool } = this.deps;
    if (!policy || !payments.isLiveStripeConfigured()) throw new ProductionCheckoutError(503, "Production checkout is not configured");
    const owner = resolveCheckoutOwner(input);
    const ownerScopeKey =
      owner.kind === "CUSTOMER" ? owner.customerId : `guest:${owner.guestTokenHash}`;
    const checkoutId = `pc_${createHash("sha256").update(JSON.stringify([ownerScopeKey, input.retryKey])).digest("hex")}`;
    const quote = await this.readCheckout(checkoutId, owner) ?? await this.createQuote({ ...input, checkoutId }, owner, policy);
    if (quote.cart_id !== input.cartId) throw new ProductionCheckoutError(409, "Retry key belongs to a different cart");
    if (quote.canceled_at || blockedPayment(quote) || (!quote.allocations_json && !(Date.parse(quote.expires_at) > Date.now()))) {
      throw new ProductionCheckoutError(409, "Checkout quote is no longer valid");
    }
    const pricing = storedJson<CartCalculationResult>(quote.pricing_json);
    const storeCreditApplied = BigInt(quote.store_credit_applied_minor ?? 0);
    const giftCardApplied = BigInt(quote.gift_card_applied_minor ?? 0);
    const netStripeAmount = pricing.totalGrossAmount - storeCreditApplied - giftCardApplied;
    const intent = await payments.createPaymentIntent({
      idempotencyKey: checkoutId,
      checkoutId,
      customerId: owner.kind === "CUSTOMER" ? owner.customerId : undefined,
      channelSlug: quote.channel_slug,
      amount: netStripeAmount,
      currencyCode: pricing.currencyCode,
      captureMethod: "manual",
      confirmImmediately: false,
      metadata: quote.guest_email ? { guestEmail: quote.guest_email } : undefined,
    }).catch(() => { throw new ProductionCheckoutError(502, "Payment provider could not prepare the checkout; retry with the same key"); });
    const customerMatches =
      owner.kind === "CUSTOMER"
        ? intent.customerId === owner.customerId
        : intent.customerId === undefined;
    if (intent.providerMode !== "STRIPE_LIVE_API" || intent.checkoutId !== checkoutId || !customerMatches ||
      intent.channelSlug !== quote.channel_slug || intent.captureMethod !== "manual" ||
      intent.amount !== netStripeAmount || intent.currencyCode !== pricing.currencyCode) {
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
    return {
      checkoutId,
      paymentIntentId: intent.paymentIntentId,
      clientSecret: intent.clientSecret,
      amount: netStripeAmount,
      storeCreditApplied,
      giftCardCode: quote.gift_card_code ?? undefined,
      giftCardApplied,
      totalGrossAmount: pricing.totalGrossAmount,
      currencyCode: pricing.currencyCode,
      pricing,
      guestEmail: quote.guest_email ?? undefined,
      shippingAddress: parseOptionalJson<OrderAddressSnapshot>(quote.shipping_address_json),
      shippingMethodCode: quote.shipping_method_code ?? undefined,
      voucherCode: quote.voucher_code ?? undefined,
      appliedPromotionIds: parseOptionalJson<string[]>(quote.applied_promotion_ids_json) ?? [],
      expiresAt: new Date(quote.expires_at).toISOString(),
    };
  }

  private async boundCheckout(input: SettlementInput, owner: CheckoutOwner, tx?: PgTxClient) {
    const quote = await this.readCheckout(input.checkoutId, owner, tx, tx !== undefined);
    if (!quote || !quote.payment_intent_id || quote.payment_intent_id !== input.paymentIntentId) {
      throw new ProductionCheckoutError(404, "Checkout payment not found");
    }
    return quote;
  }

  private async orderFor(quote: CheckoutRow, tx?: PgTxClient): Promise<OrderRecord> {
    const order = quote.order_id && await this.deps.orders.getOrder(quote.order_id, tx);
    if (!order) throw new Error("Committed checkout order is missing");
    if (quote.customer_id) {
      if (order.order.customerId !== quote.customer_id) {
        throw new Error("Committed checkout order is missing");
      }
    } else if (quote.guest_email && order.order.guestEmail && order.order.guestEmail !== quote.guest_email) {
      throw new Error("Committed checkout order is missing");
    }
    return order.order;
  }

  private async prepare(
    input: SettlementInput,
    owner: CheckoutOwner,
    pricing: CartCalculationResult,
    alreadyCaptured: boolean
  ) {
    const { pool, inventory } = this.deps;
    return pool.withTransaction(async (tx) => {
      const quote = await this.boundCheckout(input, owner, tx);
      if (quote.order_id) return quote;
      if (quote.canceled_at || blockedPayment(quote)) throw new ProductionCheckoutError(409, "Payment is no longer available for checkout");
      if (quote.allocations_json) return quote;
      if (alreadyCaptured || !(Date.parse(quote.expires_at) > Date.now())) {
        throw new ProductionCheckoutError(409, "Checkout was not prepared for capture or the quote expired");
      }
      // Serialize different quotes for the same cart before stock preparation. The unique
      // prepared-cart index is the database backstop for the check under this row lock.
      const cart = await this.activeCart(quote.cart_id, owner, tx, true);
      if (!cart) throw new ProductionCheckoutError(409, "Cart is no longer active");
      const { rows } = await tx.query(
        `SELECT checkout_id FROM production_checkouts WHERE cart_id = $1 AND allocations_json IS NOT NULL LIMIT 1`, [quote.cart_id],
      );
      if (rows.length) throw new ProductionCheckoutError(409, "Cart already has a prepared payment");
      let voucherConsumed = isTrueFlag(quote.voucher_consumed);
      if (quote.voucher_code && !voucherConsumed && this.deps.discounts) {
        const consumed = await this.deps.discounts.consumeVoucherUsage(quote.voucher_code, tx, {
          checkoutId: quote.checkout_id,
          customerId: quote.customer_id,
          guestEmail: quote.guest_email ?? null,
        });
        if (!consumed) {
          throw new ProductionCheckoutError(409, `Voucher '${quote.voucher_code}' usage limit reached or inactive`);
        }
        voucherConsumed = true;
      }

      const storeCreditApplied = BigInt(quote.store_credit_applied_minor ?? 0);
      let storeCreditLedgerTxId = quote.store_credit_ledger_tx_id ?? null;
      if (storeCreditApplied > 0n && !storeCreditLedgerTxId && quote.customer_id && this.deps.customers) {
        const deducted = await this.deps.customers
          .deduct(quote.customer_id, storeCreditApplied, quote.checkout_id, tx)
          .catch(() => {
            throw new ProductionCheckoutError(409, "Insufficient store credit balance for this checkout");
          });
        storeCreditLedgerTxId = deducted.ledgerTxId;
      }

      const giftCardApplied = BigInt(quote.gift_card_applied_minor ?? 0);
      let giftCardRedeemed = isTrueFlag(quote.gift_card_redeemed);
      if (giftCardApplied > 0n && quote.gift_card_code && !giftCardRedeemed && this.deps.giftCards) {
        await this.deps.giftCards
          .redeem(
            {
              code: quote.gift_card_code,
              amountMinor: giftCardApplied,
              currencyCode: pricing.currencyCode,
              idempotencyKey: `chk_gc_redeem:${quote.checkout_id}`,
              referenceType: "CHECKOUT",
              referenceId: quote.checkout_id,
              reason: `Checkout ${quote.checkout_id} gift card payment`,
            },
            tx
          )
          .catch((err) => {
            if (err instanceof GiftCardError) {
              throw new ProductionCheckoutError(409, err.message);
            }
            throw err;
          });
        giftCardRedeemed = true;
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
        `UPDATE production_checkouts
         SET allocations_json = $1::jsonb,
             voucher_consumed = $2,
             store_credit_ledger_tx_id = $3,
             gift_card_redeemed = $4
         WHERE checkout_id = $5`,
        [serializeWithBigInt(allocations), voucherConsumed, storeCreditLedgerTxId, giftCardRedeemed, quote.checkout_id],
      );
      return quote;
    });
  }

  private async releaseCanceled(input: SettlementInput, owner: CheckoutOwner) {
    await this.deps.pool.withTransaction(async (tx) => {
      const quote = await this.boundCheckout(input, owner, tx);
      if (quote.order_id || quote.canceled_at) return;
      if (quote.allocations_json) {
        await this.deps.inventory.releaseAllocations(storedJson<ShipmentSlice[]>(quote.allocations_json), tx);
      }
      if (quote.voucher_code && isTrueFlag(quote.voucher_consumed) && this.deps.discounts) {
        await this.deps.discounts.releaseVoucherUsage(quote.voucher_code, tx, {
          checkoutId: quote.checkout_id,
        });
      }
      const storeCreditApplied = BigInt(quote.store_credit_applied_minor ?? 0);
      if (storeCreditApplied > 0n && quote.store_credit_ledger_tx_id && quote.customer_id && this.deps.customers) {
        await this.deps.customers.restore(
          quote.customer_id,
          quote.store_credit_ledger_tx_id,
          storeCreditApplied,
          tx
        );
      }
      const giftCardApplied = BigInt(quote.gift_card_applied_minor ?? 0);
      if (giftCardApplied > 0n && quote.gift_card_code && isTrueFlag(quote.gift_card_redeemed) && this.deps.giftCards) {
        await this.deps.giftCards.restore(
          {
            code: quote.gift_card_code,
            amountMinor: giftCardApplied,
            idempotencyKey: `chk_gc_restore:${quote.checkout_id}`,
            referenceType: "CHECKOUT_CANCEL",
            referenceId: quote.checkout_id,
            reason: `Restored gift card balance for canceled checkout ${quote.checkout_id}`,
          },
          tx
        );
      }
      await tx.query(
        `UPDATE production_checkouts
         SET allocations_json = NULL,
             voucher_consumed = false,
             store_credit_ledger_tx_id = NULL,
             gift_card_redeemed = false,
             canceled_at = $1::timestamptz
         WHERE checkout_id = $2`,
        [new Date().toISOString(), quote.checkout_id],
      );
    });
  }

  async complete(input: SettlementInput): Promise<OrderRecord> {
    const { pool, payments, orders, ledger, outbox } = this.deps;
    const owner = resolveCheckoutOwner(input);
    const quote = await this.boundCheckout(input, owner);
    if (quote.order_id) return this.orderFor(quote);
    if (quote.canceled_at || blockedPayment(quote)) throw new ProductionCheckoutError(409, "Payment is no longer available for checkout");
    if (!payments.isLiveStripeConfigured()) throw new ProductionCheckoutError(503, "Production payment provider is not configured");

    const pricing = storedJson<CartCalculationResult>(quote.pricing_json);
    const storeCreditApplied = BigInt(quote.store_credit_applied_minor ?? 0);
    const giftCardApplied = BigInt(quote.gift_card_applied_minor ?? 0);
    const amount = pricing.totalGrossAmount - storeCreditApplied - giftCardApplied;
    const readPayment = async () => {
      const payment = await payments.readCheckoutPayment(input.paymentIntentId).catch(() => {
        throw new ProductionCheckoutError(502, "Payment status could not be verified; retry the same checkout");
      });
      if (payment.status === "canceled") {
        await this.releaseCanceled(input, owner);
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
    const prepared = await this.prepare(input, owner, pricing, payment.status === "succeeded");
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
      const locked = await this.boundCheckout(input, owner, tx);
      if (locked.order_id) return this.orderFor(locked, tx);
      if (locked.canceled_at || blockedPayment(locked)) {
        throw new ProductionCheckoutError(409, "Payment is no longer available for checkout");
      }
      if (!locked.allocations_json) throw new ProductionCheckoutError(409, "Checkout is not prepared");
      const createdAt = new Date().toISOString();
      const orderNumber = generateHumanReadableOrderNumber(locked.channel_slug, locked.checkout_id, createdAt);
      const shippingAddress = parseOptionalJson<OrderAddressSnapshot>(locked.shipping_address_json);
      const billingAddress = parseOptionalJson<OrderAddressSnapshot>(locked.billing_address_json);
      const isGuestOrder = !locked.customer_id;
      const guestOrderAccessToken = isGuestOrder
        ? randomBytes(32).toString("base64url")
        : undefined;
      const guestAccessTokenHash = guestOrderAccessToken
        ? createHash("sha256").update(guestOrderAccessToken, "utf8").digest("hex")
        : null;

      const order: OrderRecord = {
        orderId: `ord_${locked.checkout_id}`,
        orderNumber,
        checkoutId: locked.checkout_id,
        customerId: locked.customer_id ?? undefined,
        guestEmail: locked.guest_email ?? undefined,
        channelSlug: locked.channel_slug,
        currencyCode: pricing.currencyCode,
        shippingAddress,
        billingAddress,
        shippingMethodCode: locked.shipping_method_code ?? undefined,
        pricing,
        shipments: storedJson<ShipmentSlice[]>(locked.allocations_json),
        createdAt,
        paymentStatus: "CAPTURED",
        fulfillmentStatus: "UNFULFILLED",
        paymentTransactionId: input.paymentIntentId,
        paymentCapturedAmount: amount,
        storeCreditRedeemedAmount: storeCreditApplied > 0n ? storeCreditApplied : undefined,
        storeCreditLedgerTxId: locked.store_credit_ledger_tx_id ?? undefined,
        giftCardCode: locked.gift_card_code ?? undefined,
        giftCardRedeemedAmount: giftCardApplied > 0n ? giftCardApplied : undefined,
      };
      const consumed =
        owner.kind === "CUSTOMER"
          ? await tx.query(
              `UPDATE payment_intents SET order_id = $1, status = 'succeeded', amount_received = $2,
                                          amount_capturable = 0, updated_at = $3::timestamptz
               WHERE payment_intent_id = $4 AND checkout_id = $5 AND customer_id = $6 AND order_id IS NULL
                 AND provider_mode = 'STRIPE_LIVE_API' AND amount = $2 AND currency_code = $7 AND amount_refunded = 0
               RETURNING payment_intent_id`,
              [order.orderId, amount.toString(), createdAt, input.paymentIntentId, input.checkoutId, owner.customerId, pricing.currencyCode],
            )
          : await tx.query(
              `UPDATE payment_intents SET order_id = $1, status = 'succeeded', amount_received = $2,
                                          amount_capturable = 0, updated_at = $3::timestamptz
               WHERE payment_intent_id = $4 AND checkout_id = $5 AND customer_id IS NULL AND order_id IS NULL
                 AND provider_mode = 'STRIPE_LIVE_API' AND amount = $2 AND currency_code = $6 AND amount_refunded = 0
               RETURNING payment_intent_id`,
              [order.orderId, amount.toString(), createdAt, input.paymentIntentId, input.checkoutId, pricing.currencyCode],
            );
      if (!consumed.rows.length) throw new ProductionCheckoutError(409, "Payment cannot be consumed for this checkout");
      await orders.upsertOrder(order, { insertOnly: true, guestAccessTokenHash }, tx);
      await ledger.recordOrderCaptureJournal(order, tx);
      if (order.customerId && this.deps.loyalty && pricing.totalNetAmount > 0n) {
        const basePoints = computeOrderLoyaltyBasePoints(
          pricing.totalNetAmount,
          pricing.currencyCode
        );
        if (basePoints > 0n) {
          await this.deps.loyalty.earnPoints(
            {
              customerId: order.customerId,
              basePoints,
              applyTierMultiplier: true,
              entryType: "EARN_ORDER",
              reason: `Points earned for order ${order.orderNumber ?? order.orderId}`,
              referenceType: "ORDER",
              referenceId: order.orderId,
              idempotencyKey: `order_earn:${order.orderId}`,
            },
            tx
          );
        }
      }
      await outbox.enqueue({
        eventType: "order.created", aggregateType: "Order", aggregateId: order.orderId, channelSlug: order.channelSlug,
        payload: {
          orderId: order.orderId,
          orderNumber: order.orderNumber,
          checkoutId: order.checkoutId,
          customerId: order.customerId ?? null,
          guestEmail: order.guestEmail ?? null,
          ...(guestOrderAccessToken ? { guestOrderAccessToken } : {}),
          totalGrossAmount: pricing.totalGrossAmount.toString(),
          paymentCapturedAmount: amount.toString(),
          storeCreditRedeemedAmount: storeCreditApplied.toString(),
          giftCardRedeemedAmount: giftCardApplied.toString(),
          shipmentCount: new Set(order.shipments.map(({ warehouseId }) => warehouseId)).size,
        },
      }, tx);
      await tx.query(`UPDATE carts SET status = 'CHECKED_OUT', updated_at = $1::timestamptz WHERE cart_id = $2`, [createdAt, locked.cart_id]);
      await tx.query(`UPDATE production_checkouts SET order_id = $1 WHERE checkout_id = $2`, [order.orderId, locked.checkout_id]);
      return guestOrderAccessToken ? { ...order, guestOrderAccessToken } : order;
    });
  }
}

interface SettlementInput {
  readonly checkoutId: string;
  readonly paymentIntentId: string;
  readonly customerId?: string;
  readonly guestToken?: string;
}
