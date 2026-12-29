import assert from "node:assert/strict";
import { it } from "node:test";
import { OfflinePgPool, resolvePgConfigFromEnv, runMigrations } from "@super-ecommerce/db";
import {
  PgAdminAuthRbacService,
  ROLE_PERMISSION_MATRIX,
  signCarrierWebhookPayload,
  signStripeWebhookPayload,
} from "@super-ecommerce/core";
import { SAMPLE_AKENEO_PIM_EXPORT } from "@super-ecommerce/configurator";
import { createProductionNodeListener, startProductionApiServer } from "./prod-server.ts";
import { evaluateProductionEnvReadiness, formatEnvDoctorReport } from "./env-doctor.ts";
import { INTERNAL_SOCKET_IP_HEADER, PgAuthRateLimiter } from "./production-access.ts";
import { createBackgroundMaintenanceDaemon } from "./worker.ts";

function post(path: string, body: unknown = {}, headers?: HeadersInit): Request {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "application/json");
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
}

it("keeps public catalog available while unconfigured production operations are disabled", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: {} });
    assert.equal((await gateway.fetch(post("/rpc/catalog.search", { channelSlug: "us-retail" }))).status, 200);
    assert.equal((await gateway.fetch(post("/rpc/orders.list"))).status, 503);
  } finally {
    await pg.close();
  }
});

it("authorizes production order access with current admin permissions", async () => {
  const pg = new OfflinePgPool();
  const adminSessionSecret = "isolated-admin-session-secret-for-tests-only";
  const password = "test-only auditor password";
  try {
    await runMigrations(pg);
    const auth = new PgAdminAuthRbacService(pg, { signingSecret: adminSessionSecret });
    await auth.createOrUpdateRole({
      roleSlug: "FINANCE_AUDITOR", displayName: "Auditor", permissions: ROLE_PERMISSION_MATRIX.FINANCE_AUDITOR,
    });
    const admin = await auth.createAdminUser({
      email: "auditor@example.test", displayName: "Test auditor", roleSlug: "FINANCE_AUDITOR", passwordPlain: password,
    });
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: { adminSessionSecret } });
    assert.equal((await gateway.fetch(post("/rpc/orders.list"))).status, 401);
    const login = await gateway.fetch(post("/api/admin/login", { email: admin.email, password }));
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie") ?? "", /HttpOnly; Secure; SameSite=Strict/);
    const token = (await login.json() as { data: { sessionToken: string } }).data.sessionToken;
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await gateway.fetch(post("/rpc/orders.list", {}, headers))).status, 200);
    assert.equal((await gateway.fetch(post("/rpc/orders.edit", {}, headers))).status, 403);

    await auth.createOrUpdateRole({ roleSlug: "FINANCE_AUDITOR", displayName: "Auditor", permissions: [] });
    assert.equal((await gateway.fetch(post("/rpc/orders.list", {}, headers))).status, 403);
    await auth.createOrUpdateRole({ roleSlug: "FINANCE_AUDITOR", displayName: "Auditor", permissions: ROLE_PERMISSION_MATRIX.FINANCE_AUDITOR });
    await pg.query("UPDATE admin_users SET is_active = false WHERE admin_id = $1", [admin.adminId]);
    assert.equal((await gateway.fetch(post("/rpc/orders.list", {}, headers))).status, 401);
    assert.equal((await gateway.fetch(post("/api/admin/login", { email: admin.email, password }))).status, 401);
  } finally {
    await pg.close();
  }
});

it("enables production webhooks only with configured source credentials", async () => {
  const pg = new OfflinePgPool();
  const pimWebhookToken = "isolated-pim-webhook-token-for-tests-only";
  const stripeSecret = "whsec_isolated_fixture_only";
  try {
    const unconfigured = createProductionNodeListener({ pgPool: pg, access: {} }).gateway;
    assert.equal((await unconfigured.fetch(post("/api/pim/webhook", null))).status, 503);
    assert.equal((await unconfigured.fetch(post("/webhooks/stripe", null))).status, 503);

    const payload = { ...SAMPLE_AKENEO_PIM_EXPORT, systemSource: "fixture-pim" };
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: {
      pimWebhookToken, pimWebhookSource: payload.systemSource, stripeWebhookSecrets: [stripeSecret],
    } });
    assert.equal((await gateway.fetch(post("/api/pim/webhook", null))).status, 401);
    const pimHeaders = { authorization: `Bearer ${pimWebhookToken}` };
    assert.equal((await gateway.fetch(post("/api/pim/webhook", { systemSource: "different-pim" }, pimHeaders))).status, 403);
    assert.equal((await gateway.fetch(post("/api/pim/webhook", payload, pimHeaders))).status, 200);

    const timestamp = Math.floor(Date.now() / 1000);
    const event = { id: "evt_fixture", type: "payment_intent.succeeded", created: timestamp,
      data: { object: { id: "pi_fixture", amount: 100, currency: "usd" } } };
    assert.equal((await gateway.fetch(post("/webhooks/stripe", event))).status, 401);
    const signature = signStripeWebhookPayload({ rawBody: JSON.stringify(event), secret: stripeSecret, timestampSeconds: timestamp });
    assert.equal((await gateway.fetch(post("/webhooks/stripe", event, { "stripe-signature": signature }))).status, 200);
  } finally {
    await pg.close();
  }
});

it("scopes production customer addresses and carts to the authenticated customer", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: {
      customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
    } });
    async function register(email: string) {
      const result = await gateway.fetch(post("/rpc/customers.register", {
        email, password: "fixture password", fullName: "Fixture buyer",
      }));
      assert.equal(result.status, 200);
      return (await result.json() as { data: { customer: { customerId: string }; sessionToken: string } }).data;
    }
    const buyer = await register("buyer@example.test");
    const other = await register("other@example.test");
    const auth = { authorization: `Bearer ${buyer.sessionToken}` };
    const otherAuth = { authorization: `Bearer ${other.sessionToken}` };
    const address = { recipientName: "Fixture buyer", line1: "1 Test Way", city: "Fixture", postalCode: "10101", countryCode: "US" };
    assert.equal((await gateway.fetch(post("/rpc/customers.saveAddress", address, auth))).status, 200);
    const mine = await gateway.fetch(post("/rpc/customers.listAddresses", {}, auth));
    assert.equal(mine.status, 200);
    assert.equal((await mine.json() as { data: unknown[] }).data.length, 1);
    assert.equal((await gateway.fetch(post("/rpc/customers.listAddresses", {}, undefined))).status, 401);
    assert.equal((await gateway.fetch(post("/rpc/customers.listAddresses", { customerId: buyer.customer.customerId }, otherAuth))).status, 403);

    const created = await gateway.fetch(post("/rpc/carts.createOrGet", { channelSlug: "us-retail" }, auth));
    assert.equal(created.status, 200);
    const { cartId } = (await created.json() as { data: { cartId: string } }).data;
    assert.equal((await gateway.fetch(post("/rpc/carts.get", { cartId }, auth))).status, 200);
    assert.equal((await gateway.fetch(post("/rpc/carts.get", { cartId }, otherAuth))).status, 404);
  } finally {
    await pg.close();
  }
});

it("requires guest cart proof before reads and sign-in merges", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: {
      customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
    } });
    const created = await gateway.fetch(post("/rpc/carts.createOrGet", { channelSlug: "us-retail" }));
    assert.equal(created.status, 200);
    const { cartId, guestToken } = (await created.json() as { data: { cartId: string; guestToken: string } }).data;
    assert.match(guestToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await gateway.fetch(post("/rpc/carts.get", { cartId }))).status, 401);
    const headers = { "x-super-guest-token": guestToken };
    assert.equal((await gateway.fetch(post("/rpc/carts.get", { cartId }, headers))).status, 200);

    const register = { email: "new-buyer@example.test", password: "fixture password", fullName: "Fixture buyer", guestCartId: cartId };
    assert.equal((await gateway.fetch(post("/rpc/customers.register", register))).status, 404);
    const registered = await gateway.fetch(post("/rpc/customers.register", register, headers));
    assert.equal(registered.status, 200);
    assert.ok((await registered.json() as { data: { mergedCart?: unknown } }).data.mergedCart);
    assert.equal((await gateway.fetch(post("/rpc/carts.get", { cartId }, headers))).status, 404);
  } finally {
    await pg.close();
  }
});

const fixtureVariantId = "00000000-0000-4000-8000-000000000004";
const fixtureSku = "SKU-SETTLEMENT";
const fixtureCheckoutPolicy = { channelSlug: "us-retail", taxRateBps: 1000, shippingMinor: 500n };
const fixtureWebhookSecret = "whsec_settlement_fixture";

type FixtureQuote = { checkoutId: string; paymentIntentId: string; amount: string; currencyCode: string };

function fixtureStripe(paymentIntentId = "pi_fixture_settlement") {
  let captured = false;
  let amount = 3300;
  let currency = "usd";
  let dropCaptureResponse = false;
  let afterCapturedRead: (() => Promise<void>) | undefined;
  let refunded = 0;
  let reportedReceived: number | undefined;
  const payment = () => ({
    id: paymentIntentId, amount, currency, capture_method: "manual",
    status: captured ? "succeeded" : "requires_capture",
    amount_received: captured ? reportedReceived ?? amount : 0, amount_capturable: captured ? 0 : amount,
    latest_charge: captured ? {
      payment_intent: paymentIntentId, captured: true, paid: true, disputed: false,
      currency, amount_captured: amount, amount_refunded: refunded,
    } : null,
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/payment_intents" && init?.method === "POST") {
      return Response.json({ ...payment(), status: "requires_payment_method", amount_capturable: 0, client_secret: `${paymentIntentId}_secret_fixture` });
    }
    if (path === `/v1/payment_intents/${paymentIntentId}` && init?.method === "GET") {
      const response = Response.json(payment());
      if (captured && afterCapturedRead) {
        const deliver = afterCapturedRead;
        afterCapturedRead = undefined;
        await deliver();
      }
      return response;
    }
    if (path === `/v1/payment_intents/${paymentIntentId}/capture` && init?.method === "POST") {
      assert.equal(new URLSearchParams(String(init.body)).get("amount_to_capture"), "3300");
      assert.equal(new Headers(init.headers).get("idempotency-key"), `production-capture:${paymentIntentId}`);
      assert.equal(captured, false, "A captured payment must not be captured again");
      captured = true;
      if (dropCaptureResponse) throw new Error("Fixture provider response lost after capture");
      return Response.json(payment());
    }
    throw new Error("Unexpected fixture provider request");
  };
  return {
    options: { stripeSecretKey: "sk_test_settlement_fixture", fetchImpl },
    setAuthorization: (nextAmount: number, nextCurrency: string) => { amount = nextAmount; currency = nextCurrency; },
    loseCaptureResponse: () => { dropCaptureResponse = true; },
    refund: (amount: number) => { refunded = amount; },
    reportReceived: (amount: number) => { reportedReceived = amount; },
    hasCaptured: () => captured,
    afterCapturedRead: (deliver: () => Promise<void>) => { afterCapturedRead = deliver; },
  };
}

async function settlementFixture(pg: OfflinePgPool, quantityOnHand = 2) {
  const stripe = fixtureStripe();
  const options = { pgPool: pg, stripe: stripe.options, access: {
    customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
    checkoutPolicy: fixtureCheckoutPolicy,
    stripeWebhookSecrets: [fixtureWebhookSecret],
  } };
  const { gateway } = createProductionNodeListener(options);
  await gateway.ready();
  await seedCheckoutCatalog(pg);
  await gateway.inventoryService.upsertExternalSlots([{
    warehouseId: "settlement-fixture", variantId: fixtureSku, priorityRank: 1, linkedToChannel: true,
    supportsShippingZone: true, quantityOnHand, quantityReserved: 0, quantityAllocated: 0,
  }]);
  const buyer = await buyerCart(gateway, "settlement-buyer@example.test");
  const response = await gateway.fetch(post("/rpc/payments.createIntent", { cartId: buyer.cartId, idempotencyKey: "settlement-1" }, buyer.headers));
  assert.equal(response.status, 200);
  const { data: quote } = await response.json() as { data: FixtureQuote };
  const complete = (target = gateway, overrides: object = {}, headers: HeadersInit = buyer.headers) => target.fetch(post("/rpc/checkout.complete", {
    checkoutId: quote.checkoutId, paymentIntentId: quote.paymentIntentId, ...overrides,
  }, headers));
  return { stripe, options, gateway, quote, complete, buyer };
}

function stripeEvent(
  id: string, type: string, object: object,
): Request {
  const created = Math.floor(Date.now() / 1000);
  const event = { id, type, created, data: { object } };
  const signature = signStripeWebhookPayload({
    rawBody: JSON.stringify(event), secret: fixtureWebhookSecret, timestampSeconds: created,
  });
  return post("/webhooks/stripe", event, { "stripe-signature": signature });
}

it("requires provider authorization for the exact quoted amount and currency", async () => {
  const pg = new OfflinePgPool();
  try {
    const { stripe, complete, gateway, quote } = await settlementFixture(pg);
    stripe.setAuthorization(1, "usd");
    assert.equal((await complete()).status, 409);
    stripe.setAuthorization(3300, "eur");
    assert.equal((await complete()).status, 409);
    assert.equal(await gateway.ordersRepo.getOrder(`ord_${quote.checkoutId}`), null);
  } finally {
    await pg.close();
  }
});

it("requires full receipt and an unrefunded charge even when Stripe reports success", async () => {
  const pg = new OfflinePgPool();
  try {
    const { stripe, complete, gateway, quote } = await settlementFixture(pg);
    stripe.reportReceived(3299);
    assert.equal((await complete()).status, 409);
    assert.equal(stripe.hasCaptured(), true);
    stripe.reportReceived(3300);
    stripe.refund(300);
    assert.equal((await complete()).status, 409);
    assert.equal(await gateway.ordersRepo.getOrder(`ord_${quote.checkoutId}`), null);
  } finally {
    await pg.close();
  }
});

it("keeps a payment uncaptured when the quoted items are out of stock", async () => {
  const pg = new OfflinePgPool();
  try {
    const { stripe, complete, gateway, quote } = await settlementFixture(pg, 1);
    const response = await complete();
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { error: string }).error, "Insufficient stock for this checkout");
    assert.equal(stripe.hasCaptured(), false);
    assert.equal(await gateway.ordersRepo.getOrder(`ord_${quote.checkoutId}`), null);
  } finally {
    await pg.close();
  }
});

it("completes one order after a lost capture response and returns it on retries", async () => {
  const pg = new OfflinePgPool();
  try {
    const { stripe, complete, gateway, options, quote, buyer } = await settlementFixture(pg);
    const other = await buyerCart(gateway, "settlement-other@example.test");
    assert.equal((await complete(gateway, {}, other.headers)).status, 404);
    assert.equal((await complete(gateway, { checkoutId: `pc_${"0".repeat(64)}` })).status, 404);
    stripe.loseCaptureResponse();
    assert.equal((await complete()).status, 502);

    const anotherStripe = fixtureStripe("pi_fixture_other_quote");
    const { gateway: competing } = createProductionNodeListener({ ...options, stripe: anotherStripe.options });
    const secondQuote = await competing.fetch(post("/rpc/payments.createIntent", {
      cartId: buyer.cartId, idempotencyKey: "settlement-2",
    }, buyer.headers));
    assert.equal(secondQuote.status, 200);
    const { data: next } = await secondQuote.json() as { data: FixtureQuote };
    assert.equal((await complete(competing, { checkoutId: next.checkoutId, paymentIntentId: next.paymentIntentId })).status, 409);
    assert.equal(anotherStripe.hasCaptured(), false);

    const { gateway: restarted } = createProductionNodeListener(options);
    const retries = await Promise.all([complete(restarted), complete(gateway)]);
    const orders = await Promise.all(retries.map(async (response) => {
      assert.equal(response.status, 200);
      return (await response.json() as { data: { orderId: string; paymentCapturedAmount: string; pricing: { totalGrossAmount: string } } }).data;
    }));
    assert.deepEqual(orders[1], orders[0]);
    assert.equal(orders[0]?.paymentCapturedAmount, "3300");
    assert.equal(orders[0]?.pricing.totalGrossAmount, "3300");
    const balance = await gateway.rpcClient.ledger.getTrialBalance({ currencyCode: "USD" });
    assert.equal(balance.grandTotalDebits, 3300n);
    assert.equal(balance.grandTotalCredits, 3300n);
    assert.equal((await gateway.rpcClient.outbox.listPending()).filter((event) => event.eventType === "order.created").length, 1);
    assert.equal((await gateway.paymentIntentService.getPaymentIntent(quote.paymentIntentId))?.orderId, orders[0]?.orderId);
  } finally {
    await pg.close();
  }
});

it("rejects a captured payment refunded before the order transaction commits", async () => {
  const pg = new OfflinePgPool();
  try {
    const { stripe, complete, gateway, quote, buyer } = await settlementFixture(pg);
    const refund = stripeEvent("evt_checkout_refund_before_order", "charge.refunded", {
      id: "ch_fixture_refunded", payment_intent: quote.paymentIntentId, amount: 3300, currency: "usd", amount_refunded: 3300,
    });
    let refundResponse: Response | undefined;
    stripe.afterCapturedRead(async () => {
      stripe.refund(3300);
      refundResponse = await gateway.fetch(refund.clone());
    });
    const settled = await complete();
    assert.equal(refundResponse?.status, 200);
    assert.equal(settled.status, 409);
    assert.equal((await settled.json() as { error: string }).error, "Payment is no longer available for checkout");
    assert.equal((await complete()).status, 409);
    assert.equal((await gateway.fetch(post("/rpc/payments.createIntent", {
      cartId: buyer.cartId, idempotencyKey: "settlement-1",
    }, buyer.headers))).status, 409);
    assert.equal(await gateway.ordersRepo.getOrder(`ord_${quote.checkoutId}`), null);
    assert.equal((await gateway.paymentIntentService.getPaymentIntent(quote.paymentIntentId))?.orderId, undefined);
    const slots = await gateway.rpcClient.inventory.listSlots();
    assert.equal(slots.find((slot) => slot.variantId === fixtureSku)?.quantityAllocated, 0);
    assert.equal((await gateway.rpcClient.outbox.listPending()).some((event) => event.eventType === "order.created"), false);
  } finally {
    await pg.close();
  }
});

