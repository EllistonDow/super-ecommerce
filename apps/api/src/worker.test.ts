import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OfflinePgPool, runMigrations } from "@super-ecommerce/db";
import {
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
});
