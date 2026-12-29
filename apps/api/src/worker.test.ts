import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OfflinePgPool, runMigrations } from "@super-ecommerce/db";
import {
  InMemoryNotificationAdapter,
  PgCustomersService,
  PgMsiInventoryService,
  PgTransactionalOutboxService,
  verifyOutboundOutboxSignature,
} from "@super-ecommerce/core";
import { createBackgroundMaintenanceDaemon } from "./worker.ts";

describe("@super-ecommerce/api background maintenance daemon (worker.ts)", () => {
  it("delivers signed outbox events to HTTP webhook subscribers and retries transient 5xx responses", async () => {
    const pg = new OfflinePgPool();
    await runMigrations(pg);
    const outboxService = new PgTransactionalOutboxService(pg);
    const signingSecret = "whsec_worker_test_signing_secret_32bytes";

    const deliveries: { url: string; signature: string; eventType: string; body: string }[] = [];
    let attempt = 0;

    const daemon = createBackgroundMaintenanceDaemon({
      pgPool: pg,
      outboxSigningSecret: signingSecret,
      outboxWebhookUrls: ["https://erp.example.test/hooks/commerce"],
      outboxFetchImpl: async (input, init) => {
        attempt += 1;
        const headers = new Headers(init?.headers);
        if (attempt === 1) {
          return new Response("upstream temporary error", { status: 503 });
        }
        deliveries.push({
          url: String(input),
          signature: headers.get("super-commerce-signature") ?? "",
          eventType: headers.get("super-commerce-event") ?? "",
          body: typeof init?.body === "string" ? init.body : "",
        });
        return new Response("ok", { status: 202 });
      },
    });

    try {
      const evt = await outboxService.enqueue({
        eventType: "order.created",
        aggregateType: "Order",
        aggregateId: "ord_worker_1",
        channelSlug: "us-retail",
        payload: { orderId: "ord_worker_1", totalGrossAmount: "12500" },
        nowIso: "2026-12-10T00:00:00.000Z",
      });

      const cycle1 = await daemon.runSingleCycle(Date.parse("2026-12-10T00:00:01.000Z"));
      assert.equal(cycle1.outbox.claimedCount, 1);
      assert.equal(cycle1.outbox.retriedCount, 1);
      assert.equal(cycle1.outbox.publishedCount, 0);

      // Next cycle after exponential backoff window succeeds and delivers valid HMAC signature
      const cycle2 = await daemon.runSingleCycle(Date.parse("2026-12-10T00:00:10.000Z"));
      assert.equal(cycle2.outbox.claimedCount, 1);
      assert.equal(cycle2.outbox.publishedCount, 1);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]!.url, "https://erp.example.test/hooks/commerce");
      assert.equal(deliveries[0]!.eventType, "order.created");
      assert.equal(
        verifyOutboundOutboxSignature({
          eventId: evt.id,
          rawPayloadJson: deliveries[0]!.body,
          signatureHeader: deliveries[0]!.signature,
          signingSecret,
        }),
        true
      );
    } finally {
      await daemon.stop(true);
    }
  });

  it("reaps expired MSI inventory holds during a worker maintenance cycle", async () => {
    const pg = new OfflinePgPool();
    await runMigrations(pg);
    const inventory = new PgMsiInventoryService(pg);
    await inventory.upsertExternalSlots([
      {
        warehouseId: "WH-WORKER-1",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-WORKER-HOLD",
        quantityOnHand: 10,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    await inventory.reserveForPurchaseOrder({
      holderId: "po_worker_exp",
      demands: [{ lineId: "L1", variantId: "SKU-WORKER-HOLD", quantity: 4 }],
      availabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
      strategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
      ttlSeconds: 60,
      nowMs: Date.parse("2026-12-10T00:00:00.000Z"),
    });

    const daemon = createBackgroundMaintenanceDaemon({ pgPool: pg });
    try {
      const cycle = await daemon.runSingleCycle(Date.parse("2026-12-10T00:02:00.000Z"));
      assert.equal(cycle.reservationsReaped.reapedReservationCount, 1);
      assert.equal(cycle.reservationsReaped.totalUnitsReleased, 4);
      const slots = await inventory.listAllSlots(10);
      assert.equal(slots[0]!.quantityReserved, 0);
    } finally {
      await daemon.stop(true);
    }
  });

  it("delivers idempotent multilingual transactional emails from Outbox events and audits them in notification_deliveries", async () => {
    const pg = new OfflinePgPool();
    await runMigrations(pg);
    const outboxService = new PgTransactionalOutboxService(pg);
    const customersService = new PgCustomersService(pg);
    const emailSender = new InMemoryNotificationAdapter();

    const daemon = createBackgroundMaintenanceDaemon({
      pgPool: pg,
      notificationSender: emailSender,
      enableEmailNotifications: true,
      storefrontBaseUrl: "https://shop.brand.test",
    });

    try {
      const cust = await customersService.createCustomer({
        email: "member.notify@example.test",
        fullName: "Member Notify",
        defaultChannelSlug: "us-retail",
        currencyCode: "USD",
      });

      await outboxService.enqueue({
        eventType: "order.created",
        aggregateType: "Order",
        aggregateId: "ord_email_1",
        channelSlug: "us-retail",
        payload: {
          orderId: "ord_email_1",
          orderNumber: "SE-US-20261229-EMAIL1",
          guestEmail: "guest.notify@example.test",
          guestOrderAccessToken: "tok_guest_lookup_1234567890",
          locale: "zh-CN",
          totalGrossAmount: "19900",
        },
        nowIso: "2026-12-29T00:00:00.000Z",
      });

      await outboxService.enqueue({
        eventType: "fulfillment.dispatched.v1",
        aggregateType: "OrderFulfillment",
        aggregateId: "ful_email_1",
        channelSlug: "us-retail",
        payload: {
          fulfillmentId: "ful_email_1",
          orderId: "ord_email_2",
          customerId: cust.customerId,
          carrier: "UPS",
          trackingNumber: "1ZTRACK99",
          trackingUrl: "https://track.ups.example/1ZTRACK99",
          orderFulfillmentStatusAfter: "PARTIALLY_FULFILLED",
        },
        nowIso: "2026-12-29T00:00:00.000Z",
      });

      await outboxService.enqueue({
        eventType: "customer.password_reset_requested",
        aggregateType: "Customer",
        aggregateId: cust.customerId,
        channelSlug: "global",
        payload: {
          customerId: cust.customerId,
          email: cust.email,
          resetToken: "reset_tok_abcdef1234567890",
          expiresAt: "2026-12-29T01:00:00.000Z",
        },
        nowIso: "2026-12-29T00:00:00.000Z",
      });

      const cycle = await daemon.runSingleCycle(Date.parse("2026-12-29T00:00:05.000Z"));
      assert.equal(cycle.outbox.publishedCount, 3);
      assert.equal(emailSender.sent.length, 3);

      const orderEmail = emailSender.sent.find((m) => m.templateId === "order.created");
      assert.equal(orderEmail?.recipient, "guest.notify@example.test");
      assert.match(orderEmail?.subject ?? "", /订单确认/);
      assert.match(String(orderEmail?.variables["actionUrl"]), /orders\/lookup\?order=SE-US-20261229-EMAIL1/);

      const shipEmail = emailSender.sent.find((m) => m.templateId === "fulfillment.dispatched.v1");
      assert.equal(shipEmail?.recipient, "member.notify@example.test");

      const deliveries = await daemon.notificationService.listDeliveries(10);
      assert.equal(deliveries.length, 3);
      assert.equal(deliveries.every((d) => d.status === "SENT"), true);

      // Idempotency: re-delivering same idempotencyKey returns cached audit row without double sending
      const replay = await daemon.notificationService.deliverEmail({
        idempotencyKey: deliveries[0]!.idempotencyKey,
        eventId: deliveries[0]!.eventId,
        eventType: deliveries[0]!.eventType,
        recipient: deliveries[0]!.recipient,
        templateId: deliveries[0]!.templateId,
        variables: {},
      });
      assert.equal(replay.id, deliveries[0]!.id);
      assert.equal(emailSender.sent.length, 3);

      // Abandoned cart scanner discovers idle cart and delivers cart.abandoned.v1 email in the same cycle!
      await pg.query(
        `INSERT INTO carts (cart_id, channel_slug, currency_code, tax_mode, customer_id, status, updated_at)
         VALUES ('cart_abandoned_worker_1', 'us-retail', 'USD', 'TAX_EXCLUSIVE', $1, 'ACTIVE', '2026-12-28T00:00:00.000Z'::timestamptz)`,
        [cust.customerId]
      );
      await pg.query(
        `INSERT INTO cart_lines (id, cart_id, line_id, variant_id, sku, title, quantity, base_unit_price)
         VALUES ('cl_ab_1', 'cart_abandoned_worker_1', 'line_1', 'var_1', 'SKU-AB', 'Kronos Pad', 2, 4500)`
      );
      const abCycle = await daemon.runSingleCycle(Date.parse("2026-12-28T02:30:00.000Z"));
      assert.equal(abCycle.abandonedCarts.wave1EnqueuedCount, 1);
      assert.equal(abCycle.outbox.publishedCount, 1);
      const abEmail = emailSender.sent.find((m) => m.templateId === "cart.abandoned.v1");
      assert.equal(abEmail?.recipient, "member.notify@example.test");
      assert.match(String(abEmail?.variables["actionUrl"]), /checkout\?cartId=cart_abandoned_worker_1/);

      // Recurring subscription due in worker cycle automatically renews and emails member!
      await daemon.subscriptionService.createSubscription({
        customerId: cust.customerId,
        channelSlug: "us-retail",
        currencyCode: "USD",
        variantId: "var_sub_worker",
        sku: "SKU-SUB-W1",
        productTitle: "Kronos Monthly Refill",
        quantity: 1,
        unitPriceMinor: 4_000n,
        discountBps: 1_000,
        intervalUnit: "MONTH",
        intervalCount: 1,
        firstBillingAt: "2026-12-28T03:00:00.000Z",
        locale: "en-US",
      });
      const subCycle = await daemon.runSingleCycle(Date.parse("2026-12-28T04:00:00.000Z"));
      assert.equal(subCycle.subscriptionsRenewed.renewedCount, 1);
      assert.ok(emailSender.sent.some((m) => m.templateId === "subscription.renewed.v1"));
    } finally {
      await daemon.stop(true);
    }
  });
});