it("reconciles only the bound payment and preserves order status on later stale events", async () => {
  const pg = new OfflinePgPool();
  try {
    const { complete, gateway, quote } = await settlementFixture(pg);
    const settled = await complete();
    assert.equal(settled.status, 200);
    const { data: { orderId } } = await settled.json() as { data: { orderId: string } };
    const refundObject = {
      id: "ch_fixture_partial", amount: 3300, currency: "usd", amount_refunded: 400,
    };
    const unbound = await gateway.fetch(stripeEvent("evt_unbound", "charge.refunded", {
      ...refundObject, payment_intent: "pi_unrelated_fixture", metadata: { orderId, checkoutId: quote.checkoutId },
    }));
    assert.equal(unbound.status, 200);
    const audit = await gateway.stripeWebhookService.listProcessedEvents();
    const unboundAudit = audit.find((event) => event.eventId === "evt_unbound");
    assert.ok(unboundAudit);
    assert.equal(unboundAudit?.orderId, undefined);
    assert.equal((await gateway.ordersRepo.getOrder(orderId))?.order.paymentStatus, "CAPTURED");

    const refund = stripeEvent("evt_bound_refund", "charge.refunded", {
      ...refundObject, payment_intent: quote.paymentIntentId,
    });
    assert.equal((await gateway.fetch(refund.clone())).status, 200);
    assert.equal((await gateway.ordersRepo.getOrder(orderId))?.order.paymentStatus, "PARTIALLY_REFUNDED");
    assert.equal((await gateway.paymentIntentService.getPaymentIntent(quote.paymentIntentId))?.amountRefunded, 400n);
    const replay = await gateway.fetch(refund);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { data: { duplicate: boolean } }).data.duplicate, true);

    // Second incremental partial refund (400 -> 900 cumulative, +500 delta) must still post ledger delta!
    const refund2 = stripeEvent("evt_bound_refund_2", "charge.refunded", {
      ...refundObject, amount_refunded: 900, payment_intent: quote.paymentIntentId,
    });
    assert.equal((await gateway.fetch(refund2)).status, 200);
    assert.equal((await gateway.ordersRepo.getOrder(orderId))?.order.paymentStatus, "PARTIALLY_REFUNDED");
    assert.equal((await gateway.paymentIntentService.getPaymentIntent(quote.paymentIntentId))?.amountRefunded, 900n);

    // Duplicate cumulative refund event with 0 delta must not post duplicate ledger entries
    const refundNoDelta = stripeEvent("evt_bound_refund_nodelta", "charge.refunded", {
      ...refundObject, amount_refunded: 900, payment_intent: quote.paymentIntentId,
    });
    assert.equal((await gateway.fetch(refundNoDelta)).status, 200);

    const dispute = await gateway.fetch(stripeEvent("evt_bound_dispute", "charge.dispute.created", {
      id: "dp_fixture", payment_intent: quote.paymentIntentId, amount: 2400, currency: "usd",
    }));
    assert.equal(dispute.status, 200);
    const lateSuccess = await gateway.fetch(stripeEvent("evt_late_success", "payment_intent.succeeded", {
      id: quote.paymentIntentId, amount: 3300, currency: "usd",
    }));
    assert.equal(lateSuccess.status, 200);
    const order = (await gateway.ordersRepo.getOrder(orderId))?.order;
    assert.equal(order?.paymentStatus, "DISPUTED");
    assert.equal(order?.paymentTransactionId, quote.paymentIntentId);
    const events = await gateway.rpcClient.outbox.listPending();
    assert.equal(events.filter((event) => event.eventType === "payment.refunded").length, 2);
    assert.equal(events.filter((event) => event.eventType === "payment.disputed").length, 1);

    // Verify double-entry subledger reconciled both partial refunds (400 + 500) and dispute (2400) cleanly!
    const trialBalance = await gateway.subledger.getTrialBalance("USD");
    assert.equal(trialBalance.isBalanced, true);
    assert.equal(trialBalance.grandTotalDebits, trialBalance.grandTotalCredits);
    const cashAccount = trialBalance.accounts.find((a) => a.accountCode === "CASH_GATEWAY_CLEARING");
    assert.equal(cashAccount?.debitTotal, 3300n);
    assert.equal(cashAccount?.creditTotal, 3300n); // 400 + 500 external refunds + 2400 dispute
    assert.equal(cashAccount?.netBalance, 0n);
    const refundClearing = trialBalance.accounts.find((a) => a.accountCode === "CUSTOMER_REFUND_CLEARING");
    assert.equal(refundClearing?.debitTotal, 3300n);
  } finally {
    await pg.close();
  }
});

async function seedCheckoutCatalog(pg: OfflinePgPool) {
  const channelId = "00000000-0000-4000-8000-000000000001";
  const typeId = "00000000-0000-4000-8000-000000000002";
  const productId = "00000000-0000-4000-8000-000000000003";
  await pg.query(`INSERT INTO channels (id, slug, name, currency_code, default_country)
                  VALUES ($1, 'us-retail', 'Fixture retail', 'USD', 'US')`, [channelId]);
  await pg.query(`INSERT INTO product_types (id, slug, name) VALUES ($1, 'fixture', 'Fixture')`, [typeId]);
  await pg.query(`INSERT INTO products (id, product_type_id, slug, name)
                  VALUES ($1, $2, 'fixture-product', 'Fixture product')`, [productId, typeId]);
  await pg.query(`INSERT INTO product_variants (id, product_id, sku, name)
                  VALUES ($1, $2, $3, 'Fixture variant')`, [fixtureVariantId, productId, fixtureSku]);
  await pg.query(`INSERT INTO variant_channel_listings (id, variant_id, channel_id, is_published, price_amount)
                  VALUES ('00000000-0000-4000-8000-000000000005', $1, $2, true, 1250)`, [fixtureVariantId, channelId]);
}

async function buyerCart(gateway: ReturnType<typeof createProductionNodeListener>["gateway"], email: string) {
  const registered = await gateway.fetch(post("/rpc/customers.register", { email, password: "fixture password", fullName: "Fixture buyer" }));
  assert.equal(registered.status, 200);
  const { data } = await registered.json() as { data: { sessionToken: string } };
  const headers = { authorization: `Bearer ${data.sessionToken}` };
  const created = await gateway.fetch(post("/rpc/carts.createOrGet", {
    channelSlug: "us-retail", currencyCode: "EUR", shippingBaseAmount: "1", taxMode: "TAX_INCLUSIVE",
  }, headers));
  assert.equal(created.status, 200);
  const { data: { cartId } } = await created.json() as { data: { cartId: string } };
  assert.equal((await gateway.fetch(post("/rpc/carts.upsertLine", {
    cartId, variantId: fixtureVariantId, sku: "untrusted-alias", quantity: 2, baseUnitPrice: "1", taxRateBps: 0,
  }, headers))).status, 200);
  return { headers, cartId };
}

it("requires durable storage for production checkout using the default Stripe transport", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: {
      customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
      checkoutPolicy: fixtureCheckoutPolicy,
    }, stripe: { stripeSecretKey: "sk_test_disabled_checkout_fixture" } });
    const buyer = await buyerCart(gateway, "ephemeral-payer@example.test");
    const attempt = await gateway.fetch(post("/rpc/payments.createIntent", {
      cartId: buyer.cartId, idempotencyKey: "ephemeral-1",
    }, buyer.headers));
    assert.equal(attempt.status, 503);
  } finally {
    await pg.close();
  }
});

it("uses the published variant price and configured tax and freight for a production payment", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({ pgPool: pg, access: {
      customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
      checkoutPolicy: fixtureCheckoutPolicy,
    }, stripe: {
      stripeSecretKey: "sk_test_settlement_fixture",
      fetchImpl: async (_url, init) => {
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("amount"), "3300");
        assert.equal(form.get("currency"), "usd");
        assert.equal(form.get("capture_method"), "manual");
        assert.equal(form.has("payment_method"), false);
        return Response.json({ id: "pi_fixture_priced", client_secret: "pi_fixture_priced_secret", status: "requires_payment_method", amount: 3300, currency: "usd", capture_method: "manual" });
      },
    } });
    await gateway.ready();
    await seedCheckoutCatalog(pg);
    const buyer = await buyerCart(gateway, "payer@example.test");
    const other = await buyerCart(gateway, "other-payer@example.test");
    const intent = { cartId: buyer.cartId, idempotencyKey: "retry-1", amount: "1", currencyCode: "EUR" };
    assert.equal((await gateway.fetch(post("/rpc/payments.createIntent", intent))).status, 401);
    assert.equal((await gateway.fetch(post("/rpc/payments.createIntent", intent, other.headers))).status, 404);
    const response = await gateway.fetch(post("/rpc/payments.createIntent", intent, buyer.headers));
    assert.equal(response.status, 200);
    const { data: quote } = await response.json() as { data: { checkoutId: string; paymentIntentId: string; amount: string; currencyCode: string } };
    assert.equal(quote.amount, "3300");
    assert.equal(quote.currencyCode, "USD");
    await pg.query("UPDATE variant_channel_listings SET is_published = false WHERE variant_id = $1", [fixtureVariantId]);
    const repeated = await gateway.fetch(post("/rpc/payments.createIntent", intent, buyer.headers));
    assert.equal(repeated.status, 200);
    assert.deepEqual((await repeated.json() as { data: unknown }).data, quote);
    assert.equal((await gateway.fetch(post("/rpc/payments.createIntent", {
      ...intent, idempotencyKey: "new-quote",
    }, buyer.headers))).status, 422);
  } finally {
    await pg.close();
  }
});

