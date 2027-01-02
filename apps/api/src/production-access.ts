import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { OfflinePgPool } from "@super-ecommerce/db";
import {
  parseCookieHeader,
  parseLocalePrefixFromPathname,
  PgAdminAuthRbacService,
  SEEDED_ADMIN_ACCOUNTS,
  type AdminPermission,
  type AdminPrincipal,
  type OrderAddressSnapshot,
  type ShippingRatePort,
  type TaxCalculatorPort,
} from "@super-ecommerce/core";
import { jsonResponse, type createSuperCommerceGateway } from "./index.ts";
import { ProductionCheckoutError, ProductionCheckoutService, productionCheckoutPolicyFromEnv, type ProductionCheckoutPolicy } from "./production-checkout.ts";

type Gateway = ReturnType<typeof createSuperCommerceGateway>;

export interface AuthRateLimitOptions {
  readonly maxAttempts?: number;
  readonly windowMs?: number;
}

export type AuthRateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface AuthRateLimiter {
  check(key: string, nowMs?: number): AuthRateLimitDecision | Promise<AuthRateLimitDecision>;
}

export interface ProductionAccessOptions {
  readonly adminSessionSecret?: string;
  readonly customerSessionSecret?: string;
  readonly pimWebhookToken?: string;
  readonly pimWebhookSource?: string;
  readonly stripeWebhookSecrets?: readonly string[];
  readonly carrierWebhookSecrets?: readonly string[];
  readonly checkoutPolicy?: ProductionCheckoutPolicy;
  readonly authRateLimit?: AuthRateLimitOptions;
  readonly authRateLimiter?: AuthRateLimiter;
  readonly trustProxy?: boolean;
  readonly allowedCorsOrigins?: readonly string[];
  readonly taxCalculator?: TaxCalculatorPort;
  readonly shippingRatePort?: ShippingRatePort;
}

export function parseCorsOriginsEnv(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function productionAccessFromEnv(env: NodeJS.ProcessEnv = process.env): ProductionAccessOptions {
  return {
    adminSessionSecret: env["SUPER_ADMIN_SESSION_SECRET"],
    customerSessionSecret: env["SUPER_CUSTOMER_SESSION_SECRET"],
    pimWebhookToken: env["SUPER_PIM_WEBHOOK_TOKEN"],
    pimWebhookSource: env["SUPER_PIM_WEBHOOK_SOURCE"],
    stripeWebhookSecrets: [env["STRIPE_WEBHOOK_SECRET"], env["STRIPE_WEBHOOK_PREVIOUS_SECRET"]]
      .filter((secret): secret is string => Boolean(secret?.trim())),
    carrierWebhookSecrets: [env["CARRIER_WEBHOOK_SECRET"], env["CARRIER_WEBHOOK_PREVIOUS_SECRET"]]
      .filter((secret): secret is string => Boolean(secret?.trim())),
    checkoutPolicy: productionCheckoutPolicyFromEnv(env),
    trustProxy: env["SUPER_TRUSTED_PROXY"] === "1" || env["SUPER_TRUSTED_PROXY"] === "true",
    allowedCorsOrigins: parseCorsOriginsEnv(env["SUPER_CORS_ORIGINS"]),
  };
}

export function productionStripeSecrets(access: ProductionAccessOptions): string[] {
  return (access.stripeWebhookSecrets ?? []).map((secret) => secret.trim()).filter(Boolean);
}

export function productionCarrierSecrets(access: ProductionAccessOptions): string[] {
  return (access.carrierWebhookSecrets ?? []).map((secret) => secret.trim()).filter(Boolean);
}

function equalToken(expected: string, presented: string | undefined): boolean {
  if (!presented) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(expected), digest(presented));
}

const PUBLIC_RPC = new Set([
  "catalog.search",
  "catalog.multilingualSearch",
  "catalog.hybridSearch",
  "channels.list",
  "pricing.calculate",
  "taxonomy.listCategories",
  "taxonomy.getCategoryTree",
  "taxonomy.listCollections",
  "sites.resolve",
  "shipping.quoteRates",
  "shipping.freeShippingProgress",
  "tax.quote",
  "reviews.list",
  "fx.listRates",
  "fx.convert",
  "giftCards.checkBalance",
]);
const CUSTOMER_RPC = new Set([
  "customers.register", "customers.login", "customers.me",
  "customers.requestPasswordReset", "customers.confirmPasswordReset",
  "customers.claimGuestOrder",
  "customers.exportGdprData", "customers.anonymizeGdprAccount",
  "customers.requestRma", "customers.listRmaRequests",
  "customers.saveAddress", "customers.listAddresses", "customers.listOrders", "customers.getOrder",
  "customers.listOrderTracking",
  "orders.lookupGuest",
  "reviews.submit",
  "wishlist.list", "wishlist.add", "wishlist.remove",
  "loyalty.getAccount", "loyalty.listLedger", "loyalty.redeemToStoreCredit",
  "subscriptions.create", "subscriptions.listMine", "subscriptions.pause",
  "subscriptions.resume", "subscriptions.skipNext", "subscriptions.cancel",
  "subscriptions.listCycles",
  "invoices.listMine",
  "customers.listMySegments",
  "carts.createOrGet", "carts.get", "carts.upsertLine", "carts.setShipping", "carts.applyVoucher", "carts.mergeGuestCart",
  "checkout.complete", "payments.createIntent",
]);
const ADMIN_RPC = new Map<string, AdminPermission>([
  ["orders.list", "cockpit:read"],
  ["orders.get", "cockpit:read"],
  ["orders.listFulfillments", "cockpit:read"],
  ["orders.analyticsBySku", "cockpit:read"],
  ["orders.listEdits", "cockpit:read"],
  ["orders.edit", "saga:execute_checkout"],
  ["orders.fulfill", "msi:route_and_sync"],
  ["orders.cancel", "saga:execute_checkout"],
  ["invoices.list", "cockpit:read"],
  ["invoices.get", "cockpit:read"],
  ["invoices.issue", "finance:audit_webhooks"],
  ["invoices.issueCreditNote", "finance:audit_webhooks"],
  ["invoices.void", "configurator:deploy_dag"],
  ["rma.processReturn", "saga:execute_checkout"],
  ["rma.listRequests", "cockpit:read"],
  ["rma.decideRequest", "saga:execute_checkout"],
  ["rma.executeRequest", "saga:execute_checkout"],
  ["inventory.listSlots", "cockpit:read"],
  ["inventory.adjustSlot", "msi:route_and_sync"],
  ["inventory.listReservations", "cockpit:read"],
  ["inventory.reapExpiredReservations", "msi:route_and_sync"],
  ["workflow.recoverOrphans", "chaos:inject_faults"],
  ["outbox.listPending", "cockpit:read"],
  ["ledger.getTrialBalance", "cockpit:read"],
  ["carts.listRecent", "cockpit:read"],
  ["payments.listRecent", "cockpit:read"],
  ["customers.list", "cockpit:read"],
  ["customers.getSegments", "cockpit:read"],
  ["customers.addStoreCredit", "configurator:deploy_dag"],
  ["segments.list", "cockpit:read"],
  ["segments.getMembers", "cockpit:read"],
  ["segments.upsert", "msi:route_and_sync"],
  ["segments.delete", "msi:route_and_sync"],
  ["segments.addMembers", "msi:route_and_sync"],
  ["segments.removeMember", "msi:route_and_sync"],
  ["customers.adminExportGdpr", "finance:audit_webhooks"],
  ["customers.adminAnonymizeGdpr", "configurator:deploy_dag"],
  ["pim.getSyncStatus", "cockpit:read"],
  ["pim.listLogs", "cockpit:read"],
  ["pim.listProjections", "cockpit:read"],
  ["pim.preview", "configurator:deploy_dag"],
  ["pim.sync", "configurator:deploy_dag"],
  ["channels.upsert", "configurator:deploy_dag"],
  ["mcp.listTools", "mcp:diagnose"],
  ["mcp.listLogs", "mcp:diagnose"],
  ["mcp.diagnoseWaterfall", "mcp:diagnose"],
  ["b2b.listCompanies", "cockpit:read"],
  ["b2b.listPurchaseOrders", "cockpit:read"],
  ["b2b.submitPo", "saga:execute_checkout"],
  ["b2b.decidePo", "saga:execute_checkout"],
  ["rbac.listRoles", "cockpit:read"],
  ["rbac.listUsers", "cockpit:read"],
  ["rbac.listAuditLogs", "cockpit:read"],
  ["rbac.upsertRole", "configurator:deploy_dag"],
  ["discounts.listVouchers", "cockpit:read"],
  ["discounts.listVoucherRedemptions", "cockpit:read"],
  ["discounts.listPromotions", "cockpit:read"],
  ["discounts.upsertVoucher", "msi:route_and_sync"],
  ["discounts.toggleVoucher", "msi:route_and_sync"],
  ["discounts.upsertPromotion", "msi:route_and_sync"],
  ["discounts.togglePromotion", "msi:route_and_sync"],
  ["taxonomy.upsertCategory", "configurator:deploy_dag"],
  ["taxonomy.assignProductCategories", "configurator:deploy_dag"],
  ["taxonomy.upsertCollection", "configurator:deploy_dag"],
  ["taxonomy.assignCollectionProducts", "configurator:deploy_dag"],
  ["i18n.upsertTranslation", "configurator:deploy_dag"],
  ["i18n.listTranslations", "cockpit:read"],
  ["sites.updateChannelConfig", "configurator:deploy_dag"],
  ["shipping.listMethods", "cockpit:read"],
  ["shipping.upsertMethod", "configurator:deploy_dag"],
  ["tax.listClasses", "cockpit:read"],
  ["tax.upsertClass", "configurator:deploy_dag"],
  ["tax.listRates", "cockpit:read"],
  ["tax.upsertRate", "configurator:deploy_dag"],
  ["catalogAdmin.listProducts", "cockpit:read"],
  ["catalogAdmin.upsertProduct", "configurator:deploy_dag"],
  ["media.createPresignedUpload", "configurator:deploy_dag"],
  ["media.registerAsset", "configurator:deploy_dag"],
  ["media.listAssets", "cockpit:read"],
  ["media.reorderAssets", "configurator:deploy_dag"],
  ["notifications.listDeliveries", "cockpit:read"],
  ["notifications.sendTest", "configurator:deploy_dag"],
  ["reviews.listAll", "cockpit:read"],
  ["reviews.moderate", "configurator:deploy_dag"],
  ["wishlist.getTopProducts", "cockpit:read"],
  ["analytics.getB2cMetrics", "cockpit:read"],
  ["carts.scanAbandoned", "msi:route_and_sync"],
  ["fx.upsertRate", "configurator:deploy_dag"],
  ["loyalty.listAccounts", "cockpit:read"],
  ["loyalty.earnPoints", "configurator:deploy_dag"],
  ["fulfillments.listTrackingEvents", "cockpit:read"],
  ["giftCards.list", "cockpit:read"],
  ["giftCards.issue", "msi:route_and_sync"],
  ["giftCards.toggle", "msi:route_and_sync"],
  ["giftCards.listLedger", "cockpit:read"],
  ["subscriptions.listAll", "cockpit:read"],
  ["subscriptions.runRenewalsNow", "saga:execute_checkout"],
]);