it("enforces RBAC permissions on production rbac.* inspection and role mutation RPCs", async () => {
  const pg = new OfflinePgPool();
  const adminSessionSecret = "isolated-admin-session-secret-for-rbac-rpc";
  const password = "test-only super admin password";
  try {
    await runMigrations(pg);
    const auth = new PgAdminAuthRbacService(pg, { signingSecret: adminSessionSecret });
    await auth.createOrUpdateRole({
      roleSlug: "SUPER_ADMIN",
      displayName: "Super Admin",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    await auth.createOrUpdateRole({
      roleSlug: "FINANCE_AUDITOR",
      displayName: "Finance Auditor",
      permissions: ROLE_PERMISSION_MATRIX.FINANCE_AUDITOR,
    });
    const superAdmin = await auth.createAdminUser({
      email: "root@example.test",
      displayName: "Root Admin",
      roleSlug: "SUPER_ADMIN",
      passwordPlain: password,
    });
    const auditor = await auth.createAdminUser({
      email: "audit@example.test",
      displayName: "Auditor",
      roleSlug: "FINANCE_AUDITOR",
      passwordPlain: password,
    });

    const { gateway } = createProductionNodeListener({ pgPool: pg, access: { adminSessionSecret } });

    const auditorLogin = await gateway.fetch(post("/api/admin/login", { email: auditor.email, password }));
    const auditorToken = ((await auditorLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const auditorHeaders = { authorization: `Bearer ${auditorToken}` };

    assert.equal((await gateway.fetch(post("/rpc/rbac.listRoles", {}, auditorHeaders))).status, 200);
    assert.equal((await gateway.fetch(post("/rpc/rbac.listAuditLogs", { limit: 10 }, auditorHeaders))).status, 200);
    assert.equal(
      (await gateway.fetch(post("/rpc/rbac.upsertRole", {
        roleSlug: "CATALOG_EDITOR",
        displayName: "Catalog Editor",
        permissions: ["cockpit:read"],
      }, auditorHeaders))).status,
      403
    );

    const superLogin = await gateway.fetch(post("/api/admin/login", { email: superAdmin.email, password }));
    const superToken = ((await superLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const superHeaders = { authorization: `Bearer ${superToken}` };

    const upsertRes = await gateway.fetch(post("/rpc/rbac.upsertRole", {
      roleSlug: "CATALOG_EDITOR",
      displayName: "Catalog Editor",
      description: "Manages PIM and catalog listings",
      permissions: ["cockpit:read", "configurator:deploy_dag"],
    }, superHeaders));
    assert.equal(upsertRes.status, 200);
    const rolesRes = await gateway.fetch(post("/rpc/rbac.listRoles", {}, superHeaders));
    assert.equal(rolesRes.status, 200);
    const rolesBody = (await rolesRes.json()) as { data: { roleSlug: string }[] };
    assert.ok(rolesBody.data.some((r) => r.roleSlug === "CATALOG_EDITOR"));

    assert.equal(
      (await gateway.fetch(post("/rpc/inventory.adjustSlot", {
        warehouseId: "WH-PROD-1",
        variantId: "SKU-PROD-1",
        quantityOnHand: 25,
      }, auditorHeaders))).status,
      403
    );
    const adjustRes = await gateway.fetch(post("/rpc/inventory.adjustSlot", {
      warehouseId: "WH-PROD-1",
      variantId: "SKU-PROD-1",
      quantityOnHand: 25,
    }, superHeaders));
    assert.equal(adjustRes.status, 200);
    assert.equal(((await adjustRes.json()) as { data: { quantityOnHand: number } }).data.quantityOnHand, 25);
    assert.equal(
      (await gateway.fetch(post("/rpc/inventory.adjustSlot", {
        warehouseId: "WH-PROD-1",
        variantId: "SKU-PROD-1",
        quantityOnHand: -1,
      }, superHeaders))).status,
      400
    );
  } finally {
    await pg.close();
  }
});

it("scopes customer profile/order history and rejects forged client voucher discounts in production", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        customerSessionSecret: "isolated-customer-session-secret-for-orders-scope",
      },
    });
    await gateway.ready();

    const buyerReg = await gateway.fetch(post("/rpc/customers.register", {
      email: "orders-buyer@example.test",
      password: "fixture password",
      fullName: "Orders Buyer",
    }));
    const otherReg = await gateway.fetch(post("/rpc/customers.register", {
      email: "orders-other@example.test",
      password: "fixture password",
      fullName: "Orders Other",
    }));
    const buyer = ((await buyerReg.json()) as { data: { customer: { customerId: string }; sessionToken: string } }).data;
    const other = ((await otherReg.json()) as { data: { customer: { customerId: string }; sessionToken: string } }).data;
    const buyerHeaders = { authorization: `Bearer ${buyer.sessionToken}` };
    const otherHeaders = { authorization: `Bearer ${other.sessionToken}` };

    const meRes = await gateway.fetch(post("/rpc/customers.me", {}, buyerHeaders));
    assert.equal(meRes.status, 200);
    assert.equal(((await meRes.json()) as { data: { customerId: string } }).data.customerId, buyer.customer.customerId);
    assert.equal((await gateway.fetch(post("/rpc/customers.me", { customerId: other.customer.customerId }, buyerHeaders))).status, 403);

    await gateway.ordersRepo.upsertOrder({
      orderId: "ord_cust_scope_1",
      checkoutId: "chk_cust_scope_1",
      customerId: buyer.customer.customerId,
      channelSlug: "us-retail",
      currencyCode: "USD",
      paymentStatus: "CAPTURED",
      fulfillmentStatus: "UNFULFILLED",
      paymentTransactionId: "pi_cust_scope_1",
      paymentCapturedAmount: 5000n,
      createdAt: "2026-12-10T00:00:00.000Z",
      shipments: [],
      pricing: {
        currencyCode: "USD",
        taxMode: "TAX_EXCLUSIVE",
        lines: [],
        subtotalNetAmount: 5000n,
        totalDiscountAmount: 0n,
        shippingNetAmount: 0n,
        shippingTaxAmount: 0n,
        shippingGrossAmount: 0n,
        totalTaxAmount: 0n,
        totalGrossAmount: 5000n,
        appliedDiscounts: [],
        suppressedDiscounts: [],
      },
    });

    const listRes = await gateway.fetch(post("/rpc/customers.listOrders", { limit: 10 }, buyerHeaders));
    assert.equal(listRes.status, 200);
    assert.equal(((await listRes.json()) as { data: { items: unknown[] } }).data.items.length, 1);
    assert.equal((await gateway.fetch(post("/rpc/customers.getOrder", { orderId: "ord_cust_scope_1" }, buyerHeaders))).status, 200);
    assert.equal((await gateway.fetch(post("/rpc/customers.getOrder", { orderId: "ord_cust_scope_1" }, otherHeaders))).status, 404);

    const cartRes = await gateway.fetch(post("/rpc/carts.createOrGet", { channelSlug: "us-retail" }, buyerHeaders));
    const { cartId } = ((await cartRes.json()) as { data: { cartId: string } }).data;
    const forgedVoucher = await gateway.fetch(post("/rpc/carts.applyVoucher", {
      cartId,
      voucherCode: "FREE-MONEY",
      discount: { value: { type: "FIXED", amount: "99999" } },
    }, buyerHeaders));
    assert.equal(forgedVoucher.status, 422);
  } finally {
    await pg.close();
  }
});

it("enforces RBAC on production orders.fulfill and orders.cancel and executes full lifecycle", async () => {
  const pg = new OfflinePgPool();
  const adminSessionSecret = "isolated-admin-session-secret-for-fulfill-cancel";
  const password = "test-only ops admin password";
  try {
    await runMigrations(pg);
    const auth = new PgAdminAuthRbacService(pg, { signingSecret: adminSessionSecret });
    await auth.createOrUpdateRole({
      roleSlug: "MERCHANT_OPS",
      displayName: "Merchant Ops",
      permissions: ROLE_PERMISSION_MATRIX.MERCHANT_OPS,
    });
    await auth.createOrUpdateRole({
      roleSlug: "FINANCE_AUDITOR",
      displayName: "Finance Auditor",
      permissions: ROLE_PERMISSION_MATRIX.FINANCE_AUDITOR,
    });
    const ops = await auth.createAdminUser({
      email: "ops-fulfill@example.test",
      displayName: "Ops Manager",
      roleSlug: "MERCHANT_OPS",
      passwordPlain: password,
    });
    const auditor = await auth.createAdminUser({
      email: "audit-fulfill@example.test",
      displayName: "Auditor",
      roleSlug: "FINANCE_AUDITOR",
      passwordPlain: password,
    });

    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: { adminSessionSecret },
    });
    await gateway.ready();

    await gateway.inventoryService.upsertExternalSlots([
      {
        warehouseId: "WH-FUL-1",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-FUL-1",
        quantityOnHand: 10,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    const checkoutA = await gateway.rpcClient.checkout.complete({
      idempotencyKey: "prod-ful-chk-a",
      input: {
        checkoutId: "chk_prod_ful_a",
        channelSlug: "us-retail",
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        paymentToken: "pm_card_visa",
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [{ lineId: "L1", variantId: "SKU-FUL-1", quantity: 2, baseUnitPrice: 5000n, taxRateBps: 0 }],
        },
      },
    });
    const checkoutB = await gateway.rpcClient.checkout.complete({
      idempotencyKey: "prod-ful-chk-b",
      input: {
        checkoutId: "chk_prod_ful_b",
        channelSlug: "us-retail",
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        paymentToken: "pm_card_visa",
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [{ lineId: "L1", variantId: "SKU-FUL-1", quantity: 3, baseUnitPrice: 5000n, taxRateBps: 0 }],
        },
      },
    });
    const orderA = checkoutA.output!.orderId;
    const orderB = checkoutB.output!.orderId;

    const auditorLogin = await gateway.fetch(post("/api/admin/login", { email: auditor.email, password }));
    const auditorToken = ((await auditorLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const auditorHeaders = { authorization: `Bearer ${auditorToken}` };

    assert.equal(
      (await gateway.fetch(post("/rpc/orders.fulfill", { idempotencyKey: "f-deny", input: { orderId: orderA } }, auditorHeaders))).status,
      403
    );
    assert.equal(
      (await gateway.fetch(post("/rpc/orders.cancel", { idempotencyKey: "c-deny", input: { orderId: orderB } }, auditorHeaders))).status,
      403
    );

    const opsLogin = await gateway.fetch(post("/api/admin/login", { email: ops.email, password }));
    const opsToken = ((await opsLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const opsHeaders = { authorization: `Bearer ${opsToken}` };

    const fulfillRes = await gateway.fetch(post("/rpc/orders.fulfill", {
      idempotencyKey: "f-allow-a",
      input: { orderId: orderA, carrier: "FedEx", trackingNumber: "FX-123" },
    }, opsHeaders));
    assert.equal(fulfillRes.status, 200);
    assert.equal(((await fulfillRes.json()) as { data: { status: string } }).data.status, "COMPLETED");

    const cancelRes = await gateway.fetch(post("/rpc/orders.cancel", {
      idempotencyKey: "c-allow-b",
      input: { orderId: orderB, reason: "Out of SLA" },
    }, opsHeaders));
    assert.equal(cancelRes.status, 200);
    const cancelData = ((await cancelRes.json()) as { data: { status: string; output: { releasedStockUnits: number } } }).data;
    assert.equal(cancelData.status, "COMPLETED");
    assert.equal(cancelData.output.releasedStockUnits, 3);

    const slot = await gateway.inventoryService.getSlot("WH-FUL-1", "SKU-FUL-1");
    assert.equal(slot?.quantityOnHand, 8);
    assert.equal(slot?.quantityAllocated, 0);
  } finally {
    await pg.close();
  }
});

it("exposes active channels publicly while enforcing RBAC on channels.upsert and custom pim.sync", async () => {
  const pg = new OfflinePgPool();
  const adminSessionSecret = "isolated-admin-session-secret-for-channels-pim";
  const password = "test-only super admin password";
  try {
    await runMigrations(pg);
    const auth = new PgAdminAuthRbacService(pg, { signingSecret: adminSessionSecret });
    await auth.createOrUpdateRole({
      roleSlug: "SUPER_ADMIN",
      displayName: "Super Admin",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    await auth.createOrUpdateRole({
      roleSlug: "MERCHANT_OPS",
      displayName: "Merchant Ops",
      permissions: ROLE_PERMISSION_MATRIX.MERCHANT_OPS,
    });
    const superAdmin = await auth.createAdminUser({
      email: "super-ch@example.test",
      displayName: "Super Admin",
      roleSlug: "SUPER_ADMIN",
      passwordPlain: password,
    });
    const ops = await auth.createAdminUser({
      email: "ops-ch@example.test",
      displayName: "Ops",
      roleSlug: "MERCHANT_OPS",
      passwordPlain: password,
    });

    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: { adminSessionSecret },
    });

    assert.equal((await gateway.fetch(post("/rpc/channels.upsert", {
      slug: "uk-retail", name: "UK Retail", currencyCode: "GBP", defaultCountry: "GB",
    }))).status, 401);

    const opsLogin = await gateway.fetch(post("/api/admin/login", { email: ops.email, password }));
    const opsToken = ((await opsLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    assert.equal((await gateway.fetch(post("/rpc/channels.upsert", {
      slug: "uk-retail", name: "UK Retail", currencyCode: "GBP", defaultCountry: "GB",
    }, { authorization: `Bearer ${opsToken}` }))).status, 403);

    const superLogin = await gateway.fetch(post("/api/admin/login", { email: superAdmin.email, password }));
    const superToken = ((await superLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const superHeaders = { authorization: `Bearer ${superToken}` };

    const upsertActive = await gateway.fetch(post("/rpc/channels.upsert", {
      slug: "uk-retail", name: "UK Retail", currencyCode: "GBP", defaultCountry: "GB", isActive: true,
    }, superHeaders));
    assert.equal(upsertActive.status, 200);
    await gateway.fetch(post("/rpc/channels.upsert", {
      slug: "staging-hidden", name: "Hidden", currencyCode: "USD", defaultCountry: "US", isActive: false,
    }, superHeaders));

    const publicChannels = await gateway.fetch(post("/rpc/channels.list", { includeInactive: true }));
    assert.equal(publicChannels.status, 200);
    const chList = ((await publicChannels.json()) as { data: { slug: string }[] }).data;
    assert.ok(chList.some((c) => c.slug === "uk-retail"));
    assert.equal(chList.some((c) => c.slug === "staging-hidden"), false);

    const customPimRes = await gateway.fetch(post("/rpc/pim.sync", {
      payload: { ...SAMPLE_AKENEO_PIM_EXPORT, exportId: "exp_prod_custom_01" },
    }, superHeaders));
    assert.equal(customPimRes.status, 200);
    const customPimData = ((await customPimRes.json()) as { data: { ok: boolean } }).data;
    assert.equal(customPimData.ok, true);
  } finally {
    await pg.close();
  }
});

it("serves production storefront publicly, gates /metrics & SSE behind RBAC, and resolves server-side vouchers", async () => {
  const pg = new OfflinePgPool();
  const adminSessionSecret = "isolated-admin-session-secret-for-telemetry-vouchers";
  const customerSessionSecret = "isolated-customer-session-secret-for-vouchers";
  const password = "test-only super admin password";
  try {
    await runMigrations(pg);
    const auth = new PgAdminAuthRbacService(pg, { signingSecret: adminSessionSecret });
    await auth.createOrUpdateRole({
      roleSlug: "SUPER_ADMIN",
      displayName: "Super Admin",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    await auth.createOrUpdateRole({
      roleSlug: "FINANCE_AUDITOR",
      displayName: "Finance Auditor",
      permissions: ROLE_PERMISSION_MATRIX.FINANCE_AUDITOR,
    });
    const superAdmin = await auth.createAdminUser({
      email: "super-obs@example.test",
      displayName: "Super Obs",
      roleSlug: "SUPER_ADMIN",
      passwordPlain: password,
    });
    const auditor = await auth.createAdminUser({
      email: "audit-obs@example.test",
      displayName: "Audit Obs",
      roleSlug: "FINANCE_AUDITOR",
      passwordPlain: password,
    });

    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: { adminSessionSecret, customerSessionSecret },
    });

    // Public Production Storefront (GET /)
    const storefrontRes = await gateway.fetch(new Request("http://localhost/"));
    assert.equal(storefrontRes.status, 200);
    const storefrontHtml = await storefrontRes.text();
    assert.match(storefrontHtml, /\/rpc\/payments\.createIntent/);
    assert.equal(storefrontHtml.includes("/api/demo/"), false);

    // /metrics and /api/admin/events must deny unauthenticated requests
    assert.equal((await gateway.fetch(new Request("http://localhost/metrics"))).status, 401);
    assert.equal((await gateway.fetch(new Request("http://localhost/api/admin/events"))).status, 401);

    const auditorLogin = await gateway.fetch(post("/api/admin/login", { email: auditor.email, password }));
    const auditorToken = ((await auditorLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const auditorHeaders = { authorization: `Bearer ${auditorToken}` };

    assert.equal(
      (await gateway.fetch(post("/rpc/discounts.upsertVoucher", {
        code: "SAVE20",
        discountType: "PERCENTAGE",
        discountValue: "2000",
      }, auditorHeaders))).status,
      403
    );

    const superLogin = await gateway.fetch(post("/api/admin/login", { email: superAdmin.email, password }));
    const superToken = ((await superLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const superHeaders = { authorization: `Bearer ${superToken}` };

    const upsertVoucherRes = await gateway.fetch(post("/rpc/discounts.upsertVoucher", {
      code: "SAVE20",
      discountType: "PERCENTAGE",
      discountValue: "2000",
      channelSlug: "us-retail",
      minOrderAmount: "1000",
      usageLimit: 10,
      isActive: true,
    }, superHeaders));
    assert.equal(upsertVoucherRes.status, 200);

    // Seed published catalog ($12.50 x 2 = $25.00 >= $10.00 minOrderAmount) so authoritative pricing meets voucher threshold
    await seedCheckoutCatalog(pg);

    // Customer applies server-side voucherCode (without forged client discount payload)
    const buyer = await buyerCart(gateway, "voucher-buyer@example.test");
    const applyRes = await gateway.fetch(post("/rpc/carts.applyVoucher", {
      cartId: buyer.cartId,
      voucherCode: "SAVE20",
    }, buyer.headers));
    assert.equal(applyRes.status, 200);
    const appliedCart = ((await applyRes.json()) as { data: { voucherCode: string; pricing: { totalNetAmount: string } } }).data;
    assert.equal(appliedCart.voucherCode, "SAVE20");
    // Authoritative catalog price (2 x 1250 = 2500) minus 20% voucher = 2000 (client-supplied baseUnitPrice "1" ignored!)
    assert.equal(appliedCart.pricing.totalNetAmount, "2000");

    // /metrics returns Prometheus text metrics for authorized admin
    const metricsRes = await gateway.fetch(new Request("http://localhost/metrics", { headers: auditorHeaders }));
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /super_commerce_http_requests_total/);
    assert.match(metricsText, /super_commerce_rpc_calls_total/);

    // /api/admin/events streams SSE frames and cleans up on abort
    const ac = new AbortController();
    const sseRes = await gateway.fetch(
      new Request("http://localhost/api/admin/events", { headers: auditorHeaders, signal: ac.signal })
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    gateway.adminSseBus.publish({ type: "test.ping", channel: "us-retail", summary: "ok" });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const chunk1 = decoder.decode((await reader.read()).value);
    const chunk2 = decoder.decode((await reader.read()).value);
    assert.match(chunk1 + chunk2, /event: rpc\.discounts\.upsertVoucher/);
    assert.match(chunk1 + chunk2, /event: test\.ping/);
    ac.abort();
    await reader.cancel();
  } finally {
    await pg.close();
  }
});

it("applies server-verified vouchers in production checkout and enforces usage_limit before Stripe capture", async () => {
  const pg = new OfflinePgPool();
  const capturedIntents: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/payment_intents" && init?.method === "POST") {
      const form = new URLSearchParams(String(init.body));
      const idx = form.get("metadata[checkoutId]")?.slice(-4) ?? "x";
      const piId = `pi_voucher_${idx}`;
      return Response.json({
        id: piId,
        amount: Number(form.get("amount")),
        currency: "usd",
        capture_method: "manual",
        status: "requires_payment_method",
        amount_capturable: 0,
        amount_received: 0,
        client_secret: `${piId}_secret`,
      });
    }
    const getMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(path);
    if (getMatch && init?.method === "GET") {
      const piId = getMatch[1]!;
      const isCaptured = capturedIntents.includes(piId);
      return Response.json({
        id: piId,
        amount: 2750,
        currency: "usd",
        capture_method: "manual",
        status: isCaptured ? "succeeded" : "requires_capture",
        amount_capturable: isCaptured ? 0 : 2750,
        amount_received: isCaptured ? 2750 : 0,
        latest_charge: isCaptured
          ? {
              payment_intent: piId,
              captured: true,
              paid: true,
              disputed: false,
              currency: "usd",
              amount_captured: 2750,
              amount_refunded: 0,
            }
          : null,
      });
    }
    const capMatch = /^\/v1\/payment_intents\/([^/]+)\/capture$/.exec(path);
    if (capMatch && init?.method === "POST") {
      const piId = capMatch[1]!;
      capturedIntents.push(piId);
      return Response.json({ id: piId, status: "succeeded" });
    }
    throw new Error(`Unexpected Stripe call: ${path}`);
  };

  try {
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      stripe: { stripeSecretKey: "sk_test_voucher_settlement", fetchImpl },
      access: {
        customerSessionSecret: "isolated-customer-session-secret-for-voucher-checkout",
        checkoutPolicy: fixtureCheckoutPolicy,
      },
    });
    await gateway.ready();
    await seedCheckoutCatalog(pg);
    await gateway.inventoryService.upsertExternalSlots([
      {
        warehouseId: "wh-voucher",
        variantId: fixtureSku,
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        quantityOnHand: 10,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    await gateway.discountsService.upsertVoucher({
      code: "SAVE20",
      discountType: "PERCENTAGE",
      discountValue: 2_000n,
      channelSlug: "us-retail",
      minOrderAmount: 1_000n,
      usageLimit: 1,
      isActive: true,
    });

    const buyer1 = await buyerCart(gateway, "v-buyer1@example.test");
    const buyer2 = await buyerCart(gateway, "v-buyer2@example.test");
    assert.equal(
      (await gateway.fetch(post("/rpc/carts.applyVoucher", { cartId: buyer1.cartId, voucherCode: "SAVE20" }, buyer1.headers))).status,
      200
    );
    assert.equal(
      (await gateway.fetch(post("/rpc/carts.applyVoucher", { cartId: buyer2.cartId, voucherCode: "SAVE20" }, buyer2.headers))).status,
      200
    );

    const intent1Res = await gateway.fetch(
      post("/rpc/payments.createIntent", { cartId: buyer1.cartId, idempotencyKey: "v-quote-1" }, buyer1.headers)
    );
    const intent2Res = await gateway.fetch(
      post("/rpc/payments.createIntent", { cartId: buyer2.cartId, idempotencyKey: "v-quote-2" }, buyer2.headers)
    );
    assert.equal(intent1Res.status, 200);
    assert.equal(intent2Res.status, 200);

    const quote1 = ((await intent1Res.json()) as { data: FixtureQuote & { voucherCode?: string } }).data;
    const quote2 = ((await intent2Res.json()) as { data: FixtureQuote & { voucherCode?: string } }).data;
    // 2500 - 20% (500) = 2000 net + 500 shipping = 2500 net + 10% tax (250) = 2750 gross
    assert.equal(quote1.amount, "2750");
    assert.equal(quote1.voucherCode, "SAVE20");
    assert.equal(quote2.amount, "2750");

    // Buyer 1 settles first: succeeds, records balanced ledger, consumes usage_limit=1
    const complete1 = await gateway.fetch(
      post("/rpc/checkout.complete", { checkoutId: quote1.checkoutId, paymentIntentId: quote1.paymentIntentId }, buyer1.headers)
    );
    assert.equal(complete1.status, 200);
    assert.equal(capturedIntents.length, 1);

    const voucherAfter = await gateway.discountsService.getVoucher("SAVE20");
    assert.equal(voucherAfter?.usedCount, 1);
    const trialBalance = await gateway.subledger.getTrialBalance("USD");
    assert.equal(trialBalance.isBalanced, true);
    assert.equal(trialBalance.grandTotalDebits, 2_750n);

    // Buyer 2 attempts completion: rejected at prepare() with 409 BEFORE capturing Buyer 2's card
    const complete2 = await gateway.fetch(
      post("/rpc/checkout.complete", { checkoutId: quote2.checkoutId, paymentIntentId: quote2.paymentIntentId }, buyer2.headers)
    );
    assert.equal(complete2.status, 409);
    assert.equal(capturedIntents.length, 1);
  } finally {
    await pg.close();
  }
});

it("applies security headers, rate-limits auth endpoints, and rejects oversized HTTP bodies with 413", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: "isolated-admin-session-secret-for-tests-only",
        customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
        authRateLimit: { maxAttempts: 2, windowMs: 60_000 },
      },
    });
    const healthRes = await gateway.fetch(new Request("http://localhost/healthz"));
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(healthRes.headers.get("x-frame-options"), "DENY");

    const clientHeaders = { "x-forwarded-for": "203.0.113.10" };
    assert.equal((await gateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, clientHeaders))).status, 401);
    assert.equal((await gateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, clientHeaders))).status, 401);
    const throttledAdmin = await gateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, clientHeaders));
    assert.equal(throttledAdmin.status, 429);
    assert.ok(Number(throttledAdmin.headers.get("retry-after")) >= 1);

    assert.equal((await gateway.fetch(post("/rpc/customers.login", { email: "c@example.test", password: "bad" }, clientHeaders))).status, 401);
    assert.equal((await gateway.fetch(post("/rpc/customers.login", { email: "c@example.test", password: "bad" }, clientHeaders))).status, 401);
    assert.equal((await gateway.fetch(post("/rpc/customers.login", { email: "c@example.test", password: "bad" }, clientHeaders))).status, 429);
  } finally {
    await pg.close();
  }

  const serverHandle = await startProductionApiServer({
    host: "127.0.0.1",
    port: 0,
    pgPool: new OfflinePgPool(),
    access: {
      adminSessionSecret: "isolated-admin-session-secret-for-tests-only",
      customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
    },
  });
  try {
    const addr = serverHandle.server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const oversized = "x".repeat(1_100_000);
    const res = await fetch(`${baseUrl}/rpc/catalog.search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queryText: oversized }),
    });
    assert.equal(res.status, 413);
    const payload = (await res.json()) as { ok: boolean; error: string };
    assert.equal(payload.ok, false);
  } finally {
    await serverHandle.close();
  }
});

it("ignores spoofed X-Forwarded-For unless trustProxy is enabled and shares limits via PgAuthRateLimiter", async () => {
  const pg = new OfflinePgPool();
  try {
    await runMigrations(pg);
    // 1. Default trustProxy=false: spoofed X-Forwarded-For headers must share the socket bucket
    const { gateway: strictGateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: "isolated-admin-session-secret-for-tests-only",
        authRateLimit: { maxAttempts: 2, windowMs: 60_000 },
        trustProxy: false,
      },
    });
    assert.equal(
      (await strictGateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, {
        "x-forwarded-for": "198.51.100.1",
        [INTERNAL_SOCKET_IP_HEADER]: "10.0.0.9",
      }))).status,
      401
    );
    assert.equal(
      (await strictGateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, {
        "x-forwarded-for": "198.51.100.2",
        [INTERNAL_SOCKET_IP_HEADER]: "10.0.0.9",
      }))).status,
      401
    );
    assert.equal(
      (await strictGateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, {
        "x-forwarded-for": "198.51.100.3",
        [INTERNAL_SOCKET_IP_HEADER]: "10.0.0.9",
      }))).status,
      429
    );

    // 2. trustProxy=true: distinct forwarded IPs get independent buckets
    const { gateway: proxyGateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: "isolated-admin-session-secret-for-tests-only",
        authRateLimit: { maxAttempts: 1, windowMs: 60_000 },
        trustProxy: true,
      },
    });
    assert.equal(
      (await proxyGateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, {
        "x-forwarded-for": "203.0.113.50",
      }))).status,
      401
    );
    assert.equal(
      (await proxyGateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, {
        "x-forwarded-for": "203.0.113.51",
      }))).status,
      401
    );
    assert.equal(
      (await proxyGateway.fetch(post("/api/admin/login", { email: "nope@example.test", password: "bad" }, {
        "x-forwarded-for": "203.0.113.50",
      }))).status,
      429
    );

    // 3. Cross-replica PgAuthRateLimiter shares attempts through PostgreSQL
    const replicaA = new PgAuthRateLimiter(pg, { maxAttempts: 2, windowMs: 60_000 });
    const replicaB = new PgAuthRateLimiter(pg, { maxAttempts: 2, windowMs: 60_000 });
    const now = Date.now();
    assert.equal((await replicaA.check("admin.login:shared-ip", now)).allowed, true);
    assert.equal((await replicaB.check("admin.login:shared-ip", now + 100)).allowed, true);
    const blocked = await replicaA.check("admin.login:shared-ip", now + 200);
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) {
      assert.ok(blocked.retryAfterSeconds >= 1);
    }
  } finally {
    await pg.close();
  }
});

it("returns 503 from /healthz when PostgreSQL is unavailable and enforces production fail-fast guards", async () => {
  const brokenPool = new OfflinePgPool();
  const originalQuery = brokenPool.query.bind(brokenPool);
  let failVersionQuery = false;
  brokenPool.query = async (sql, params) => {
    if (failVersionQuery && sql.includes("current_setting('server_version')")) {
      throw new Error("simulated database outage");
    }
    return originalQuery(sql, params);
  };
  try {
    const { gateway } = createProductionNodeListener({ pgPool: brokenPool, access: {} });
    await gateway.ready();
    failVersionQuery = true;
    const res = await gateway.fetch(new Request("http://localhost/healthz"));
    assert.equal(res.status, 503);
    const body = (await res.json()) as { status: string; database: string; pgVersion: string | null };
    assert.equal(body.status, "error");
    assert.equal(body.database, "unavailable");
    assert.equal(body.pgVersion, null);
  } finally {
    await brokenPool.close();
  }

  const prevNodeEnv = process.env["NODE_ENV"];
  const prevWire = process.env["SUPER_PG_USE_WIRE"];
  const prevPass = process.env["SUPER_PG_PASSWORD"];
  try {
    process.env["NODE_ENV"] = "production";
    delete process.env["SUPER_PG_USE_WIRE"];
    delete process.env["SUPER_PG_PASSWORD"];
    assert.throws(() => resolvePgConfigFromEnv(), /SUPER_PG_PASSWORD/);
    await assert.rejects(() => startProductionApiServer({ host: "127.0.0.1", port: 0 }), /SUPER_PG_USE_WIRE=1/);
    assert.throws(() => createBackgroundMaintenanceDaemon(), /SUPER_PG_USE_WIRE=1/);
  } finally {
    if (prevNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = prevNodeEnv;
    if (prevWire === undefined) delete process.env["SUPER_PG_USE_WIRE"];
    else process.env["SUPER_PG_USE_WIRE"] = prevWire;
    if (prevPass === undefined) delete process.env["SUPER_PG_PASSWORD"];
    else process.env["SUPER_PG_PASSWORD"] = prevPass;
  }
});

it("enforces production CORS allowlist and supports channels/product GraphQL read queries", async () => {
  const pg = new OfflinePgPool();
  try {
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        allowedCorsOrigins: ["https://shop.example.com"],
      },
    });
    const allowedRes = await gateway.fetch(
      new Request("http://localhost/rpc/catalog.search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://shop.example.com",
        },
        body: JSON.stringify({ channelSlug: "us-retail" }),
      })
    );
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get("access-control-allow-origin"), "https://shop.example.com");

    const blockedRes = await gateway.fetch(
      new Request("http://localhost/rpc/catalog.search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({ channelSlug: "us-retail" }),
      })
    );
    assert.equal(blockedRes.status, 200);
    assert.equal(blockedRes.headers.get("access-control-allow-origin"), null);

    // GraphQL channels & single-product read support + mutation rejection
    const gqlChannels = await gateway.fetch(
      post("/graphql", { query: "{ channels { slug currencyCode } }" })
    );
    assert.equal(gqlChannels.status, 200);
    const gqlChannelsJson = (await gqlChannels.json()) as {
      data?: { channels?: Array<{ slug: string }> };
    };
    assert.ok(Array.isArray(gqlChannelsJson.data?.channels));

    const gqlMutation = await gateway.fetch(
      post("/graphql", { query: "mutation { createOrder { id } }" })
    );
    assert.equal(gqlMutation.status, 400);

    const gqlSingleProduct = await gateway.fetch(
      post("/graphql", {
        query: 'query($slug: String, $channel: String) { product(slug: $slug, channel: $channel) { slug name variants { sku } } }',
        variables: { slug: "nonexistent-slug", channel: "us-retail" },
      })
    );
    assert.equal(gqlSingleProduct.status, 200);
    const gqlSingleJson = (await gqlSingleProduct.json()) as { data?: { product: unknown } };
    assert.equal(gqlSingleJson.data?.product, null);
  } finally {
    await pg.close();
  }
});

it("handles password reset (anti-enumeration, single-use, outbox), self-service RMA requests, and SEO routes", async () => {
  const pg = new OfflinePgPool();
  try {
    await runMigrations(pg);
    const adminSecret = "isolated-admin-session-secret-for-tests-only";
    const customerSecret = "isolated-customer-session-secret-for-tests-only";
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: { adminSessionSecret: adminSecret, customerSessionSecret: customerSecret },
    });
    await gateway.ready();

    // 1. SEO endpoints
    const robotsRes = await gateway.fetch(new Request("http://shop.test/robots.txt"));
    assert.equal(robotsRes.status, 200);
    assert.match(await robotsRes.text(), /Sitemap: http:\/\/shop\.test\/sitemap\.xml/);

    const sitemapRes = await gateway.fetch(new Request("http://shop.test/sitemap.xml"));
    assert.equal(sitemapRes.status, 200);
    assert.match(await sitemapRes.text(), /<urlset/);

    const missingProductRes = await gateway.fetch(new Request("http://shop.test/products/no-such-item"));
    assert.equal(missingProductRes.status, 404);

    const malformedSlugRes = await gateway.fetch(new Request("http://shop.test/products/%E0%A4%A"));
    assert.equal(malformedSlugRes.status, 400);

    // 2. Register customer and test anti-enumeration password reset via Outbox
    const regRes = await gateway.fetch(post("/rpc/customers.register", {
      fullName: "Reset Test",
      email: "reset@example.test",
      password: "InitialPassword1!",
    }));
    assert.equal(regRes.status, 200);
    const regJson = (await regRes.json()) as { data: { customer: { customerId: string }; sessionToken: string } };
    const { customer, sessionToken } = regJson.data;

    // Unknown email still returns accepted: true
    const unknownResetRes = await gateway.fetch(post("/rpc/customers.requestPasswordReset", {
      email: "missing@example.test",
    }));
    assert.equal(unknownResetRes.status, 200);
    assert.deepEqual(((await unknownResetRes.json()) as { data: { accepted: boolean } }).data.accepted, true);

    const reqResetRes = await gateway.fetch(post("/rpc/customers.requestPasswordReset", {
      email: "reset@example.test",
    }));
    assert.equal(reqResetRes.status, 200);

    const outboxRes = await pg.query<{ event_type: string; payload: string | { resetToken?: string } }>(
      `SELECT event_type, payload FROM transactional_outbox_events WHERE event_type = 'customer.password_reset_requested'`,
    );
    assert.equal(outboxRes.rows.length, 1);
    const payloadObj =
      typeof outboxRes.rows[0]!.payload === "string"
        ? (JSON.parse(outboxRes.rows[0]!.payload) as { resetToken: string })
        : (outboxRes.rows[0]!.payload as { resetToken: string });
    assert.ok(payloadObj.resetToken && payloadObj.resetToken.length >= 24);

    // Token consumption updates password and rejects replay
    const confirmRes = await gateway.fetch(post("/rpc/customers.confirmPasswordReset", {
      token: payloadObj.resetToken,
      newPassword: "NewStrongPassword2!",
    }));
    assert.equal(confirmRes.status, 200);
    const replayRes = await gateway.fetch(post("/rpc/customers.confirmPasswordReset", {
      token: payloadObj.resetToken,
      newPassword: "AnotherPassword3!",
    }));
    assert.equal(replayRes.status, 400);

    const oldLogin = await gateway.fetch(post("/rpc/customers.login", {
      email: "reset@example.test",
      password: "InitialPassword1!",
    }));
    assert.equal(oldLogin.status, 401);

    // Pre-reset session token must be immediately revoked after password reset
    const revokedOldSession = await gateway.fetch(
      post("/rpc/customers.me", {}, { authorization: `Bearer ${sessionToken}` })
    );
    assert.equal(revokedOldSession.status, 401);

    const newLogin = await gateway.fetch(post("/rpc/customers.login", {
      email: "reset@example.test",
      password: "NewStrongPassword2!",
    }));
    assert.equal(newLogin.status, 200);
    const activeNewSessionToken = (
      (await newLogin.json()) as { data: { sessionToken: string } }
    ).data.sessionToken;
    const activeMe = await gateway.fetch(
      post("/rpc/customers.me", {}, { authorization: `Bearer ${activeNewSessionToken}` })
    );
    assert.equal(activeMe.status, 200);

    // 3. Self-service RMA request ownership & admin approval flow
    await pg.query(
      `INSERT INTO orders (id, checkout_id, customer_id, channel_slug, currency_code, total_gross_amount, payment_transaction_id, payment_status)
       VALUES ($1, $2, $3, 'us-retail', 'USD', 10000, 'pi_rma_test', 'CAPTURED')`,
      ["ord_rma_1", "chk_rma_1", customer.customerId]
    );
    const otherCustomerRes = await gateway.fetch(post("/rpc/customers.register", {
      fullName: "Other Buyer",
      email: "other@example.test",
      password: "OtherPassword1!",
    }));
    const otherToken = ((await otherCustomerRes.json()) as { data: { sessionToken: string } }).data.sessionToken;

    const stolenAttempt = await gateway.fetch(post("/rpc/customers.requestRma", {
      orderId: "ord_rma_1",
      requestType: "RETURN",
      reason: "Unauthorized attempt",
      lines: [{ lineId: "line_1", quantity: 1 }],
    }, { authorization: `Bearer ${otherToken}` }));
    assert.equal(stolenAttempt.status, 404);

    const createReqRes = await gateway.fetch(post("/rpc/customers.requestRma", {
      orderId: "ord_rma_1",
      requestType: "RETURN",
      reason: "Switch feel mismatch",
      lines: [{ lineId: "line_1", quantity: 1, condition: "RESELLABLE" }],
    }, { authorization: `Bearer ${activeNewSessionToken}` }));
    assert.equal(createReqRes.status, 200);
    const rmaReq = ((await createReqRes.json()) as { data: { requestId: string; status: string } }).data;
    assert.equal(rmaReq.status, "REQUESTED");

    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "OPS_REVIEWER",
      displayName: "Ops Reviewer",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    await adminAuth.createAdminUser({
      email: "ops@company.test",
      displayName: "Ops",
      passwordPlain: "StrongOpsPassword123!",
      roleSlug: "OPS_REVIEWER",
    });
    const adminLoginRes = await gateway.fetch(post("/api/admin/login", {
      email: "ops@company.test",
      password: "StrongOpsPassword123!",
    }));
    assert.equal(adminLoginRes.status, 200);
    const adminLoginData = ((await adminLoginRes.json()) as {
      data: { sessionToken: string; principal: { userId: string } };
    }).data;
    const adminToken = adminLoginData.sessionToken;

    const approveRes = await gateway.fetch(post("/rpc/rma.decideRequest", {
      requestId: rmaReq.requestId,
      decision: "APPROVED",
      resolutionNote: "Return label issued",
    }, { authorization: `Bearer ${adminToken}` }));
    assert.equal(approveRes.status, 200);
    const approved = ((await approveRes.json()) as { data: { status: string; resolvedBy: string } }).data;
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.resolvedBy, adminLoginData.principal.userId);

    const invalidTransition = await gateway.fetch(post("/rpc/rma.decideRequest", {
      requestId: rmaReq.requestId,
      decision: "REJECTED",
    }, { authorization: `Bearer ${adminToken}` }));
    assert.equal(invalidTransition.status, 409);

    // Direct status override to REFUNDED without executing saga must be blocked (409)
    const directRefundOverride = await gateway.fetch(post("/rpc/rma.decideRequest", {
      requestId: rmaReq.requestId,
      decision: "REFUNDED",
    }, { authorization: `Bearer ${adminToken}` }));
    assert.equal(directRefundOverride.status, 409);

    // Execute real Return Refund Saga via rma.executeRequest (hydrate ord_rma_1 with pricing/shipments + payment intent)
    await gateway.inventoryService.upsertExternalSlots([
      {
        warehouseId: "WH-1",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-1",
        quantityOnHand: 5,
        quantityReserved: 0,
        quantityAllocated: 1,
      },
    ]);
    await gateway.paymentIntentService.createPaymentIntent({
      idempotencyKey: "pi-self-service-1",
      checkoutId: "chk_rma_1",
      orderId: "ord_rma_1",
      customerId: customer.customerId,
      channelSlug: "us-retail",
      currencyCode: "USD",
      amount: 10_000n,
      captureMethod: "automatic",
      confirmImmediately: true,
      paymentMethodToken: "pm_card_visa",
    });
    const piSelf = await gateway.paymentIntentService.getByIdempotencyKey("pi-self-service-1");
    await gateway.ordersRepo.upsertOrder({
      orderId: "ord_rma_1",
      checkoutId: "chk_rma_1",
      customerId: customer.customerId,
      channelSlug: "us-retail",
      currencyCode: "USD",
      pricing: {
        currencyCode: "USD",
        taxMode: "TAX_EXCLUSIVE",
        subtotalNetAmount: 10_000n,
        subtotalGrossAmount: 10_000n,
        shippingNetAmount: 0n,
        shippingGrossAmount: 0n,
        totalTaxAmount: 0n,
        totalDiscountAmount: 0n,
        totalNetAmount: 10_000n,
        totalGrossAmount: 10_000n,
        winningOrderDiscount: null,
        lines: [{
          lineId: "line_1",
          variantId: "SKU-1",
          quantity: 1,
          isGift: false,
          effectiveBaseUnitPrice: 10_000n,
          undiscountedLineSubtotal: 10_000n,
          lineLevelDiscountAmount: 0n,
          subtotalAfterLineDiscount: 10_000n,
          allocatedOrderDiscountAmount: 0n,
          marginGuardClampedAmount: 0n,
          discountAttributions: [],
          totalNetAmount: 10_000n,
          totalTaxAmount: 0n,
          totalGrossAmount: 10_000n,
        }],
      },
      shipments: [{ warehouseId: "WH-1", lineId: "line_1", variantId: "SKU-1", quantityAllocated: 1 }],
      paymentStatus: "CAPTURED",
      fulfillmentStatus: "UNFULFILLED",
      paymentTransactionId: piSelf!.paymentIntentId,
      paymentCapturedAmount: 10_000n,
      createdAt: new Date().toISOString(),
    });
    const execReturnRes = await gateway.fetch(post("/rpc/rma.executeRequest", {
      requestId: rmaReq.requestId,
      conditionOverride: "RESELLABLE",
      resolutionNote: "Warehouse inspected and refunded",
    }, { authorization: `Bearer ${adminToken}` }));
    assert.equal(execReturnRes.status, 200);
    const execReturnData = ((await execReturnRes.json()) as {
      data: {
        request: { status: string; resolvedBy: string };
        workflowStatus: string;
        returnRecord: { rmaId: string; orderPaymentStatusAfter: string };
      };
    }).data;
    assert.equal(execReturnData.workflowStatus, "COMPLETED");
    assert.equal(execReturnData.request.status, "REFUNDED");
    assert.equal(execReturnData.request.resolvedBy, adminLoginData.principal.userId);
    assert.equal(execReturnData.returnRecord.orderPaymentStatusAfter, "REFUNDED");
    assert.equal((await gateway.ordersRepo.getOrder("ord_rma_1"))?.order.paymentStatus, "REFUNDED");
    assert.equal((await gateway.inventoryService.getSlot("WH-1", "SKU-1"))?.quantityAllocated, 0);
    assert.equal((await gateway.paymentIntentService.getPaymentIntent(piSelf!.paymentIntentId))?.amountRefunded, 10_000n);
    assert.equal((await gateway.subledger.getTrialBalance("USD")).isBalanced, true);

    // Verify CANCEL self-service request executes real orders.cancel Saga + releases stock
    await gateway.inventoryService.upsertExternalSlots([
      {
        warehouseId: "WH-1",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-CANCEL",
        quantityOnHand: 4,
        quantityReserved: 0,
        quantityAllocated: 2,
      },
    ]);
    await gateway.ordersRepo.upsertOrder({
      orderId: "ord_self_cancel_1",
      checkoutId: "chk_self_cancel_1",
      customerId: customer.customerId,
      channelSlug: "us-retail",
      currencyCode: "USD",
      pricing: {
        currencyCode: "USD",
        taxMode: "TAX_EXCLUSIVE",
        subtotalNetAmount: 2000n,
        subtotalGrossAmount: 2000n,
        shippingNetAmount: 0n,
        shippingGrossAmount: 0n,
        totalTaxAmount: 0n,
        totalDiscountAmount: 0n,
        totalNetAmount: 2000n,
        totalGrossAmount: 2000n,
        winningOrderDiscount: null,
        lines: [{
          lineId: "line_c1",
          variantId: "SKU-CANCEL",
          quantity: 2,
          isGift: false,
          effectiveBaseUnitPrice: 1000n,
          undiscountedLineSubtotal: 2000n,
          lineLevelDiscountAmount: 0n,
          subtotalAfterLineDiscount: 2000n,
          allocatedOrderDiscountAmount: 0n,
          marginGuardClampedAmount: 0n,
          discountAttributions: [],
          totalNetAmount: 2000n,
          totalTaxAmount: 0n,
          totalGrossAmount: 2000n,
        }],
      },
      shipments: [{ warehouseId: "WH-1", lineId: "line_c1", variantId: "SKU-CANCEL", quantityAllocated: 2 }],
      paymentStatus: "CAPTURED",
      fulfillmentStatus: "UNFULFILLED",
      paymentTransactionId: piSelf!.paymentIntentId,
      paymentCapturedAmount: 0n,
      createdAt: new Date().toISOString(),
    });
    const cancelReqRes = await gateway.fetch(post("/rpc/customers.requestRma", {
      orderId: "ord_self_cancel_1",
      requestType: "CANCEL",
      reason: "Ordered wrong color",
    }, { authorization: `Bearer ${activeNewSessionToken}` }));
    assert.equal(cancelReqRes.status, 200);
    const cancelReq = ((await cancelReqRes.json()) as { data: { requestId: string } }).data;

    const execCancelRes = await gateway.fetch(post("/rpc/rma.executeRequest", {
      requestId: cancelReq.requestId,
    }, { authorization: `Bearer ${adminToken}` }));
    assert.equal(execCancelRes.status, 200);
    const execCancelData = ((await execCancelRes.json()) as {
      data: {
        request: { status: string };
        workflowStatus: string;
        cancelResult: { status: string; releasedStockUnits: number };
      };
    }).data;
    assert.equal(execCancelData.workflowStatus, "COMPLETED");
    assert.equal(execCancelData.request.status, "REFUNDED");
    assert.equal(execCancelData.cancelResult.status, "CANCELLED");
    assert.equal(execCancelData.cancelResult.releasedStockUnits, 2);
    assert.equal((await gateway.ordersRepo.getOrder("ord_self_cancel_1"))?.fulfillmentStatus, "CANCELLED");
    assert.equal((await gateway.inventoryService.getSlot("WH-1", "SKU-CANCEL"))?.quantityAllocated, 0);

    // Verify CANCEL request on already CANCELLED order is blocked (409)
    const cancelAgainRes = await gateway.fetch(post("/rpc/customers.requestRma", {
      orderId: "ord_self_cancel_1",
      requestType: "CANCEL",
      reason: "Duplicate cancel",
    }, { authorization: `Bearer ${activeNewSessionToken}` }));
    assert.equal(cancelAgainRes.status, 409);

    // 4. Concurrent PgAuthRateLimiter atomic UPSERT check (no reset-to-1 race)
    const burstLimiter = new PgAuthRateLimiter(pg, { maxAttempts: 2, windowMs: 60_000 });
    const burstNow = Date.now();
    const burstResults = await Promise.all([
      burstLimiter.check("admin.login:burst-ip", burstNow),
      burstLimiter.check("admin.login:burst-ip", burstNow),
      burstLimiter.check("admin.login:burst-ip", burstNow),
      burstLimiter.check("admin.login:burst-ip", burstNow),
    ]);
    assert.equal(burstResults.filter((r) => r.allowed).length, 2);
    assert.equal(burstResults.filter((r) => !r.allowed).length, 2);

    // 5. Media asset metadata registration in Core
    const asset = await gateway.customerSelfService.registerMediaAsset({
      storageKey: "products/kronos-field-75/hero.webp",
      publicUrl: "https://cdn.example.test/products/kronos-field-75/hero.webp",
      mimeType: "image/webp",
      byteSize: 42_180n,
      productId: "prod-1",
    });
    assert.equal(asset.byteSize, 42_180n);
  } finally {
    await pg.close();
  }
});

it("wires multi-channel checkout, shipping address, readable orderNumber, active promotions, margin floor guard, ports, and store credit split", async () => {
  const pg = new OfflinePgPool();
  try {
    const channelId = "20000000-0000-4000-8000-000000000001";
    const typeId = "20000000-0000-4000-8000-000000000002";
    const productId = "20000000-0000-4000-8000-000000000003";
    const variantId = "20000000-0000-4000-8000-000000000004";
    const sku = "SKU-EU-MARGIN";

    let capturedStripeAmount = 0;
    let capturedStripeCurrency = "";
    const piId = "pi_sprint1_full_checkout";
    let piCaptured = false;

    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      stripe: {
        stripeSecretKey: "sk_test_sprint1_checkout",
        fetchImpl: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/v1/payment_intents" && init?.method === "POST") {
            const form = new URLSearchParams(String(init.body));
            capturedStripeAmount = Number(form.get("amount"));
            capturedStripeCurrency = String(form.get("currency"));
            return Response.json({
              id: piId,
              amount: capturedStripeAmount,
              currency: capturedStripeCurrency,
              capture_method: "manual",
              status: "requires_payment_method",
              amount_received: 0,
              amount_capturable: 0,
              client_secret: `${piId}_secret_s1`,
            });
          }
          if (path === `/v1/payment_intents/${piId}` && init?.method === "GET") {
            return Response.json({
              id: piId,
              amount: capturedStripeAmount,
              currency: capturedStripeCurrency,
              capture_method: "manual",
              status: piCaptured ? "succeeded" : "requires_capture",
              amount_received: piCaptured ? capturedStripeAmount : 0,
              amount_capturable: piCaptured ? 0 : capturedStripeAmount,
              latest_charge: piCaptured
                ? {
                    payment_intent: piId,
                    captured: true,
                    paid: true,
                    disputed: false,
                    currency: capturedStripeCurrency,
                    amount_captured: capturedStripeAmount,
                    amount_refunded: 0,
                  }
                : null,
            });
          }
          if (path === `/v1/payment_intents/${piId}/capture` && init?.method === "POST") {
            piCaptured = true;
            return Response.json({
              id: piId,
              amount: capturedStripeAmount,
              currency: capturedStripeCurrency,
              capture_method: "manual",
              status: "succeeded",
              amount_received: capturedStripeAmount,
              amount_capturable: 0,
            });
          }
          throw new Error(`Unexpected Stripe path: ${path}`);
        },
      },
      access: {
        customerSessionSecret: "isolated-customer-session-secret-for-tests-only",
        checkoutPolicy: {
          channelSlug: "*",
          allowAllActiveChannels: true,
          taxRateBps: 0,
          shippingMinor: 0n,
          minMarginBps: 2000, // 20% minimum gross margin floor
        },
        shippingRatePort: {
          providerId: "test-eu-carrier",
          async quoteRates() {
            return [
              { code: "eu-express", carrier: "DHL", serviceName: "EU Express", amountMinor: 1000n },
            ];
          },
        },
        taxCalculator: {
          providerId: "test-eu-vat",
          async quoteTax(req) {
            return {
              taxRateBps: 0,
              totalTaxAmount: 0n,
              providerId: `vat-${req.destinationCountry}`,
            };
          },
        },
      },
    });
    await gateway.ready();

    // Seed EU multi-channel catalog: retail 15,000 EUR cents, cost 8,000 EUR cents (min 20% margin => floor 10,000!)
    await pg.query(
      `INSERT INTO channels (id, slug, name, currency_code, default_country, tax_inclusion_mode, checkout_enabled, default_tax_rate_bps, default_shipping_minor, min_margin_bps)
       VALUES ($1, 'eu-flagship', 'EU Flagship', 'EUR', 'DE', 'TAX_EXCLUSIVE', true, 0, 500, 2000)`,
      [channelId]
    );
    await pg.query(`INSERT INTO product_types (id, slug, name) VALUES ($1, 'audio', 'Audio')`, [typeId]);
    await pg.query(
      `INSERT INTO products (id, product_type_id, slug, name) VALUES ($1, $2, 'kronos-dac', 'Kronos DAC')`,
      [productId, typeId]
    );
    await pg.query(
      `INSERT INTO product_variants (id, product_id, sku, name, weight_grams) VALUES ($1, $2, $3, 'Silver', 500)`,
      [variantId, productId, sku]
    );
    await pg.query(
      `INSERT INTO variant_channel_listings (id, variant_id, channel_id, is_published, price_amount, cost_amount, tier_prices)
       VALUES ('20000000-0000-4000-8000-000000000005', $1, $2, true, 15000, 8000, '[]'::jsonb)`,
      [variantId, channelId]
    );
    await gateway.inventoryService.upsertExternalSlots([
      {
        warehouseId: "WH-EU-BERLIN",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: sku,
        quantityOnHand: 4,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    // Active 50% ORDER promotion -> raw discount 7,500 MUST be clamped to 5,000 by 20% margin floor (net = 10,000)!
    await gateway.discountsService.upsertPromotion({
      id: "promo-eu-50",
      name: "EU 50% Flash Sale",
      type: "ORDER",
      discountType: "PERCENTAGE",
      discountValue: 5000n,
      channelSlugs: ["eu-flagship"],
      minSubtotalAmount: 5000n,
      isActive: true,
    });

    // High-threshold voucher must be rejected by fixed minOrderAmount check!
    await gateway.discountsService.upsertVoucher({
      code: "VIP500",
      discountType: "FIXED",
      discountValue: 1000n,
      channelSlug: "eu-flagship",
      minOrderAmount: 50_000n,
      isActive: true,
    });

    const regRes = await gateway.fetch(
      post("/rpc/customers.register", {
        email: "eu-buyer@example.test",
        password: "StrongEuPassword1!",
        fullName: "Hannah Weber",
        defaultChannelSlug: "eu-flagship",
        currencyCode: "EUR",
      })
    );
    assert.equal(regRes.status, 200);
    const { customer, sessionToken } = (
      (await regRes.json()) as { data: { customer: { customerId: string }; sessionToken: string } }
    ).data;
    const auth = { authorization: `Bearer ${sessionToken}` };

    // Top up 2,000 EUR cents of store credit
    await gateway.customersService.addStoreCredit({
      customerId: customer.customerId,
      amount: 2000n,
      currencyCode: "EUR",
      reason: "Welcome gift credit",
    });

    // Create cart with untrusted client price/currency -> server forces EUR + 15,000!
    const cartRes = await gateway.fetch(
      post("/rpc/carts.createOrGet", { channelSlug: "eu-flagship", currencyCode: "USD", shippingBaseAmount: "1" }, auth)
    );
    assert.equal(cartRes.status, 200);
    const cartData = ((await cartRes.json()) as { data: { cartId: string; currencyCode: string } }).data;
    assert.equal(cartData.currencyCode, "EUR");

    const upsertRes = await gateway.fetch(
      post(
        "/rpc/carts.upsertLine",
        { cartId: cartData.cartId, variantId, quantity: 1, baseUnitPrice: "1", sku: "spoofed" },
        auth
      )
    );
    assert.equal(upsertRes.status, 200);
    const hydratedCart = (
      (await upsertRes.json()) as {
        data: { lines: { baseUnitPrice: string; sku: string }[]; pricing: { totalNetAmount: string } };
      }
    ).data;
    assert.equal(hydratedCart.lines[0]?.baseUnitPrice, "15000");
    assert.equal(hydratedCart.lines[0]?.sku, sku);

    // Voucher minOrderAmount (50,000) MUST reject cart with 10,000/15,000 net subtotal (no undefined < minOrder bypass!)
    const badVoucherRes = await gateway.fetch(
      post("/rpc/carts.applyVoucher", { cartId: cartData.cartId, voucherCode: "VIP500" }, auth)
    );
    assert.equal(badVoucherRes.status, 422);

    // Attach shipping address to cart via carts.setShipping
    const shipRes = await gateway.fetch(
      post(
        "/rpc/carts.setShipping",
        {
          cartId: cartData.cartId,
          shippingAddress: {
            recipientName: "Hannah Weber",
            line1: "Torstrasse 101",
            city: "Berlin",
            postalCode: "10119",
            countryCode: "DE",
          },
        },
        auth
      )
    );
    assert.equal(shipRes.status, 200);

    // Create PaymentIntent with applyStoreCredit + custom ShippingRatePort ("eu-express" = 1,000)
    // Merchandise 15,000 - clamped 5,000 promo = 10,000 + 1,000 shipping = 11,000 total gross
    // Store credit applied = 2,000 -> Net Stripe cash = 9,000 EUR cents!
    const intentRes = await gateway.fetch(
      post(
        "/rpc/payments.createIntent",
        {
          cartId: cartData.cartId,
          idempotencyKey: "eu-checkout-1",
          shippingMethodCode: "eu-express",
          applyStoreCredit: true,
        },
        auth
      )
    );
    assert.equal(intentRes.status, 200);
    const quote = (
      (await intentRes.json()) as {
        data: {
          checkoutId: string;
          paymentIntentId: string;
          amount: string;
          storeCreditApplied: string;
          totalGrossAmount: string;
          currencyCode: string;
          appliedPromotionIds: string[];
          shippingAddress?: { city: string; countryCode: string };
        };
      }
    ).data;
    assert.equal(quote.currencyCode, "EUR");
    assert.equal(quote.totalGrossAmount, "11000");
    assert.equal(quote.storeCreditApplied, "2000");
    assert.equal(quote.amount, "9000");
    assert.equal(capturedStripeAmount, 9000);
    assert.equal(capturedStripeCurrency, "eur");
    assert.deepEqual(quote.appliedPromotionIds, ["promo-eu-50"]);
    assert.equal(quote.shippingAddress?.city, "Berlin");

    // Complete checkout -> verify orderNumber, shippingAddress, storeCredit balance, and double-entry ledger balance!
    const completeRes = await gateway.fetch(
      post(
        "/rpc/checkout.complete",
        { checkoutId: quote.checkoutId, paymentIntentId: quote.paymentIntentId },
        auth
      )
    );
    assert.equal(completeRes.status, 200);
    const completedOrder = (
      (await completeRes.json()) as {
        data: {
          orderId: string;
          orderNumber: string;
          shippingAddress?: { line1: string; countryCode: string };
          paymentCapturedAmount: string;
          storeCreditRedeemedAmount: string;
        };
      }
    ).data;
    assert.match(completedOrder.orderNumber, /^SE-EU-\d{8}-[A-F0-9]{6}$/);
    assert.equal(completedOrder.shippingAddress?.line1, "Torstrasse 101");
    assert.equal(completedOrder.shippingAddress?.countryCode, "DE");
    assert.equal(completedOrder.paymentCapturedAmount, "9000");
    assert.equal(completedOrder.storeCreditRedeemedAmount, "2000");

    // Store credit deducted cleanly (2000 -> 0) and EUR double-entry ledger balances!
    assert.equal(await gateway.customersService.getBalance(customer.customerId), 0n);
    const tb = await gateway.subledger.getTrialBalance("EUR");
    assert.equal(tb.isBalanced, true);
    assert.equal(tb.grandTotalDebits, 11_000n);
    assert.equal(tb.grandTotalCredits, 11_000n);
    assert.equal(tb.accounts.find((a) => a.accountCode === "CASH_GATEWAY_CLEARING")?.debitTotal, 9000n);
    assert.equal(tb.accounts.find((a) => a.accountCode === "STORE_CREDIT_LIABILITY")?.debitTotal, 2000n);
  } finally {
    await pg.close();
  }
});

it("supports global multi-site i18n, taxonomy/collections, CJK PostgreSQL search, locale-prefixed storefront routes, and hreflang sitemap", async () => {
  const pg = new OfflinePgPool();
  try {
    const adminSecret = "isolated-admin-session-secret-for-tests-only";
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: { adminSessionSecret: adminSecret },
    });
    await gateway.ready();

    // Provision super admin for taxonomy & i18n writes
    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "CATALOG_ADMIN",
      displayName: "Catalog Admin",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    await adminAuth.createAdminUser({
      email: "catalog-admin@example.test",
      displayName: "Catalog Admin",
      passwordPlain: "StrongCatalogPass1!",
      roleSlug: "CATALOG_ADMIN",
    });
    const loginRes = await gateway.fetch(
      post("/api/admin/login", { email: "catalog-admin@example.test", password: "StrongCatalogPass1!" })
    );
    assert.equal(loginRes.status, 200);
    const adminToken = ((await loginRes.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const adminHeaders = { authorization: `Bearer ${adminToken}` };

    // Seed US & EU channels + product + projection
    const usId = "40000000-0000-4000-8000-000000000001";
    const euId = "40000000-0000-4000-8000-000000000002";
    const typeId = "40000000-0000-4000-8000-000000000003";
    const prodId = "40000000-0000-4000-8000-000000000004";
    const varId = "40000000-0000-4000-8000-000000000005";

    await pg.query(
      `INSERT INTO channels (id, slug, name, currency_code, default_country, tax_inclusion_mode)
       VALUES ($1, 'us-retail', 'US Retail', 'USD', 'US', 'TAX_EXCLUSIVE')`,
      [usId]
    );
    await pg.query(
      `INSERT INTO channels (id, slug, name, currency_code, default_country, tax_inclusion_mode)
       VALUES ($1, 'eu-flagship', 'EU Flagship', 'EUR', 'DE', 'TAX_INCLUSIVE')`,
      [euId]
    );
    await pg.query(`INSERT INTO product_types (id, slug, name) VALUES ($1, 'peripherals', 'Peripherals')`, [typeId]);
    await pg.query(
      `INSERT INTO products (id, product_type_id, slug, name) VALUES ($1, $2, 'kronos-pro-75', 'Kronos Pro 75')`,
      [prodId, typeId]
    );
    await pg.query(
      `INSERT INTO product_variants (id, product_id, sku, name) VALUES ($1, $2, 'KR-PRO75-BLK', 'Matte Black')`,
      [varId, prodId]
    );
    await pg.query(
      `INSERT INTO catalog_channel_projections (
         channel_slug, product_id, product_slug, product_name, currency_code,
         min_effective_price, max_effective_price, is_in_stock, total_available_qty,
         merged_attributes, variants_snapshot
       ) VALUES (
         'us-retail', $1::uuid, 'kronos-pro-75', 'Kronos Pro 75', 'USD',
         19900, 19900, true, 15, '{}'::jsonb, $2::jsonb
       )`,
      [
        prodId,
        JSON.stringify([
          {
            variantId: varId,
            sku: "KR-PRO75-BLK",
            name: "Matte Black",
            effectivePrice: "19900",
            availableQuantity: 15,
            isInStock: true,
            attributes: {},
          },
        ]),
      ]
    );

    // 1. Configure multi-site locales & primary host via Admin RPC
    const usCfgRes = await gateway.fetch(
      post(
        "/rpc/sites.updateChannelConfig",
        {
          slug: "us-retail",
          defaultLocale: "en-US",
          supportedLocales: ["en-US", "zh-CN", "ja-JP"],
          primaryHost: "us.brand.test",
          freeShippingThresholdMinor: "10000",
        },
        adminHeaders
      )
    );
    assert.equal(usCfgRes.status, 200);

    const euCfgRes = await gateway.fetch(
      post(
        "/rpc/sites.updateChannelConfig",
        {
          slug: "eu-flagship",
          defaultLocale: "de-DE",
          supportedLocales: ["de-DE", "en-GB"],
          primaryHost: "eu.brand.test",
        },
        adminHeaders
      )
    );
    assert.equal(euCfgRes.status, 200);

    // 2. Create hierarchical categories + merchandising collection + assign to product
    const rootCatRes = await gateway.fetch(
      post("/rpc/taxonomy.upsertCategory", { slug: "hardware", name: "Hardware", sortOrder: 1 }, adminHeaders)
    );
    assert.equal(rootCatRes.status, 200);
    const rootCat = ((await rootCatRes.json()) as { data: { id: string } }).data;

    const childCatRes = await gateway.fetch(
      post(
        "/rpc/taxonomy.upsertCategory",
        { parentId: rootCat.id, slug: "mechanical-keyboards", name: "Mechanical Keyboards", sortOrder: 1 },
        adminHeaders
      )
    );
    assert.equal(childCatRes.status, 200);
    const childCat = ((await childCatRes.json()) as { data: { id: string } }).data;

    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/taxonomy.assignProductCategories",
            { productId: prodId, categoryIds: [childCat.id] },
            adminHeaders
          )
        )
      ).status,
      200
    );

    const colRes = await gateway.fetch(
      post(
        "/rpc/taxonomy.upsertCollection",
        { slug: "bestsellers", name: "Bestsellers", channelSlugs: ["us-retail"] },
        adminHeaders
      )
    );
    assert.equal(colRes.status, 200);
    const col = ((await colRes.json()) as { data: { id: string } }).data;

    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/taxonomy.assignCollectionProducts",
            { collectionId: col.id, items: [{ productId: prodId, pinnedRank: 1 }] },
            adminHeaders
          )
        )
      ).status,
      200
    );

    // 3. Upsert Chinese (zh-CN) & Japanese (ja-JP) translations -> immediately updates search projections!
    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/i18n.upsertTranslation",
            {
              entityType: "CATEGORY",
              entityId: childCat.id,
              locale: "zh-CN",
              fields: { name: "机械键盘专区" },
            },
            adminHeaders
          )
        )
      ).status,
      200
    );
    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/i18n.upsertTranslation",
            {
              entityType: "PRODUCT",
              entityId: prodId,
              locale: "zh-CN",
              fields: { name: "克罗诺斯 Pro 75 客制化机械键盘" },
            },
            adminHeaders
          )
        )
      ).status,
      200
    );
    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/i18n.upsertTranslation",
            {
              entityType: "VARIANT",
              entityId: "KR-PRO75-BLK",
              locale: "zh-CN",
              fields: { name: "哑光曜石黑" },
            },
            adminHeaders
          )
        )
      ).status,
      200
    );

    // 4. Public category tree returns localized Chinese category name
    const treeRes = await gateway.fetch(
      post("/rpc/taxonomy.getCategoryTree", { locale: "zh-CN" })
    );
    assert.equal(treeRes.status, 200);
    const tree = ((await treeRes.json()) as {
      data: { slug: string; children: { slug: string; name: string }[] }[];
    }).data;
    assert.equal(tree[0]?.slug, "hardware");
    assert.equal(tree[0]?.children[0]?.name, "机械键盘专区");

    // 5. Public multilingual PG search recalls Chinese query + filters by category & collection
    const zhSearchRes = await gateway.fetch(
      post("/rpc/catalog.multilingualSearch", {
        channelSlug: "us-retail",
        locale: "zh-CN",
        queryText: "客制化机械键盘",
        categorySlug: "mechanical-keyboards",
        collectionSlug: "bestsellers",
      })
    );
    assert.equal(zhSearchRes.status, 200);
    const zhSearchData = ((await zhSearchRes.json()) as {
      data: {
        engine: string;
        totalCount: number;
        hits: { projection: { productName: string; variantsSnapshot: { name: string }[] } }[];
      };
    }).data;
    assert.equal(zhSearchData.engine, "POSTGRESQL_MULTILINGUAL");
    assert.equal(zhSearchData.totalCount, 1);
    assert.equal(zhSearchData.hits[0]?.projection.productName, "克罗诺斯 Pro 75 客制化机械键盘");
    assert.equal(zhSearchData.hits[0]?.projection.variantsSnapshot[0]?.name, "哑光曜石黑");

    // 6. Multi-site host + locale resolution via public sites.resolve
    const siteRes = await gateway.fetch(
      post("/rpc/sites.resolve", {
        host: "eu.brand.test:443",
        pathname: "/en-GB/products/kronos-pro-75",
      })
    );
    assert.equal(siteRes.status, 200);
    const siteData = ((await siteRes.json()) as {
      data: { channel: { slug: string }; resolvedLocale: string; strippedPath: string };
    }).data;
    assert.equal(siteData.channel.slug, "eu-flagship");
    assert.equal(siteData.resolvedLocale, "en-GB");
    assert.equal(siteData.strippedPath, "/products/kronos-pro-75");

    // 7. Localized storefront route GET /zh-CN/products/kronos-pro-75 & multi-locale sitemap.xml
    const localizedPdp = await gateway.fetch(
      new Request("http://us.brand.test/zh-CN/products/kronos-pro-75")
    );
    assert.equal(localizedPdp.status, 200);
    assert.equal(localizedPdp.headers.get("content-language"), "zh-CN");
    const pdpHtml = await localizedPdp.text();
    assert.match(pdpHtml, /<html lang="zh-CN">/);
    assert.match(pdpHtml, /克罗诺斯 Pro 75 客制化机械键盘/);
    assert.match(pdpHtml, /hreflang="zh-CN"/);
    assert.match(pdpHtml, /hreflang="ja-JP"/);

    const sitemapRes = await gateway.fetch(new Request("http://us.brand.test/sitemap.xml"));
    assert.equal(sitemapRes.status, 200);
    const sitemapXml = await sitemapRes.text();
    assert.match(sitemapXml, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
    assert.match(sitemapXml, /hreflang="zh-CN"/);
    assert.match(sitemapXml, /\/zh-CN\/products\/kronos-pro-75/);
  } finally {
    await pg.close();
  }
});

it("executes end-to-end Guest Checkout with DB shipping/tax rules, partial fulfillment tracking, signed guest lookup, and claim-to-member", async () => {
  const pg = new OfflinePgPool();
  try {
    const adminSecret = "isolated-admin-session-secret-for-tests-only";
    const customerSecret = "isolated-customer-session-secret-for-tests-only";
    // Dynamic expected capture amount:
    // 2 * 1250 = 2500 subtotal (meets free shipping threshold 2000 -> shipping = 0)
    // US/CA/941 tax rate = 800 bps (8.00%) -> tax = 200 -> totalGross = 2700!
    let captured = false;
    const guestPiId = "pi_guest_checkout_sprint3";
    const guestStripeFetch: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const bodyObj = () => ({
        id: guestPiId,
        amount: 2700,
        currency: "usd",
        capture_method: "manual",
        status: captured ? "succeeded" : "requires_capture",
        amount_received: captured ? 2700 : 0,
        amount_capturable: captured ? 0 : 2700,
        latest_charge: captured
          ? {
              payment_intent: guestPiId,
              captured: true,
              paid: true,
              disputed: false,
              currency: "usd",
              amount_captured: 2700,
              amount_refunded: 0,
            }
          : null,
      });
      if (path === "/v1/payment_intents" && init?.method === "POST") {
        assert.equal(new URLSearchParams(String(init.body)).get("amount"), "2700");
        return Response.json({
          ...bodyObj(),
          status: "requires_payment_method",
          amount_capturable: 0,
          client_secret: `${guestPiId}_secret_guest`,
        });
      }
      if (path === `/v1/payment_intents/${guestPiId}` && init?.method === "GET") {
        return Response.json(bodyObj());
      }
      if (path === `/v1/payment_intents/${guestPiId}/capture` && init?.method === "POST") {
        assert.equal(new URLSearchParams(String(init.body)).get("amount_to_capture"), "2700");
        captured = true;
        return Response.json(bodyObj());
      }
      throw new Error(`Unexpected Stripe call: ${init?.method} ${path}`);
    };

    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      stripe: { stripeSecretKey: "sk_test_guest_sprint3", fetchImpl: guestStripeFetch },
      access: {
        adminSessionSecret: adminSecret,
        customerSessionSecret: customerSecret,
        checkoutPolicy: fixtureCheckoutPolicy,
        stripeWebhookSecrets: [fixtureWebhookSecret],
      },
    });
    await gateway.ready();
    await seedCheckoutCatalog(pg);
    await gateway.inventoryService.upsertExternalSlots([
      {
        warehouseId: "WH-GUEST-A",
        variantId: fixtureSku,
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        quantityOnHand: 1,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
      {
        warehouseId: "WH-GUEST-B",
        variantId: fixtureSku,
        priorityRank: 2,
        linkedToChannel: true,
        supportsShippingZone: true,
        quantityOnHand: 5,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    // 1. Admin configures table-driven shipping method & California postal tax rate
    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "OPS_SPRINT3",
      displayName: "Sprint 3 Ops",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    await adminAuth.createAdminUser({
      email: "ops-sprint3@example.test",
      displayName: "Sprint 3 Ops",
      passwordPlain: "StrongOpsPass3!",
      roleSlug: "OPS_SPRINT3",
    });
    const adminLogin = await gateway.fetch(
      post("/api/admin/login", { email: "ops-sprint3@example.test", password: "StrongOpsPass3!" })
    );
    const adminToken = ((await adminLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const adminHeaders = { authorization: `Bearer ${adminToken}` };

    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/shipping.upsertMethod",
            {
              channelSlug: "us-retail",
              code: "standard-us",
              carrier: "UPS",
              serviceName: "UPS Ground",
              countries: ["US"],
              pricingType: "FLAT",
              baseAmountMinor: "900",
              freeShippingMinOrderMinor: "2000",
              estimatedDaysMin: 3,
              estimatedDaysMax: 5,
            },
            adminHeaders
          )
        )
      ).status,
      200
    );
    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/tax.upsertRate",
            {
              id: "tax_us_ca_941",
              channelSlug: "us-retail",
              countryCode: "US",
              regionCode: "CA",
              postalPrefix: "941",
              taxClassSlug: "STANDARD",
              rateBps: 800,
              taxShipping: false,
            },
            adminHeaders
          )
        )
      ).status,
      200
    );

    // Public quote RPCs work without auth
    const pubShipRes = await gateway.fetch(
      post("/rpc/shipping.quoteRates", {
        channelSlug: "us-retail",
        currencyCode: "USD",
        destinationCountry: "US",
        totalWeightGrams: 500,
        subtotalNetAmount: "2500",
      })
    );
    assert.equal(pubShipRes.status, 200);
    const pubRates = ((await pubShipRes.json()) as { data: { code: string; amountMinor: string; freeShippingApplied: boolean }[] }).data;
    assert.equal(pubRates[0]?.code, "standard-us");
    assert.equal(pubRates[0]?.amountMinor, "0");
    assert.equal(pubRates[0]?.freeShippingApplied, true);

    const pubTaxRes = await gateway.fetch(
      post("/rpc/tax.quote", {
        channelSlug: "us-retail",
        currencyCode: "USD",
        destinationCountry: "US",
        destinationRegionCode: "CA",
        destinationPostalCode: "94107",
        subtotalNetAmount: "2500",
        shippingNetAmount: "0",
      })
    );
    assert.equal(pubTaxRes.status, 200);
    const pubTax = ((await pubTaxRes.json()) as { data: { taxRateBps: number; totalTaxAmount: string } }).data;
    assert.equal(pubTax.taxRateBps, 800);
    assert.equal(pubTax.totalTaxAmount, "200");

    // 2. Guest creates anonymous cart & adds 2 units (subtotal 2500 -> free shipping + 8% SF tax = 2700!)
    const cartRes = await gateway.fetch(post("/rpc/carts.createOrGet", { channelSlug: "us-retail" }));
    assert.equal(cartRes.status, 200);
    const guestCart = ((await cartRes.json()) as { data: { cartId: string; guestToken: string } }).data;
    const guestHeaders = { "x-super-guest-token": guestCart.guestToken };

    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/carts.upsertLine",
            {
              cartId: guestCart.cartId,
              variantId: fixtureVariantId,
              sku: fixtureSku,
              title: "Fixture Item",
              quantity: 2,
              baseUnitPrice: "1250",
            },
            guestHeaders
          )
        )
      ).status,
      200
    );

    const sfAddress = {
      recipientName: "Guest Buyer",
      line1: "548 Market St",
      city: "San Francisco",
      regionCode: "CA",
      postalCode: "94107",
      countryCode: "US",
    };

    // Missing guestEmail must be rejected with 422
    const missingEmailRes = await gateway.fetch(
      post(
        "/rpc/payments.createIntent",
        {
          cartId: guestCart.cartId,
          idempotencyKey: "guest-checkout-1",
          shippingAddress: sfAddress,
        },
        guestHeaders
      )
    );
    assert.equal(missingEmailRes.status, 422);

    // Another guest token cannot steal the cart (404)
    const otherCartRes = await gateway.fetch(post("/rpc/carts.createOrGet", { channelSlug: "us-retail" }));
    const otherGuestToken = ((await otherCartRes.json()) as { data: { guestToken: string } }).data.guestToken;
    const stolenIntent = await gateway.fetch(
      post(
        "/rpc/payments.createIntent",
        {
          cartId: guestCart.cartId,
          idempotencyKey: "guest-checkout-1",
          guestEmail: "thief@example.test",
          shippingAddress: sfAddress,
        },
        { "x-super-guest-token": otherGuestToken }
      )
    );
    assert.equal(stolenIntent.status, 404);

    // 3. Valid guest payment intent uses DB shipping (0 via free threshold) & DB SF tax (800 bps -> 2700 total)
    const intentRes = await gateway.fetch(
      post(
        "/rpc/payments.createIntent",
        {
          cartId: guestCart.cartId,
          idempotencyKey: "guest-checkout-1",
          guestEmail: "guest.shopper@example.test",
          shippingAddress: sfAddress,
          shippingMethodCode: "standard-us",
        },
        guestHeaders
      )
    );
    assert.equal(intentRes.status, 200);
    const quote = ((await intentRes.json()) as {
      data: {
        checkoutId: string;
        paymentIntentId: string;
        amount: string;
        guestEmail: string;
        shippingMethodCode: string;
      };
    }).data;
    assert.equal(quote.amount, "2700");
    assert.equal(quote.guestEmail, "guest.shopper@example.test");
    assert.equal(quote.shippingMethodCode, "standard-us");

    // Wrong guest cannot complete checkout (404)
    const crossGuestComplete = await gateway.fetch(
      post(
        "/rpc/checkout.complete",
        { checkoutId: quote.checkoutId, paymentIntentId: quote.paymentIntentId },
        { "x-super-guest-token": otherGuestToken }
      )
    );
    assert.equal(crossGuestComplete.status, 404);

    // 4. Guest completes checkout and receives one-time guestOrderAccessToken
    const completeRes = await gateway.fetch(
      post(
        "/rpc/checkout.complete",
        { checkoutId: quote.checkoutId, paymentIntentId: quote.paymentIntentId },
        guestHeaders
      )
    );
    assert.equal(completeRes.status, 200);
    const completedOrder = ((await completeRes.json()) as {
      data: {
        orderId: string;
        orderNumber: string;
        guestEmail: string;
        customerId?: string;
        guestOrderAccessToken?: string;
        pricing: { totalGrossAmount: string; shippingGrossAmount: string; totalTaxAmount: string };
      };
    }).data;
    assert.equal(completedOrder.customerId, undefined);
    assert.equal(completedOrder.guestEmail, "guest.shopper@example.test");
    assert.equal(completedOrder.pricing.shippingGrossAmount, "0");
    assert.equal(completedOrder.pricing.totalTaxAmount, "200");
    assert.equal(completedOrder.pricing.totalGrossAmount, "2700");
    assert.ok(completedOrder.guestOrderAccessToken && completedOrder.guestOrderAccessToken.length >= 32);

    // Ensure raw access token is NEVER persisted in orders.payload_json
    const rawOrderDb = await pg.query<{ payload_json: string; guest_access_token_hash: string | null }>(
      `SELECT payload_json, guest_access_token_hash FROM orders WHERE id = $1`,
      [completedOrder.orderId]
    );
    assert.ok(rawOrderDb.rows[0]?.guest_access_token_hash);
    assert.equal(
      String(rawOrderDb.rows[0]?.payload_json).includes(completedOrder.guestOrderAccessToken!),
      false
    );

    // 5. Admin dispatches partial fulfillment (1 of 2 units) with tracking URL
    const fulfillRes = await gateway.fetch(
      post(
        "/rpc/orders.fulfill",
        {
          idempotencyKey: "guest-partial-fulfill-1",
          input: {
            orderId: completedOrder.orderId,
            lines: [{ lineId: `line_${fixtureVariantId}`, quantity: 1 }],
            carrier: "UPS",
            trackingNumber: "1ZGUEST001",
            trackingUrl: "https://track.ups.example/1ZGUEST001",
          },
        },
        adminHeaders
      )
    );
    assert.equal(fulfillRes.status, 200);

    const fulListRes = await gateway.fetch(
      post("/rpc/orders.listFulfillments", { orderId: completedOrder.orderId }, adminHeaders)
    );
    assert.equal(fulListRes.status, 200);
    const fulList = ((await fulListRes.json()) as { data: { trackingNumber: string; trackingUrl: string }[] }).data;
    assert.equal(fulList.length, 1);
    assert.equal(fulList[0]?.trackingNumber, "1ZGUEST001");
    assert.equal(fulList[0]?.trackingUrl, "https://track.ups.example/1ZGUEST001");

    // 6. Guest order lookup succeeds with signed token and rejects wrong token / wrong email
    const badLookup = await gateway.fetch(
      post("/rpc/orders.lookupGuest", {
        orderRef: completedOrder.orderNumber,
        email: "guest.shopper@example.test",
        accessToken: "wrong-token-value",
      })
    );
    assert.equal(badLookup.status, 404);

    const goodLookup = await gateway.fetch(
      post("/rpc/orders.lookupGuest", {
        orderRef: completedOrder.orderNumber,
        email: "guest.shopper@example.test",
        accessToken: completedOrder.guestOrderAccessToken,
      })
    );
    assert.equal(goodLookup.status, 200);
    const lookupData = ((await goodLookup.json()) as {
      data: {
        fulfillmentStatus: string;
        order: { orderId: string };
        fulfillments: { trackingNumber: string; trackingUrl: string }[];
      };
    }).data;
    assert.equal(lookupData.order.orderId, completedOrder.orderId);
    assert.equal(lookupData.fulfillmentStatus, "PARTIALLY_FULFILLED");
    assert.equal(lookupData.fulfillments[0]?.trackingNumber, "1ZGUEST001");

    // 7. Claim-to-member converts guest order into registered account & revokes one-time guest link
    const claimRes = await gateway.fetch(
      post("/rpc/customers.claimGuestOrder", {
        orderRef: completedOrder.orderNumber,
        email: "guest.shopper@example.test",
        accessToken: completedOrder.guestOrderAccessToken,
        password: "NewMemberPassword123!",
        fullName: "Guest Shopper Converted",
      })
    );
    assert.equal(claimRes.status, 200);
    const claimData = ((await claimRes.json()) as {
      data: {
        customer: { customerId: string; email: string };
        sessionToken: string;
        claimedOrderCount: number;
        createdAccount: boolean;
      };
    }).data;
    assert.equal(claimData.createdAccount, true);
    assert.equal(claimData.claimedOrderCount, 1);
    assert.equal(claimData.customer.email, "guest.shopper@example.test");

    // After claim, old guest lookup token is revoked (404), while member session sees the order!
    const revokedLookup = await gateway.fetch(
      post("/rpc/orders.lookupGuest", {
        orderRef: completedOrder.orderNumber,
        email: "guest.shopper@example.test",
        accessToken: completedOrder.guestOrderAccessToken,
      })
    );
    assert.equal(revokedLookup.status, 404);

    const memberOrdersRes = await gateway.fetch(
      post("/rpc/customers.listOrders", {}, { authorization: `Bearer ${claimData.sessionToken}` })
    );
    assert.equal(memberOrdersRes.status, 200);
    const memberOrders = ((await memberOrdersRes.json()) as {
      data: { items: { order: { orderId: string; customerId: string } }[] };
    }).data.items;
    assert.equal(memberOrders.length, 1);
    assert.equal(memberOrders[0]?.order.orderId, completedOrder.orderId);
    assert.equal(memberOrders[0]?.order.customerId, claimData.customer.customerId);
  } finally {
    await pg.close();
  }
});

it("serves modular multi-route SSR storefront, enforces verified reviews, wishlists, GDPR export/erasure, and B2C BI metrics", async () => {
  const pg = new OfflinePgPool();
  try {
    const adminSecret = "isolated-admin-session-secret-for-tests-only";
    const customerSecret = "isolated-customer-session-secret-for-tests-only";
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: adminSecret,
        customerSessionSecret: customerSecret,
        checkoutPolicy: fixtureCheckoutPolicy,
      },
    });
    await gateway.ready();
    await seedCheckoutCatalog(pg);

    // Ensure projection exists for PDP JSON-LD & category/search pages
    const prodIdRow = await pg.query<{ id: string; slug: string }>(`SELECT id, slug FROM products LIMIT 1`);
    const prodId = prodIdRow.rows[0]!.id;
    const prodSlug = prodIdRow.rows[0]!.slug;
    await pg.query(
      `INSERT INTO catalog_channel_projections (
         channel_slug, product_id, product_slug, product_name, currency_code,
         min_effective_price, max_effective_price, is_in_stock, total_available_qty,
         merged_attributes, variants_snapshot, category_slugs_json, search_text, search_ngrams
       ) VALUES (
         'us-retail', $1::uuid, $2, 'Fixture Keyboard', 'USD',
         1250, 1250, true, 9, '{}'::jsonb, $3::jsonb, '["keyboards"]'::jsonb,
         'fixture keyboard 机械键盘', '机械 械键 键盘'
       )`,
      [
        prodId,
        prodSlug,
        JSON.stringify([
          {
            variantId: fixtureVariantId,
            sku: fixtureSku,
            name: "Standard",
            effectivePrice: "1250",
            availableQuantity: 9,
            isInStock: true,
            attributes: {},
          },
        ]),
      ]
    );

    // 1. Modular multi-route SSR storefront GET routes (publicly accessible in production mode!)
    for (const path of [
      `/products/${prodSlug}`,
      `/zh-CN/c/keyboards`,
      `/zh-CN/search?q=${encodeURIComponent("键盘")}`,
      `/zh-CN/checkout`,
      `/zh-CN/orders/lookup`,
      `/zh-CN/account`,
    ]) {
      const res = await gateway.fetch(new Request(`http://shop.test${path}`));
      assert.equal(res.status, 200, `Expected 200 OK for ${path}`);
      const html = await res.text();
      if (path.startsWith("/products/")) {
        assert.match(html, /application\/ld\+json/);
        assert.match(html, /"@type":"Product"/);
      }
      if (path.includes("/search")) {
        assert.match(html, /Fixture Keyboard/);
      }
    }

    // 2. Register member & test wishlist + verified review guard + GDPR export/anonymize
    const reg = await gateway.fetch(
      post("/rpc/customers.register", {
        fullName: "Sprint 5 Buyer",
        email: "sprint5.buyer@example.test",
        password: "StrongPassword5!",
      })
    );
    assert.equal(reg.status, 200);
    const { customer, sessionToken } = ((await reg.json()) as {
      data: { customer: { customerId: string }; sessionToken: string };
    }).data;
    const custHeaders = { authorization: `Bearer ${sessionToken}` };

    // Wishlist add -> list -> remove
    assert.equal(
      (
        await gateway.fetch(
          post(
            "/rpc/wishlist.add",
            { productId: prodId, channelSlug: "us-retail" },
            custHeaders
          )
        )
      ).status,
      200
    );
    const wlListRes = await gateway.fetch(post("/rpc/wishlist.list", {}, custHeaders));
    assert.equal(wlListRes.status, 200);
    assert.equal(((await wlListRes.json()) as { data: unknown[] }).data.length, 1);

    // Unpurchased review blocked (403)
    const blockedRev = await gateway.fetch(
      post(
        "/rpc/reviews.submit",
        { productId: prodId, rating: 5, title: "Too early", body: "Not purchased yet" },
        custHeaders
      )
    );
    assert.equal(blockedRev.status, 403);

    // Seed verified order for this customer -> review succeeds (200) & publicly readable via reviews.list
    await gateway.ordersRepo.upsertOrder({
      orderId: "ord_s5_verified",
      checkoutId: "chk_s5_verified",
      channelSlug: "us-retail",
      customerId: customer.customerId,
      currencyCode: "USD",
      pricing: {
        currencyCode: "USD",
        taxMode: "TAX_EXCLUSIVE",
        shippingNetAmount: 0n,
        shippingTaxAmount: 0n,
        shippingGrossAmount: 0n,
        shippingDiscountAmount: 0n,
        totalNetAmount: 1_250n,
        totalTaxAmount: 0n,
        totalGrossAmount: 1_250n,
        lines: [
          {
            lineId: "line_1",
            variantId: fixtureSku,
            quantity: 1,
            isGift: false,
            effectiveBaseUnitPrice: 1_250n,
            lineLevelDiscountAmount: 0n,
            allocatedOrderDiscountAmount: 0n,
            totalNetAmount: 1_250n,
            totalTaxAmount: 0n,
            totalGrossAmount: 1_250n,
            discounts: [],
          },
        ],
      },
      shipments: [],
      paymentStatus: "CAPTURED",
      fulfillmentStatus: "FULFILLED",
      createdAt: new Date().toISOString(),
    });

    const okRev = await gateway.fetch(
      post(
        "/rpc/reviews.submit",
        { productId: prodId, rating: 5, title: "Verified Great", body: "Love the build quality" },
        custHeaders
      )
    );
    assert.equal(okRev.status, 200);

    const pubRevRes = await gateway.fetch(post("/rpc/reviews.list", { productId: prodId }));
    assert.equal(pubRevRes.status, 200);
    const pubRevData = ((await pubRevRes.json()) as {
      data: { summary: { totalCount: number; verifiedCount: number; averageRating: number } };
    }).data;
    assert.equal(pubRevData.summary.totalCount, 1);
    assert.equal(pubRevData.summary.verifiedCount, 1);
    assert.equal(pubRevData.summary.averageRating, 5);

    // 3. Admin RBAC B2C BI metrics endpoint
    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "BI_VIEWER",
      displayName: "BI Viewer",
      permissions: ["cockpit:read"],
    });
    await adminAuth.createAdminUser({
      email: "bi@example.test",
      displayName: "BI",
      passwordPlain: "StrongBiPass5!",
      roleSlug: "BI_VIEWER",
    });
    const adminLogin = await gateway.fetch(
      post("/api/admin/login", { email: "bi@example.test", password: "StrongBiPass5!" })
    );
    const adminToken = ((await adminLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const biRes = await gateway.fetch(
      post("/rpc/analytics.getB2cMetrics", { channelSlug: "us-retail" }, { authorization: `Bearer ${adminToken}` })
    );
    assert.equal(biRes.status, 200);
    const biData = ((await biRes.json()) as { data: { orderCount: number; gmvGrossMinor: string } }).data;
    assert.equal(biData.orderCount, 1);
    assert.equal(biData.gmvGrossMinor, "1250");

    // 4. GDPR Export -> GDPR Anonymize revokes customer session immediately
    const exportRes = await gateway.fetch(post("/rpc/customers.exportGdprData", {}, custHeaders));
    assert.equal(exportRes.status, 200);
    const exportData = ((await exportRes.json()) as {
      data: { orders: unknown[]; reviews: unknown[]; wishlist: unknown[] };
    }).data;
    assert.equal(exportData.orders.length, 1);
    assert.equal(exportData.reviews.length, 1);
    assert.equal(exportData.wishlist.length, 1);

    const anonRes = await gateway.fetch(
      post("/rpc/customers.anonymizeGdprAccount", { reason: "Done testing" }, custHeaders)
    );
    assert.equal(anonRes.status, 200);

    // Old customer Bearer token is immediately invalid (401)
    const afterAnonMe = await gateway.fetch(post("/rpc/customers.me", {}, custHeaders));
    assert.equal(afterAnonMe.status, 401);
  } finally {
    await pg.close();
  }
});