const ADMIN_COOKIE = "__Host-super_admin_session";
const ADMIN_LOGIN_PATH = "/api/admin/login";

function configuredSecret(value: string | undefined): string | undefined {
  const secret = value?.trim();
  return secret && Buffer.byteLength(secret) >= 32 ? secret : undefined;
}

function deny(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store" } });
}

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("x-content-type-options")) headers.set("x-content-type-options", "nosniff");
  if (!headers.has("referrer-policy")) headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (!headers.has("x-frame-options")) headers.set("x-frame-options", "DENY");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export const INTERNAL_SOCKET_IP_HEADER = "x-super-socket-ip";

export class SlidingWindowRateLimiter implements AuthRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options?: AuthRateLimitOptions) {
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 20);
    this.windowMs = Math.max(1_000, options?.windowMs ?? 60_000);
  }

  check(key: string, nowMs = Date.now()): AuthRateLimitDecision {
    const cutoff = nowMs - this.windowMs;
    if (this.buckets.size > 4_096) {
      for (const [k, timestamps] of this.buckets) {
        if (!timestamps.length || timestamps[timestamps.length - 1]! <= cutoff) {
          this.buckets.delete(k);
        }
      }
    }
    const existing = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (existing.length >= this.maxAttempts) {
      this.buckets.set(key, existing);
      const retryAfterMs = Math.max(1_000, existing[0]! + this.windowMs - nowMs);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1_000) };
    }
    existing.push(nowMs);
    this.buckets.set(key, existing);
    return { allowed: true };
  }
}

/**
 * Shared PostgreSQL-backed fixed-window rate limiter for multi-replica deployments.
 * Uses atomic row-level updates inside a transaction and falls back to the local
 * sliding-window limiter only when the database call fails (keeping brute-force protection active).
 */
export class PgAuthRateLimiter implements AuthRateLimiter {
  private readonly pool: Gateway["pgPool"];
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly fallback: SlidingWindowRateLimiter;
  private lastCleanupMs = 0;

  constructor(pool: Gateway["pgPool"], options?: AuthRateLimitOptions) {
    this.pool = pool;
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 20);
    this.windowMs = Math.max(1_000, options?.windowMs ?? 60_000);
    this.fallback = new SlidingWindowRateLimiter(options);
  }

  async check(key: string, nowMs = Date.now()): Promise<AuthRateLimitDecision> {
    const bucketKey = key.slice(0, 256);
    const windowStart = Math.floor(nowMs / this.windowMs) * this.windowMs;
    const nowIso = new Date(nowMs).toISOString();

    try {
      // Single atomic UPSERT eliminates concurrent insert races that could reset attempt_count to 1.
      const upsertRes = await this.pool.query<{
        window_start_ms: string;
        attempt_count: string;
      }>(
        `INSERT INTO auth_rate_limit_buckets (bucket_key, window_start_ms, attempt_count, updated_at)
         VALUES ($1, $2, 1, $3::timestamptz)
         ON CONFLICT (bucket_key) DO UPDATE SET
           window_start_ms = CASE
             WHEN auth_rate_limit_buckets.window_start_ms < EXCLUDED.window_start_ms
               THEN EXCLUDED.window_start_ms
             ELSE auth_rate_limit_buckets.window_start_ms
           END,
           attempt_count = CASE
             WHEN auth_rate_limit_buckets.window_start_ms < EXCLUDED.window_start_ms
               THEN 1
             ELSE auth_rate_limit_buckets.attempt_count + 1
           END,
           updated_at = EXCLUDED.updated_at
         RETURNING window_start_ms, attempt_count`,
        [bucketKey, windowStart, nowIso]
      );
      const row = upsertRes.rows[0];
      const currentCount = Number(row?.attempt_count ?? 1);
      const activeWindowStart = Number(row?.window_start_ms ?? windowStart);
      const decision: AuthRateLimitDecision =
        currentCount > this.maxAttempts
          ? {
              allowed: false,
              retryAfterSeconds: Math.ceil(
                Math.max(1_000, activeWindowStart + this.windowMs - nowMs) / 1_000
              ),
            }
          : { allowed: true };

      if (nowMs - this.lastCleanupMs > this.windowMs * 5) {
        this.lastCleanupMs = nowMs;
        void this.pool
          .query(`DELETE FROM auth_rate_limit_buckets WHERE window_start_ms < $1`, [
            nowMs - this.windowMs * 2,
          ])
          .catch(() => {});
      }

      return decision;
    } catch {
      return this.fallback.check(bucketKey, nowMs);
    }
  }
}

function clientAddressKey(request: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    const realIp = request.headers.get("x-real-ip")?.trim();
    if (forwarded || realIp) {
      return (forwarded || realIp || "direct").slice(0, 128);
    }
  }
  const socketIp = request.headers.get(INTERNAL_SOCKET_IP_HEADER)?.trim();
  return (socketIp || "direct").slice(0, 128);
}