it("serves Sprint 6 production FX rates, signed carrier tracking webhooks, and VIP loyalty redemption", async () => {
  const pg = new OfflinePgPool();
  const adminSecret = "isolated-admin-session-secret-for-sprint6-tests";
  const customerSecret = "isolated-customer-session-secret-for-sprint6-tests";
  const carrierSecret = "carrier-webhook-secret-minimum-32-bytes-long";
  try {
    await runMigrations(pg);
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: adminSecret,
        customerSessionSecret: customerSecret,
        carrierWebhookSecrets: [carrierSecret],
      },
    });
    await gateway.ready();

    // Create admin + customer sessions
    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "GLOBAL_OPS_S6",
      displayName: "Global Ops Sprint 6",
      permissions: ["cockpit:read", "configurator:deploy_dag"],
    });
    await adminAuth.createAdminUser({
      email: "ops-s6@example.test",
      displayName: "Ops S6",
      passwordPlain: "StrongOpsPass6!",
      roleSlug: "GLOBAL_OPS_S6",
    });
    const adminLogin = await gateway.fetch(
      post("/api/admin/login", { email: "ops-s6@example.test", password: "StrongOpsPass6!" })
    );
    assert.equal(adminLogin.status, 200);
    const adminToken = ((await adminLogin.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const adminHeaders = { authorization: `Bearer ${adminToken}` };

    const regRes = await gateway.fetch(
      post("/rpc/customers.register", {
        fullName: "VIP Shopper",
        email: "vip-s6@example.test",
        password: "StrongVipPassword6!",
      })
    );
    assert.equal(regRes.status, 200);
    const { customer, sessionToken: custToken } = (
      (await regRes.json()) as { data: { customer: { customerId: string }; sessionToken: string } }
    ).data;
    const custHeaders = { authorization: `Bearer ${custToken}` };

    // 1. Admin upserts USD/EUR FX rate -> public fx.listRates & fx.convert work
    const unauthFx = await gateway.fetch(
      post("/rpc/fx.upsertRate", { baseCurrency: "USD", quoteCurrency: "EUR", rateMicros: "920000" })
    );
    assert.equal(unauthFx.status, 401);

    const upsertFx = await gateway.fetch(
      post(
        "/rpc/fx.upsertRate",
        { baseCurrency: "USD", quoteCurrency: "EUR", rateMicros: "920000", source: "ECB" },
        adminHeaders
      )
    );
    assert.equal(upsertFx.status, 200);

    const convertRes = await gateway.fetch(
      post("/rpc/fx.convert", {
        amountMinor: "10000",
        fromCurrency: "USD",
        toCurrency: "EUR",
      })
    );
    assert.equal(convertRes.status, 200);
    const convData = ((await convertRes.json()) as {
      data: { convertedAmountMinor: string; inverseUsed: boolean };
    }).data;
    assert.equal(convData.convertedAmountMinor, "9200");
    assert.equal(convData.inverseUsed, false);

    // 2. Signed carrier tracking webhook (POST /webhooks/carrier)
    await gateway.ordersRepo.upsertOrder({
      orderId: "ord_s6_carrier",
      checkoutId: "chk_s6_carrier",
      channelSlug: "us-retail",
      customerId: customer.customerId,
      currencyCode: "USD",
      pricing: {
        currencyCode: "USD",
        taxMode: "TAX_EXCLUSIVE",
        shippingNetAmount: 0n,
        shippingTaxAmount: 0n,
        shippingGrossAmount: 0n,
        shippingDiscountAmount: 0n,
        totalNetAmount: 10_000n,
        totalTaxAmount: 0n,
        totalGrossAmount: 10_000n,
        lines: [],
      },
      shipments: [],
      paymentStatus: "CAPTURED",
      fulfillmentStatus: "FULFILLED",
      createdAt: new Date().toISOString(),
    });
    await pg.query(
      `INSERT INTO order_fulfillments (
         fulfillment_id, order_id, warehouse_id, tracking_number, carrier, status, delivery_status, created_by
       ) VALUES ('ful_s6_1', 'ord_s6_carrier', 'WH-US-1', 'DHL-S6-999', 'DHL', 'FULFILLED', 'SHIPPED', 'ops-s6')`
    );

    const carrierBody = JSON.stringify({
      eventId: "evt_dhl_s6_1",
      carrier: "DHL",
      trackingNumber: "DHL-S6-999",
      deliveryStatus: "DELIVERED",
      location: "Berlin Hub",
      description: "Signed at reception",
      occurredAt: new Date().toISOString(),
    });

    // Forged signature rejected with 401
    const badSigRes = await gateway.fetch(
      new Request("http://localhost/webhooks/carrier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-super-carrier-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`,
        },
        body: carrierBody,
      })
    );
    assert.equal(badSigRes.status, 401);

    // Valid HMAC-SHA256 signature accepted (200) and transitions fulfillment -> DELIVERED
    const goodSig = signCarrierWebhookPayload({ rawBody: carrierBody, secret: carrierSecret });
    const okCarrierRes = await gateway.fetch(
      new Request("http://localhost/webhooks/carrier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-super-carrier-signature": goodSig,
        },
        body: carrierBody,
      })
    );
    assert.equal(okCarrierRes.status, 200);
    const okCarrierJson = ((await okCarrierRes.json()) as {
      data: { matchedFulfillmentId: string | null; duplicate: boolean; deliveryStatus: string };
    }).data;
    assert.equal(okCarrierJson.matchedFulfillmentId, "ful_s6_1");
    assert.equal(okCarrierJson.duplicate, false);
    assert.equal(okCarrierJson.deliveryStatus, "DELIVERED");

    const trackingRes = await gateway.fetch(
      post("/rpc/fulfillments.listTrackingEvents", { orderId: "ord_s6_carrier" }, adminHeaders)
    );
    assert.equal(trackingRes.status, 200);
    const trackingEvents = ((await trackingRes.json()) as {
      data: Array<{ eventId: string; deliveryStatus: string }>;
    }).data;
    assert.equal(trackingEvents.length, 1);
    assert.equal(trackingEvents[0]!.deliveryStatus, "DELIVERED");

    // 3. VIP Loyalty earnPoints (Admin) + Customer self-service redeemToStoreCredit
    const earnRes = await gateway.fetch(
      post(
        "/rpc/loyalty.earnPoints",
        {
          customerId: customer.customerId,
          basePoints: "3000",
          reason: "Order reward",
          idempotencyKey: "s6-earn-1",
        },
        adminHeaders
      )
    );
    assert.equal(earnRes.status, 200);
    const earnData = ((await earnRes.json()) as {
      data: { account: { tier: string; pointsBalance: string } };
    }).data;
    assert.equal(earnData.account.tier, "SILVER");
    assert.equal(earnData.account.pointsBalance, "3000");

    // Cross-customer loyalty lookup is forbidden (403)
    const snoopLoyalty = await gateway.fetch(
      post("/rpc/loyalty.getAccount", { customerId: "someone_else" }, custHeaders)
    );
    assert.equal(snoopLoyalty.status, 403);

    // Redeem 1500 points -> 1500 minor units of store credit
    const redeemRes = await gateway.fetch(
      post(
        "/rpc/loyalty.redeemToStoreCredit",
        {
          pointsToRedeem: "1500",
          currencyCode: "USD",
          idempotencyKey: "s6-redeem-1",
        },
        custHeaders
      )
    );
    assert.equal(redeemRes.status, 200);
    const redeemData = ((await redeemRes.json()) as {
      data: {
        account: { pointsBalance: string; tier: string };
        storeCreditAwardedMinor: string;
        newStoreCreditBalanceMinor: string;
      };
    }).data;
    assert.equal(redeemData.account.pointsBalance, "1500");
    assert.equal(redeemData.account.tier, "SILVER");
    assert.equal(redeemData.storeCreditAwardedMinor, "1500");
    assert.equal(redeemData.newStoreCreditBalanceMinor, "1500");

    const ledgerRes = await gateway.fetch(post("/rpc/loyalty.listLedger", {}, custHeaders));
    assert.equal(ledgerRes.status, 200);
    const ledgerEntries = ((await ledgerRes.json()) as { data: Array<{ entryType: string }> }).data;
    assert.equal(ledgerEntries.length, 2);
  } finally {
    await pg.close();
  }
});