function bearer(request: Request): string | undefined {
  return /^Bearer ([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
}

function cookie(token: string, maxAge: number): string {
  return `${ADMIN_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function isSameOrigin(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

function demoAdmin(email: string, id?: string): boolean {
  return SEEDED_ADMIN_ACCOUNTS.some((account) => account.email === email || account.userId === id);
}

function loginPage(status = 200): Response {
  const message = status === 401 ? '<p role="alert" class="alert">Email or password is incorrect.</p>' : "";
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Admin Studio</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #f8fafc; color: #090d16; }
  main { width: min(400px, 100%); background: #fff; border: 1px solid #e2e8f0;
    border-radius: 12px; padding: 28px 24px; box-shadow: 0 10px 30px rgba(9, 13, 22, 0.06); }
  h1 { margin: 0 0 6px; font-size: 1.25rem; font-weight: 700; letter-spacing: -0.02em; }
  .sub { margin: 0 0 20px; font-size: 0.85rem; color: #64748b; }
  .alert { margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; font-size: 0.84rem;
    background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; }
  label { display: block; font-size: 0.8rem; font-weight: 600; color: #334155; margin-bottom: 6px; }
  input { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px;
    font-size: 0.92rem; color: #090d16; background: #fff; }
  input:focus { outline: 2px solid #2563eb; outline-offset: 1px; border-color: #2563eb; }
  .field { margin-bottom: 14px; }
  button { width: 100%; padding: 10px 14px; border: 0; border-radius: 8px; cursor: pointer;
    font-size: 0.92rem; font-weight: 600; background: #090d16; color: #fff; }
  button:hover { background: #2563eb; }
</style></head><body><main>
<h1>Sign in to Admin Studio</h1>
<p class="sub">Super Ecommerce merchant backoffice</p>${message}
<form method="post" action="${ADMIN_LOGIN_PATH}">
<div class="field"><label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" required></div>
<div class="field"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required></div>
<button type="submit">Sign in</button></form></main></body></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

export function createProductionHttpAccess(core: Gateway, access: ProductionAccessOptions, allowOfflineCheckout = false) {
  const secret = configuredSecret(access.adminSessionSecret);
  const adminAuth = secret && new PgAdminAuthRbacService(core.pgPool, { signingSecret: secret });
  const pimToken = configuredSecret(access.pimWebhookToken);
  const pimSource = access.pimWebhookSource?.trim();
  const stripeEnabled = productionStripeSecrets(access).length > 0;
  const carrierEnabled = productionCarrierSecrets(access).length > 0;
  const customerSecret = configuredSecret(access.customerSessionSecret);
  const customerEnabled = Boolean(customerSecret && customerSecret !== secret);
  const trustProxy = Boolean(access.trustProxy);
  const authLimiter: AuthRateLimiter =
    access.authRateLimiter ??
    (core.pgPool instanceof OfflinePgPool
      ? new SlidingWindowRateLimiter(access.authRateLimit)
      : new PgAuthRateLimiter(core.pgPool, access.authRateLimit));
  const checkout = core.pgPool instanceof OfflinePgPool && !allowOfflineCheckout
    ? undefined
    : new ProductionCheckoutService({
        pool: core.pgPool, payments: core.paymentIntentService, inventory: core.inventoryService,
        orders: core.ordersRepo, ledger: core.subledger, outbox: core.outboxService,
        discounts: core.discountsService, customers: core.customersService,
        customerSegments: core.customerSegmentsService,
        giftCards: core.giftCardService, loyalty: core.loyaltyService,
        shippingTaxService: core.shippingTaxService,
        taxCalculator: access.taxCalculator, shippingRatePort: access.shippingRatePort,
      }, access.checkoutPolicy);

  async function activeCart(id: unknown) {
    const cart = typeof id === "string" ? await core.rpcClient.carts.get(id) : undefined;
    return cart?.status === "ACTIVE" ? cart : undefined;
  }

  async function ownedGuestCart(id: unknown, token: string | undefined) {
    if (!token) return undefined;
    const cart = await activeCart(id);
    return cart?.guestToken && !cart.customerId && equalToken(cart.guestToken, token) ? cart : undefined;
  }

  async function customerRpc(request: Request, procedure: string): Promise<Response> {
    if (!customerEnabled) return deny(503, "Production customer authentication is not configured");
    const body = await readJsonObject(request);
    if (!body) return deny(400, "Invalid request body");
    const dispatch = () => core.fetch(withJsonBody(request, body)).then(noStore);
    const tokenHeader = request.headers.get("x-super-guest-token") ?? "";
    const guestToken = /^[A-Za-z0-9_-]{43}$/.test(tokenHeader) ? tokenHeader : undefined;

    if (
      procedure === "customers.register" ||
      procedure === "customers.login" ||
      procedure === "customers.requestPasswordReset" ||
      procedure === "customers.confirmPasswordReset" ||
      procedure === "orders.lookupGuest"
    ) {
      const rate = await authLimiter.check(`${procedure}:${clientAddressKey(request, trustProxy)}`);
      if (!rate.allowed) {
        return new Response(JSON.stringify({ ok: false, error: "Too many authentication attempts" }), {
          status: 429,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "retry-after": String(rate.retryAfterSeconds),
          },
        });
      }
      delete body.customerId; // Customer IDs are allocated by the service.
      if (
        (procedure === "customers.register" || procedure === "customers.login") &&
        body.guestCartId !== undefined &&
        !await ownedGuestCart(body.guestCartId, guestToken)
      ) {
        return deny(404, "Guest cart not found");
      }
      return dispatch();
    }

    const session = core.customerCartService.verifyCustomerSessionToken(bearer(request));
    let customerId = session.valid ? session.claims?.sub : undefined;
    if (customerId) {
      await core.ready();
      const sessionActive = await core.customerCartService.isCustomerSessionActive(
        customerId,
        session.claims?.ver
      );
      if (!sessionActive) {
        customerId = undefined;
      }
    }
    if (!customerId && request.headers.has("authorization")) return deny(401, "Customer session required");
    if (body.customerId !== undefined && body.customerId !== customerId) return deny(403, "Customer ownership required");
    if (customerId) body.customerId = customerId;

    if (procedure === "customers.claimGuestOrder") {
      const rate = await authLimiter.check(`${procedure}:${clientAddressKey(request, trustProxy)}`);
      if (!rate.allowed) {
        return new Response(JSON.stringify({ ok: false, error: "Too many authentication attempts" }), {
          status: 429,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "retry-after": String(rate.retryAfterSeconds),
          },
        });
      }
      delete body.existingCustomerId;
      if (customerId) body.existingCustomerId = customerId;
      return dispatch();
    }

    if (procedure.startsWith("carts.") && procedure !== "carts.mergeGuestCart") {
      delete body.guestToken;
      if (procedure === "carts.createOrGet" && body.cartId === undefined) {
        if (!customerId) body.guestToken = randomBytes(32).toString("base64url");
        return dispatch();
      }
      if (!customerId && !guestToken) return deny(401, "Cart ownership proof required");
      const cart = customerId ? await activeCart(body.cartId) : await ownedGuestCart(body.cartId, guestToken);
      if (!cart || cart.customerId !== customerId) return deny(404, "Cart not found");
      if (!customerId && procedure === "carts.createOrGet") body.guestToken = guestToken;
      if (procedure === "carts.applyVoucher" && (body.discount !== undefined && body.discount !== null ||
          body.voucherDiscount !== undefined && body.voucherDiscount !== null)) {
        return deny(422, "Client-supplied voucher discounts are not accepted in production");
      }
      return dispatch();
    }

    // Checkout endpoints support both signed-in members and verified guest-cart owners.
    if (procedure === "payments.createIntent" || procedure === "checkout.complete") {
      if (!customerId && !guestToken) return deny(401, "Customer session or guest cart token required");
      await core.ready();
      try {
        if (procedure === "payments.createIntent") {
          const {
            idempotencyKey: retryKey,
            cartId,
            guestEmail,
            shippingAddress,
            billingAddress,
            shippingAddressId,
            shippingMethodCode,
            applyStoreCredit,
            giftCardCode,
            locale,
          } = body;
          if (typeof retryKey !== "string" || !retryKey.trim() || retryKey.length > 200 || typeof cartId !== "string" || !cartId) {
            return deny(400, "Valid cartId and idempotencyKey required");
          }
          if (!customerId) {
            const ownedCart = await ownedGuestCart(cartId, guestToken);
            if (!ownedCart) return deny(404, "Active cart not found");
            if (typeof guestEmail !== "string" || !guestEmail.trim().includes("@") || guestEmail.trim().length > 254) {
              return deny(422, "Valid guestEmail is required for guest checkout");
            }
          }
          if (!checkout) return deny(503, "Production checkout requires PostgreSQL");
          return noStore(jsonResponse({
            ok: true,
            data: await checkout.createIntent({
              customerId,
              guestToken: customerId ? undefined : guestToken,
              guestEmail: customerId ? undefined : (typeof guestEmail === "string" ? guestEmail : undefined),
              cartId,
              retryKey,
              shippingAddress: shippingAddress as OrderAddressSnapshot | undefined,
              billingAddress: billingAddress as OrderAddressSnapshot | undefined,
              shippingAddressId: typeof shippingAddressId === "string" ? shippingAddressId : undefined,
              shippingMethodCode: typeof shippingMethodCode === "string" ? shippingMethodCode : undefined,
              applyStoreCredit: Boolean(customerId) && applyStoreCredit === true,
              giftCardCode: typeof giftCardCode === "string" && giftCardCode.trim() ? giftCardCode.trim() : undefined,
              locale: typeof locale === "string" ? locale : undefined,
            }),
          }));
        }
        if (procedure === "checkout.complete") {
          const { checkoutId, paymentIntentId } = body;
          if (typeof checkoutId !== "string" || !/^pc_[0-9a-f]{64}$/.test(checkoutId) ||
              typeof paymentIntentId !== "string" || !/^pi_[A-Za-z0-9_]{1,128}$/.test(paymentIntentId)) {
            return deny(400, "Valid checkoutId and paymentIntentId required");
          }
          if (!checkout) return deny(503, "Production checkout requires PostgreSQL");
          return noStore(jsonResponse({
            ok: true,
            data: await checkout.complete({
              customerId,
              guestToken: customerId ? undefined : guestToken,
              checkoutId,
              paymentIntentId,
            }),
          }));
        }
      } catch (error) {
        if (error instanceof ProductionCheckoutError) return deny(error.status, error.message);
        throw error;
      }
    }

    if (!customerId) return deny(401, "Customer session required");
    await core.ready();
    if (procedure === "carts.mergeGuestCart" && !await ownedGuestCart(body.guestCartId, guestToken)) {
      return deny(404, "Guest cart not found");
    }
    if (procedure === "customers.saveAddress" && body.addressId !== undefined) {
      const addresses = await core.customerCartService.listAddresses(customerId);
      if (!addresses.some((address) => address.addressId === body.addressId)) return deny(404, "Address not found");
    }
    return dispatch();
  }

  async function pimWebhook(request: Request): Promise<Response> {
    if (!pimToken || !pimSource) return deny(503, "Production PIM webhook is not configured");
    if (!equalToken(pimToken, bearer(request))) return deny(401, "PIM webhook credential required");
    let payload: { systemSource?: unknown } | null;
    try {
      payload = await request.clone().json() as typeof payload;
    } catch {
      return deny(400, "Invalid PIM webhook payload");
    }
    if (payload?.systemSource !== pimSource) return deny(403, "Unexpected PIM webhook source");
    return noStore(await core.fetch(request));
  }

  async function requireAdmin(request: Request, permission: AdminPermission): Promise<AdminPrincipal | Response> {
    if (!adminAuth) return deny(503, "Production admin authentication is not configured");
    const header = request.headers.get("authorization");
    const token = header !== null ? bearer(request) : parseCookieHeader(request.headers.get("cookie"))[ADMIN_COOKIE];
    if (header === null && request.method !== "GET" && !isSameOrigin(request)) return deny(403, "Forbidden origin");
    const verified = adminAuth.verifySessionToken(token);
    if (!verified.valid || !verified.claims || demoAdmin(verified.claims.email, verified.claims.sub)) {
      return deny(401, "Administrator session required");
    }
    await core.ready();
    const decision = await adminAuth.authorizeAction({
      token, requiredPermission: permission, actionLabel: `${request.method} ${new URL(request.url).pathname}`,
    });
    return decision.allowed && decision.principal
      ? decision.principal
      : deny(decision.httpStatus === 403 ? 403 : 401, "Administrator permission required");
  }

  async function login(request: Request): Promise<Response> {
    if (!adminAuth) return deny(503, "Production admin authentication is not configured");
    if (request.method === "GET") return loginPage();
    if (!isSameOrigin(request)) return deny(403, "Forbidden origin");
    const rate = await authLimiter.check(`admin.login:${clientAddressKey(request, trustProxy)}`);
    if (!rate.allowed) {
      return new Response(JSON.stringify({ ok: false, error: "Too many login attempts" }), {
        status: 429,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": String(rate.retryAfterSeconds),
        },
      });
    }
    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim();
    const form = contentType === "application/x-www-form-urlencoded";
    let email: unknown;
    let password: unknown;
    try {
      if (form) {
        const fields = await request.formData();
        email = fields.get("email");
        password = fields.get("password");
      } else if (contentType === "application/json") {
        ({ email, password } = await request.json() as { email?: unknown; password?: unknown });
      } else {
        return deny(415, "Unsupported login content type");
      }
    } catch {
      return deny(400, "Invalid login request");
    }
    if (typeof email !== "string" || typeof password !== "string" || email.length > 254 || password.length > 1024) {
      return deny(400, "Invalid login request");
    }
    const rejected = () => form ? loginPage(401) : deny(401, "Invalid credentials");
    if (demoAdmin(email.trim().toLowerCase())) return rejected();
    await core.ready();
    const result = await adminAuth.authenticateWithPassword(email, password);
    if (!result.ok || !result.sessionToken || !result.principal || demoAdmin(result.principal.email, result.principal.userId)) {
      return rejected();
    }
    const headers = new Headers({ "set-cookie": cookie(result.sessionToken, 8 * 3600), "cache-control": "no-store" });
    if (form) {
      headers.set("location", "/admin-spa/");
      return new Response(null, { status: 303, headers });
    }
    return Response.json({ ok: true, data: { sessionToken: result.sessionToken, principal: result.principal } }, { headers });
  }

  const handle = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (request.method === "OPTIONS") return core.fetch(request);
    if (pathname === ADMIN_LOGIN_PATH && (request.method === "GET" || request.method === "POST")) return login(request);
    const localeRoute = parseLocalePrefixFromPathname(pathname);
    if (
      request.method === "GET" &&
      (pathname === "/" ||
        pathname === "/robots.txt" ||
        pathname === "/sitemap.xml" ||
        pathname.startsWith("/products/") ||
        localeRoute.strippedPath === "/" ||
        localeRoute.strippedPath.startsWith("/products/") ||
        localeRoute.strippedPath.startsWith("/c/") ||
        localeRoute.strippedPath === "/search" ||
        localeRoute.strippedPath === "/checkout" ||
        localeRoute.strippedPath === "/orders/lookup" ||
        localeRoute.strippedPath === "/account")
    ) {
      return noStore(await core.fetch(request));
    }
    if (request.method === "GET" && pathname === "/metrics") {
      const admin = await requireAdmin(request, "cockpit:read");
      return admin instanceof Response ? admin : noStore(await core.fetch(request));
    }
    if (request.method === "GET" && pathname === "/api/admin/events") {
      const admin = await requireAdmin(request, "cockpit:read");
      return admin instanceof Response ? admin : await core.fetch(request);
    }
    if (request.method === "GET" && /^\/api\/admin\/invoices\/[^/]+\/print$/.test(pathname)) {
      const admin = await requireAdmin(request, "cockpit:read");
      return admin instanceof Response ? admin : noStore(await core.fetch(request));
    }
    const custInvPrintMatch = pathname.match(/^\/api\/customer\/invoices\/([^/]+)\/print$/);
    if (request.method === "GET" && custInvPrintMatch) {
      const session = core.customerCartService.verifyCustomerSessionToken(bearer(request));
      if (!session.valid || !session.claims?.sub) {
        return deny(401, "Customer session required");
      }
      await core.ready();
      const active = await core.customerCartService.isCustomerSessionActive(
        session.claims.sub,
        session.claims.ver
      );
      if (!active) return deny(401, "Customer session required");
      const invoiceId = decodeURIComponent(custInvPrintMatch[1]!);
      const inv = await core.invoicesService.getInvoice(invoiceId);
      if (!inv || inv.customerId !== session.claims.sub) {
        return deny(404, "Invoice not found");
      }
      return noStore(await core.fetch(request));
    }
    if (request.method === "GET" && (["/health", "/healthz", "/openapi.json"].includes(pathname) || pathname.startsWith("/admin-spa/assets/"))) {
      return core.fetch(request);
    }
    if (pathname === "/api/admin/logout" && request.method === "POST") {
      if (!isSameOrigin(request)) return deny(403, "Forbidden origin");
      return new Response(null, { status: 303, headers: {
        "set-cookie": cookie("", 0), "cache-control": "no-store", location: ADMIN_LOGIN_PATH,
      } });
    }
    if (request.method === "GET" && (pathname === "/admin-spa" || pathname.startsWith("/admin-spa/")) && !pathname.startsWith("/admin-spa/assets/")) {
      const admin = await requireAdmin(request, "cockpit:read");
      if (admin instanceof Response) {
        return admin.status === 401 ? new Response(null, {
          status: 303, headers: { location: ADMIN_LOGIN_PATH, "cache-control": "no-store" },
        }) : admin;
      }
      if (pathname === "/admin-spa") {
        const search = new URL(request.url).search;
        return new Response(null, {
          status: 303,
          headers: { location: `/admin-spa/${search}`, "cache-control": "no-store" },
        });
      }
      return noStore(await core.fetch(request));
    }
    if (request.method === "POST") {
      if (pathname === "/graphql") return core.fetch(request);
      if (pathname === "/api/pim/webhook") return pimWebhook(request);
      if (pathname === "/webhooks/stripe") {
        return stripeEnabled ? noStore(await core.fetch(request)) : deny(503, "Production Stripe webhook is not configured");
      }
      if (pathname === "/webhooks/carrier") {
        return carrierEnabled ? noStore(await core.fetch(request)) : deny(503, "Production carrier webhook is not configured");
      }
      if (pathname === "/mcp") {
        const admin = await requireAdmin(request, "mcp:diagnose");
        return admin instanceof Response ? admin : noStore(await core.fetch(request));
      }
      if (pathname.startsWith("/rpc/")) {
        const procedure = pathname.slice(5);
        if (PUBLIC_RPC.has(procedure)) {
          if (procedure === "channels.list") {
            return noStore(await core.fetch(withJsonBody(request, { includeInactive: false })));
          }
          return core.fetch(request);
        }
        if (CUSTOMER_RPC.has(procedure)) {
          return customerRpc(request, procedure);
        }
        const permission = ADMIN_RPC.get(procedure);
        if (!permission) return deny(404, "Unknown production operation");
        const admin = await requireAdmin(request, permission);
        if (admin instanceof Response) return admin;
        if (procedure === "orders.edit") {
          const body = await readJsonObject(request);
          const input = jsonObject(body?.input);
          if (!input || !Array.isArray(input.lineMutations)) return deny(400, "Invalid order edit input");
          if (typeof input.paymentTokenForIncrementalCapture === "string" && input.paymentTokenForIncrementalCapture.startsWith("pi_")) {
            return deny(400, "Order edits cannot reuse a checkout payment intent");
          }
          input.editedBy = admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        if (procedure === "invoices.issue" || procedure === "invoices.issueCreditNote") {
          const body = (await readJsonObject(request)) ?? {};
          body.issuedBy = admin.email || admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        if (procedure === "invoices.void") {
          const body = (await readJsonObject(request)) ?? {};
          body.voidedBy = admin.email || admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        if (procedure === "segments.addMembers") {
          const body = (await readJsonObject(request)) ?? {};
          body.addedBy = admin.email || admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        if (procedure === "orders.fulfill") {
          const body = await readJsonObject(request);
          const input = jsonObject(body?.input);
          if (!input || typeof input.orderId !== "string" || !input.orderId.trim()) {
            return deny(400, "Invalid fulfillment dispatch input");
          }
          input.createdBy = admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        if (procedure === "orders.cancel") {
          const body = await readJsonObject(request);
          const input = jsonObject(body?.input);
          if (!input || typeof input.orderId !== "string" || !input.orderId.trim()) {
            return deny(400, "Invalid order cancellation input");
          }
          input.cancelledBy = admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        if (procedure === "rma.decideRequest" || procedure === "rma.executeRequest") {
          const body = await readJsonObject(request);
          if (!body || typeof body.requestId !== "string" || !body.requestId.trim()) {
            return deny(400, "Invalid RMA request input");
          }
          body.resolvedBy = admin.userId;
          return noStore(await core.fetch(withJsonBody(request, body)));
        }
        return noStore(await core.fetch(request));
      }
    }
    return deny(404, "Not found");
  };
  return async (request: Request): Promise<Response> => withSecurityHeaders(await handle(request));
}

function jsonObject(body: unknown): Record<string, unknown> | undefined {
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | undefined> {
  return jsonObject(await request.json().catch(() => undefined));
}

function withJsonBody(request: Request, body: unknown): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, { method: request.method, headers, body: JSON.stringify(body) });
}