it("serves Sprint 7 Gift Cards, member/guest parcel tracking timelines, and Storefront multi-currency FX SSR switcher", async () => {
  const pg = new OfflinePgPool();
  const adminSecret = "isolated-admin-session-secret-for-sprint7-tests";
  const customerSecret = "isolated-customer-session-secret-for-sprint7-tests";
  const carrierSecret = "carrier-webhook-secret-sprint7-min-32-bytes";
  try {
    await runMigrations(pg);
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: adminSecret,
        customerSessionSecret: customerSecret,
        carrierWebhookSecrets: [carrierSecret],
      },
    });
    await gateway.ready();

    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "OPS_S7",
      displayName: "Ops S7",
      permissions: ["cockpit:read", "configurator:deploy_dag", "msi:route_and_sync"],
    });
    await adminAuth.createAdminUser({
      email: "ops-s7@example.test",
      displayName: "Ops S7",
      passwordPlain: "StrongOpsPass7!",
      roleSlug: "OPS_S7",
    });
    const adminLogin = await gateway.fetch(
      post("/api/admin/login", { email: "ops-s7@example.test", password: "StrongOpsPass7!" })
    );
    const adminHeaders = {
      authorization: `Bearer ${((await adminLogin.json()) as { data: { sessionToken: string } }).data.sessionToken}`,
    };

    // 1. Admin issues a Gift Card -> public checkBalance works -> toggle disables it
    const unauthIssue = await gateway.fetch(
      post("/rpc/giftCards.issue", { currencyCode: "USD", initialBalanceMinor: "5000" })
    );
    assert.equal(unauthIssue.status, 401);

    const issueRes = await gateway.fetch(
      post(
        "/rpc/giftCards.issue",
        {
          currencyCode: "USD",
          initialBalanceMinor: "7500",
          issuedToEmail: "vip-s7@example.test",
          note: "Sprint 7 VIP Gift",
        },
        adminHeaders
      )
    );
    assert.equal(issueRes.status, 200);
    const issuedCard = ((await issueRes.json()) as {
      data: { giftCardId: string; code: string; currentBalanceMinor: string };
    }).data;
    assert.equal(issuedCard.currentBalanceMinor, "7500");

    const balRes = await gateway.fetch(
      post("/rpc/giftCards.checkBalance", { code: issuedCard.code })
    );
    assert.equal(balRes.status, 200);
    const balJson = ((await balRes.json()) as {
      data: { redeemable: boolean; currentBalanceMinor: string };
    }).data;
    assert.equal(balJson.redeemable, true);
    assert.equal(balJson.currentBalanceMinor, "7500");

    const listGcRes = await gateway.fetch(post("/rpc/giftCards.list", {}, adminHeaders));
    assert.equal(listGcRes.status, 200);
    assert.equal(((await listGcRes.json()) as { data: unknown[] }).data.length, 1);

    // 2. Member customers.listOrderTracking enforces ownership & returns carrier events
    const regA = await gateway.fetch(
      post("/rpc/customers.register", {
        fullName: "Member A",
        email: "member-a-s7@example.test",
        password: "StrongPassword7A!",
      })
    );
    const { customer: custA, sessionToken: tokA } = (
      (await regA.json()) as { data: { customer: { customerId: string }; sessionToken: string } }
    ).data;
    const regB = await gateway.fetch(
      post("/rpc/customers.register", {
        fullName: "Member B",
        email: "member-b-s7@example.test",
        password: "StrongPassword7B!",
      })
    );
    const tokB = ((await regB.json()) as { data: { sessionToken: string } }).data.sessionToken;

    await gateway.ordersRepo.upsertOrder({
      orderId: "ord_s7_track_1",
      orderNumber: "SE-US-20261229-TRK777",
      checkoutId: "chk_s7_track_1",
      channelSlug: "us-retail",
      customerId: custA.customerId,
      currencyCode: "USD",
      pricing: {
        currencyCode: "USD",
        taxMode: "TAX_EXCLUSIVE",
        shippingNetAmount: 0n,
        shippingTaxAmount: 0n,
        shippingGrossAmount: 0n,
        shippingDiscountAmount: 0n,
        totalNetAmount: 10_000n,
        totalTaxAmount: 0n,
        totalGrossAmount: 10_000n,
        lines: [],
      },
      shipments: [],
      paymentStatus: "CAPTURED",
      fulfillmentStatus: "FULFILLED",
      createdAt: new Date().toISOString(),
    });
    await pg.query(
      `INSERT INTO order_fulfillments (
         fulfillment_id, order_id, warehouse_id, tracking_number, carrier, status, delivery_status, created_by
       ) VALUES ('ful_s7_1', 'ord_s7_track_1', 'WH-US-1', 'UPS-S7-777', 'UPS', 'FULFILLED', 'SHIPPED', 'ops-s7')`
    );
    const whBody = JSON.stringify({
      eventId: "evt_ups_s7_1",
      carrier: "UPS",
      trackingNumber: "UPS-S7-777",
      deliveryStatus: "OUT_FOR_DELIVERY",
      location: "San Francisco, CA",
      description: "On delivery truck",
    });
    const whRes = await gateway.fetch(
      new Request("http://localhost/webhooks/carrier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-super-carrier-signature": signCarrierWebhookPayload({ rawBody: whBody, secret: carrierSecret }),
        },
        body: whBody,
      })
    );
    assert.equal(whRes.status, 200);

    // Member B cannot inspect Member A's order tracking (404)
    const crossTrack = await gateway.fetch(
      post("/rpc/customers.listOrderTracking", { orderId: "ord_s7_track_1" }, { authorization: `Bearer ${tokB}` })
    );
    assert.equal(crossTrack.status, 404);

    // Member A gets full parcel timeline (200)
    const ownTrack = await gateway.fetch(
      post("/rpc/customers.listOrderTracking", { orderId: "ord_s7_track_1" }, { authorization: `Bearer ${tokA}` })
    );
    assert.equal(ownTrack.status, 200);
    const trackData = ((await ownTrack.json()) as {
      data: { fulfillments: unknown[]; trackingEvents: Array<{ deliveryStatus: string }> };
    }).data;
    assert.equal(trackData.fulfillments.length, 1);
    assert.equal(trackData.trackingEvents.length, 1);
    assert.equal(trackData.trackingEvents[0]!.deliveryStatus, "OUT_FOR_DELIVERY");

    // 3. Storefront SSR Multi-Currency FX Display Switcher + VIP Account Hub
    await gateway.fetch(
      post(
        "/rpc/channels.upsert",
        {
          slug: "us-retail",
          name: "US Flagship",
          currencyCode: "USD",
          defaultCountry: "US",
          taxInclusionMode: "TAX_EXCLUSIVE",
        },
        adminHeaders
      )
    );
    await gateway.fetch(
      post(
        "/rpc/fx.upsertRate",
        { baseCurrency: "USD", quoteCurrency: "EUR", rateMicros: "920000", source: "ECB" },
        adminHeaders
      )
    );
    await gateway.catalogAdminService.upsertProduct({
      slug: "s7-fx-keyboard",
      name: "S7 FX Keyboard",
      variant: { sku: "SKU-S7-FX", name: "Silver" },
      channelListing: { channelSlug: "us-retail", priceAmount: 10_000n, isPublished: true },
    });

    const searchEur = await gateway.fetch(
      new Request("http://localhost/en-US/search?channel=us-retail&q=S7&currency=EUR")
    );
    assert.equal(searchEur.status, 200);
    const searchHtml = await searchEur.text();
    assert.match(searchHtml, /data-currency-switch="EUR"/);
    assert.match(searchHtml, /€92\.00/);
    assert.match(searchHtml, /\$100\.00/);

    const accountRes = await gateway.fetch(new Request("http://localhost/en-US/account?channel=us-retail"));
    assert.equal(accountRes.status, 200);
    const accountHtml = await accountRes.text();
    assert.match(accountHtml, /id="vip-loyalty-card"/);
    assert.match(accountHtml, /id="parcel-tracking-card"/);
    assert.match(accountHtml, /\/rpc\/loyalty\.redeemToStoreCredit/);
    assert.match(accountHtml, /\/rpc\/customers\.listOrderTracking/);
    assert.match(accountHtml, /id="subscriptions-card"/);
    assert.match(accountHtml, /\/rpc\/subscriptions\.listMine/);
  } finally {
    await pg.close();
  }
});

it("serves Sprint 8 production B2C subscriptions lifecycle (customer ownership + admin renewal sweep) and validates env-doctor pre-flight checks", async () => {
  const pg = new OfflinePgPool();
  const adminSecret = "isolated-admin-session-secret-for-sprint8-tests";
  const customerSecret = "isolated-customer-session-secret-for-sprint8-tests";
  try {
    await runMigrations(pg);
    const { gateway } = createProductionNodeListener({
      pgPool: pg,
      access: {
        adminSessionSecret: adminSecret,
        customerSessionSecret: customerSecret,
      },
    });
    await gateway.ready();

    const adminAuth = new PgAdminAuthRbacService(pg, { signingSecret: adminSecret });
    await adminAuth.createOrUpdateRole({
      roleSlug: "OPS_S8",
      displayName: "Ops S8",
      permissions: ["cockpit:read", "saga:execute_checkout"],
    });
    await adminAuth.createAdminUser({
      email: "ops-s8@example.test",
      displayName: "Ops S8",
      passwordPlain: "StrongOpsPass8!",
      roleSlug: "OPS_S8",
    });
    const adminLogin = await gateway.fetch(
      post("/api/admin/login", { email: "ops-s8@example.test", password: "StrongOpsPass8!" })
    );
    const adminHeaders = {
      authorization: `Bearer ${((await adminLogin.json()) as { data: { sessionToken: string } }).data.sessionToken}`,
    };

    const regA = await gateway.fetch(
      post("/rpc/customers.register", {
        fullName: "Sub Member A",
        email: "sub-a-s8@example.test",
        password: "StrongPassword8A!",
      })
    );
    const tokA = ((await regA.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const regB = await gateway.fetch(
      post("/rpc/customers.register", {
        fullName: "Sub Member B",
        email: "sub-b-s8@example.test",
        password: "StrongPassword8B!",
      })
    );
    const tokB = ((await regB.json()) as { data: { sessionToken: string } }).data.sessionToken;

    // 1. Member A creates subscription -> Member B cannot pause/view cycles -> Member A can skip/pause/resume
    const createRes = await gateway.fetch(
      post(
        "/rpc/subscriptions.create",
        {
          channelSlug: "us-retail",
          currencyCode: "USD",
          variantId: "var_s8_1",
          sku: "KR-SW-S8",
          productTitle: "Kronos Tactile Pack",
          quantity: 1,
          unitPriceMinor: "5000",
          discountBps: 1000,
          intervalUnit: "MONTH",
          intervalCount: 1,
          firstBillingAt: "2026-12-01T00:00:00.000Z",
        },
        { authorization: `Bearer ${tokA}` }
      )
    );
    assert.equal(createRes.status, 200);
    const sub = ((await createRes.json()) as {
      data: { subscriptionId: string; cycleGrossMinor: string };
    }).data;
    assert.equal(sub.cycleGrossMinor, "4500");

    // Cross-customer pause & cycle inspection blocked (404)
    const crossPause = await gateway.fetch(
      post("/rpc/subscriptions.pause", { subscriptionId: sub.subscriptionId }, { authorization: `Bearer ${tokB}` })
    );
    assert.equal(crossPause.status, 404);
    const crossCycles = await gateway.fetch(
      post("/rpc/subscriptions.listCycles", { subscriptionId: sub.subscriptionId }, { authorization: `Bearer ${tokB}` })
    );
    assert.equal(crossCycles.status, 404);

    // Member A lists & skips next cycle
    const listMine = await gateway.fetch(
      post("/rpc/subscriptions.listMine", {}, { authorization: `Bearer ${tokA}` })
    );
    assert.equal(listMine.status, 200);
    assert.equal(((await listMine.json()) as { data: unknown[] }).data.length, 1);

    const skipRes = await gateway.fetch(
      post("/rpc/subscriptions.skipNext", { subscriptionId: sub.subscriptionId }, { authorization: `Bearer ${tokA}` })
    );
    assert.equal(skipRes.status, 200);

    // Admin lists all & triggers renewal sweep (future time bills the subscription)
    const adminList = await gateway.fetch(post("/rpc/subscriptions.listAll", {}, adminHeaders));
    assert.equal(adminList.status, 200);
    assert.equal(((await adminList.json()) as { data: unknown[] }).data.length, 1);

    const sweepRes = await gateway.fetch(
      post(
        "/rpc/subscriptions.runRenewalsNow",
        { nowMs: Date.parse("2027-02-01T00:00:00.000Z") },
        adminHeaders
      )
    );
    assert.equal(sweepRes.status, 200);
    const sweepData = ((await sweepRes.json()) as { data: { renewedCount: number } }).data;
    assert.equal(sweepData.renewedCount, 1);

    // 2. Production env-doctor pre-flight checks
    const badReport = evaluateProductionEnvReadiness({
      NODE_ENV: "production",
      SUPER_ADMIN_SESSION_SECRET: "same-32-byte-secret-value-for-testing-1234",
      SUPER_CUSTOMER_SESSION_SECRET: "same-32-byte-secret-value-for-testing-1234",
    });
    assert.equal(badReport.readyForProduction, false);
    assert.ok(badReport.criticalFailures >= 3);
    assert.match(formatEnvDoctorReport(badReport), /NOT READY/);

    const goodReport = evaluateProductionEnvReadiness({
      NODE_ENV: "production",
      SUPER_PG_USE_WIRE: "1",
      SUPER_PG_HOST: "pg.internal",
      SUPER_PG_PORT: "5432",
      SUPER_PG_PASSWORD: "ultra-strong-prod-db-password",
      SUPER_PG_SSL: "require",
      SUPER_ADMIN_SESSION_SECRET: "admin-secret-at-least-thirty-two-bytes-long-ok",
      SUPER_CUSTOMER_SESSION_SECRET: "customer-secret-distinct-at-least-32-bytes-ok",
      STRIPE_SECRET_KEY: "sk_live_mock_key_value_for_doctor_test",
      STRIPE_WEBHOOK_SECRET: "whsec_live_mock_webhook_secret_ok",
      SUPER_CHECKOUT_CHANNEL: "*",
      SUPER_CHECKOUT_TAX_RATE_BPS: "800",
      SUPER_CHECKOUT_SHIPPING_MINOR: "995",
      CARRIER_WEBHOOK_SECRET: "carrier-webhook-secret-at-least-32-bytes-ok",
      RESEND_API_KEY: "re_live_mock_key",
      S3_BUCKET: "super-commerce-media",
      S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
      S3_SECRET_ACCESS_KEY: "secret-key-example",
      SUPER_CORS_ORIGINS: "https://shop.kronos.example",
      SUPER_OUTBOX_SIGNING_SECRET: "outbox-hmac-secret-at-least-32-bytes-long-ok",
    });
    assert.equal(goodReport.readyForProduction, true);
    assert.equal(goodReport.criticalFailures, 0);
    assert.equal(goodReport.warnings, 0);
    assert.match(formatEnvDoctorReport(goodReport), /READY/);
  } finally {
    await pg.close();
  }
});
