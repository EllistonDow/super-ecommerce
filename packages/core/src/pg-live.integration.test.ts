/**
 * Real PostgreSQL 17 Live Integration Test Suite (`packages/core/src/pg-live.integration.test.ts`).
 *
 * Connects over real TCP + PostgreSQL v3 Wire Protocol (SCRAM-SHA-256) via `PgPool.fromEnv()`.
 * Executed in CI against the `postgres:17-alpine` service container (`npm run test:pg-live`)
 * and locally against Docker Compose (`docker compose up -d postgres && npm run test:pg-live`).
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PgPool, queryCatalogMultilingualPg, runMigrations } from "@super-ecommerce/db";
import { PgWorkflowStateStore } from "@super-ecommerce/workflow";
import {
  buildCompleteCheckoutWorkflow,
  buildEditOrderWorkflow,
  buildFulfillmentDispatchWorkflow,
  buildProcessReturnRefundWorkflow,
  listOrderEditsFromPg,
  OutboxRelayWorker,
  PgAdminAuthRbacService,
  PgB2bOrganizationService,
  PgB2cGrowthAndComplianceService,
  PgCarrierTrackingService,
  PgCatalogAdminService,
  PgCatalogTaxonomyI18nService,
  PgCustomerAuthAndCartService,
  PgCustomersService,
  PgCustomerSegmentsService,
  PgDiscountsAndVouchersService,
  PgDoubleEntryLedgerService,
  PgFxRateService,
  PgGiftCardService,
  PgInvoicesService,
  PgLoyaltyProgramService,
  renderInvoicePrintHtml,
  PgMsiInventoryService,
  PgOrdersRepository,
  PgReservationTtlReaperService,
  PgShippingAndTaxService,
  PgStripePaymentIntentService,
  PgStripeWebhookService,
  PgSubscriptionService,
  PgTransactionalOutboxService,
  signCarrierWebhookPayload,
  signStripeWebhookPayload,
  verifyOutboundOutboxSignature,
  type PaymentGatewayStrategy,
  type StoreCreditLedger,
} from "./index.ts";

async function resetTransactionalTables(pool: PgPool): Promise<void> {
  await pool.query(`
    TRUNCATE TABLE
      workflow_step_logs,
      workflow_runs,
      order_edits,
      payment_intents,
      cart_lines,
      carts,
      customer_addresses,
      customer_credentials,
      ledger_postings,
      ledger_journal_entries,
      order_lines,
      order_returns,
      order_fulfillment_lines,
      order_fulfillments,
      order_invoices,
      invoice_sequences,
      orders,
      transactional_outbox_events,
      inbound_webhook_events,
      msi_stock_reservations,
      msi_stock_shards,
      catalog_availability_hot,
      msi_stock_slots,
      reservation_reaper_audit,
      b2b_purchase_orders,
      b2b_buyer_members,
      b2b_cost_centers,
      b2b_companies,
      store_credit_ledger,
      customers,
      admin_audit_logs,
      admin_users,
      admin_roles
    RESTART IDENTITY CASCADE
  `);
}

describe("PostgreSQL 17 Live Integration Suite (PgPool Wire Protocol)", () => {
  let pool: PgPool;

  before(async () => {
    pool = PgPool.fromEnv({ maxConnections: 8, statementTimeoutMs: 15_000 });
    await runMigrations(pool);
    await resetTransactionalTables(pool);
  });

  after(async () => {
    if (pool) {
      await pool.close();
    }
  });

  it("connects to real PostgreSQL 17+, applies versioned migrations idempotently, and verifies GIN + partial indexes", async () => {
    const versionRes = await pool.query<{
      server_version: string;
      server_version_num: string;
    }>(
      "SELECT current_setting('server_version') AS server_version, current_setting('server_version_num') AS server_version_num"
    );
    const versionNum = Number(versionRes.rows[0]?.server_version_num ?? "0");
    const minVersionNum = Number(process.env["SUPER_PG_MIN_VERSION_NUM"] ?? "160015");
    assert.ok(
      versionNum >= minVersionNum,
      `Expected PostgreSQL server_version_num >= ${minVersionNum}, got ${versionRes.rows[0]?.server_version}`
    );

    // Second runMigrations call must be a zero-op with valid SHA-256 checksums
    const secondRun = await runMigrations(pool);
    assert.deepEqual(secondRun.appliedVersions, []);
    assert.ok(secondRun.alreadyAppliedVersions.includes("0001"));
    assert.ok(secondRun.alreadyAppliedVersions.includes("0002"));
    assert.ok(secondRun.alreadyAppliedVersions.includes("0003"));
    assert.ok(secondRun.alreadyAppliedVersions.includes("0004"));
    assert.ok(secondRun.alreadyAppliedVersions.includes("0005"));

    // Confirm production GIN and partial indexes exist in pg_indexes
    const idxRes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
    );
    const indexNames = new Set(idxRes.rows.map((r) => r.indexname));
    assert.ok(
      indexNames.has("idx_outbox_pending_poll"),
      "Expected partial outbox polling index idx_outbox_pending_poll"
    );
    assert.ok(
      indexNames.has("idx_msi_stock_reservations_active_expiry"),
      "Expected partial reservation expiry index idx_msi_stock_reservations_active_expiry"
    );
    assert.ok(
      indexNames.has("idx_products_attributes_gin") &&
        indexNames.has("idx_ccp_merged_attributes_gin"),
      "Expected JSONB GIN indexes idx_products_attributes_gin and idx_ccp_merged_attributes_gin"
    );
  });

  it("enforces CHECK constraints and concurrent FOR UPDATE SKIP LOCKED outbox claiming across multiple PG connections", async () => {
    await resetTransactionalTables(pool);

    // 1. CHECK constraint rollback on negative quantity_reserved
    await pool.query(
      `INSERT INTO msi_stock_slots (warehouse_id, variant_id, priority_rank, linked_to_channel, supports_shipping_zone, quantity_on_hand, quantity_reserved, quantity_allocated)
       VALUES ($1, $2, 1, true, true, 10, 0, 0)`,
      ["WH-PG17", "SKU-CHECK-1"]
    );
    await assert.rejects(
      pool.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE msi_stock_slots SET quantity_reserved = -3 WHERE warehouse_id = $1 AND variant_id = $2`,
          ["WH-PG17", "SKU-CHECK-1"]
        );
      })
    );
    const afterCheck = await pool.query<{ quantity_reserved: string }>(
      `SELECT quantity_reserved FROM msi_stock_slots WHERE warehouse_id = $1 AND variant_id = $2`,
      ["WH-PG17", "SKU-CHECK-1"]
    );
    assert.equal(Number(afterCheck.rows[0]?.quantity_reserved), 0);

    // 2. Concurrent FOR UPDATE SKIP LOCKED outbox claiming on 4 queued events across 2 workers
    const outboxA = new PgTransactionalOutboxService(pool);
    const outboxB = new PgTransactionalOutboxService(pool);
    const baseMs = Date.parse("2026-11-18T10:00:00.000Z");

    for (let i = 1; i <= 4; i++) {
      await outboxA.enqueue({
        eventType: "order.created",
        aggregateType: "Order",
        aggregateId: `ord-pg17-conc-${i}`,
        channelSlug: "us-retail",
        payload: { orderId: `ord-pg17-conc-${i}`, amount: BigInt(i * 1000) },
        nowIso: new Date(baseMs + i * 10).toISOString(),
      });
    }

    const [batchA, batchB] = await Promise.all([
      outboxA.claimDueBatch({
        nowIso: new Date(baseMs + 500).toISOString(),
        batchSize: 2,
      }),
      outboxB.claimDueBatch({
        nowIso: new Date(baseMs + 500).toISOString(),
        batchSize: 2,
      }),
    ]);

    const allIds = [...batchA.map((e) => e.id), ...batchB.map((e) => e.id)];
    assert.equal(allIds.length, 4);
    assert.equal(new Set(allIds).size, 4, "FOR UPDATE SKIP LOCKED must never double-claim an event");

    // 3. OutboxRelayWorker signs with HMAC-SHA256, retries, dead-letters, and replays
    const poison = await outboxA.enqueue({
      eventType: "erp.sync_invoice",
      aggregateType: "Order",
      aggregateId: "ord-pg17-poison",
      payload: { invoice: "INV-99" },
      nowIso: new Date(baseMs + 40_000).toISOString(),
    });
    const verifiedSigs: boolean[] = [];
    const worker = new OutboxRelayWorker({
      outboxService: outboxA,
      signingSecret: "whsec_pg17_live_secret",
      maxAttempts: 2,
      baseDelayMs: 1_000,
      subscribers: [
        {
          name: "pg17-orders-sink",
          eventPattern: "order.*",
          handle(env) {
            verifiedSigs.push(
              verifyOutboundOutboxSignature({
                eventId: env.event.id,
                rawPayloadJson: env.rawPayloadJson,
                signatureHeader: env.headers["super-commerce-signature"],
                signingSecret: "whsec_pg17_live_secret",
              })
            );
          },
        },
        {
          name: "pg17-erp-poison",
          eventPattern: "erp.*",
          handle() {
            throw new Error("ERP_503_DOWN");
          },
        },
      ],
    });

    const tick1 = await worker.drainBatch({ nowMs: baseMs + 45_000 });
    assert.equal(tick1.publishedCount, 4);
    assert.equal(tick1.retriedCount, 1);
    assert.equal(verifiedSigs.every(Boolean), true);

    const tick2 = await worker.drainBatch({ nowMs: baseMs + 46_500 });
    assert.equal(tick2.deadLetteredCount, 1);
    assert.equal(
      (await outboxB.requeueDeadLetters(poison.id, new Date(baseMs + 50_000).toISOString())),
      1
    );
  });

  it("executes 5-step checkout saga, LIFO compensation, multi-wave RMA refund, and Stripe webhook dedup against real PG 17", async () => {
    await resetTransactionalTables(pool);

    const wfStore = new PgWorkflowStateStore(pool);
    const inv = new PgMsiInventoryService(pool);
    const outbox = new PgTransactionalOutboxService(pool);
    const customers = new PgCustomersService(pool);

    await customers.createCustomer({
      customerId: "cust_pg17_vip",
      email: "vip@pg17.example",
      fullName: "PG17 VIP Buyer",
      defaultChannelSlug: "us-retail",
      currencyCode: "USD",
    });
    await customers.addStoreCredit({
      customerId: "cust_pg17_vip",
      amount: 2_000n,
      reason: "PG17_SEED_CREDIT",
      referenceType: "SYSTEM",
      referenceId: "seed_pg17",
    });

    await inv.upsertExternalSlots([
      {
        warehouseId: "WH-EAST",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-PG17-SAGA",
        quantityOnHand: 10,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    const storeCreditLedger: StoreCreditLedger = customers;

    let gatewayCaptured = 0n;
    let gatewayRefunded = 0n;
    const paymentGateway: PaymentGatewayStrategy = {
      async capture({ checkoutId, amount }) {
        gatewayCaptured += amount;
        return {
          transactionId: `pi_${checkoutId}`,
          provider: "stripe",
          capturedAmount: amount,
        };
      },
      async voidOrRefund({ amount }) {
        gatewayRefunded += amount;
      },
    };

    const checkoutWf = buildCompleteCheckoutWorkflow({
      inventoryService: inv,
      paymentGateway,
      outboxService: outbox,
      storeCreditLedger,
      pgPool: pool,
    });

    const rmaWf = buildProcessReturnRefundWorkflow({
      inventoryService: inv,
      paymentGateway,
      outboxService: outbox,
      storeCreditLedger,
      pgPool: pool,
    });

    // 1. Step 5 commit fault -> LIFO rollback leaves PG orders/outbox empty and restores store credit & stock
    const faultRes = await checkoutWf.execute(
      {
        checkoutId: "chk_pg17_fault",
        channelSlug: "us-retail",
        customerId: "cust_pg17_vip",
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        storeCreditToRedeem: 500n,
        paymentToken: "tok_visa_pg17",
        simulateCommitFault: true,
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [
            {
              lineId: "L1",
              variantId: "SKU-PG17-SAGA",
              quantity: 3,
              baseUnitPrice: 1_000n,
              taxRateBps: 0,
            },
          ],
        },
      },
      { idempotencyKey: "idem_pg17_fault", store: wfStore }
    );
    assert.equal(faultRes.status, "COMPENSATED");
    assert.deepEqual(faultRes.compensatedSteps, [
      "capture-payment",
      "redeem-store-credit",
      "allocate-inventory",
    ]);
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-SAGA"))?.quantityAllocated, 0);
    assert.equal(
      (await customers.getCustomer("cust_pg17_vip"))?.storeCreditBalance,
      2_000n
    );
    assert.equal(gatewayCaptured, 2_500n);
    assert.equal(gatewayRefunded, 2_500n);

    // 2. Clean 3-unit checkout with $20 order voucher -> $10.00 (1000c: 300c credit + 700c cash)
    const okRes = await checkoutWf.execute(
      {
        checkoutId: "chk_pg17_ok",
        channelSlug: "us-retail",
        customerId: "cust_pg17_vip",
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        storeCreditToRedeem: 300n,
        paymentToken: "tok_visa_pg17",
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [
            {
              lineId: "L1",
              variantId: "SKU-PG17-SAGA",
              quantity: 3,
              baseUnitPrice: 1_000n,
              taxRateBps: 0,
            },
          ],
          candidateOrderDiscounts: [
            {
              discountId: "vouch-20",
              name: "$20 Off",
              kind: "ORDER_VOUCHER",
              value: { type: "FIXED", amount: 2_000n },
            },
          ],
        },
      },
      { idempotencyKey: "idem_pg17_ok", store: wfStore }
    );
    assert.equal(okRes.status, "COMPLETED");
    const orderId = okRes.output!.orderId;
    assert.equal(okRes.output!.pricing.totalGrossAmount, 1_000n);
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-SAGA"))?.quantityAllocated, 3);

    // 3. Wave 1 partial RMA (1 RESELLABLE -> 334c) + Wave 2 (2 remaining -> 666c final reconciliation)
    const wave1 = await rmaWf.execute(
      {
        rmaId: "rma_pg17_w1",
        orderId,
        linesToReturn: [{ lineId: "L1", quantity: 1, condition: "RESELLABLE" }],
      },
      { idempotencyKey: "idem_rma_pg17_w1", store: wfStore }
    );
    assert.equal(wave1.status, "COMPLETED");
    assert.equal(wave1.output!.calculation.totalRefundGrossAmount, 334n);

    const wave2 = await rmaWf.execute(
      {
        rmaId: "rma_pg17_w2",
        orderId,
        linesToReturn: [{ lineId: "L1", quantity: 2, condition: "DAMAGED_QUARANTINE" }],
      },
      { idempotencyKey: "idem_rma_pg17_w2", store: wfStore }
    );
    assert.equal(wave2.status, "COMPLETED");
    assert.equal(wave2.output!.calculation.totalRefundGrossAmount, 666n);
    assert.equal(wave2.output!.orderPaymentStatusAfter, "REFUNDED");
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-SAGA"))?.quantityAllocated, 0);
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-SAGA"))?.quantityOnHand, 8);

    // 4. Stripe Webhook v1 HMAC verification & ON CONFLICT deduplication on real PG 17
    const webhookCheckout = await checkoutWf.execute(
      {
        checkoutId: "chk_pg17_wh",
        channelSlug: "us-retail",
        customerId: "cust_pg17_vip",
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        paymentToken: "tok_3ds_pg17",
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [
            {
              lineId: "L-WH",
              variantId: "SKU-PG17-SAGA",
              quantity: 2,
              baseUnitPrice: 1_500n,
              taxRateBps: 0,
            },
          ],
        },
      },
      { idempotencyKey: "idem_pg17_wh", store: wfStore }
    );
    assert.equal(webhookCheckout.status, "COMPLETED");
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-SAGA"))?.quantityAllocated, 2);

    const whSvc = new PgStripeWebhookService({
      pool,
      endpointSecrets: ["whsec_pg17_active"],
      inventoryService: inv,
      outboxService: outbox,
    });
    const nowSec = 1_763_400_000;
    const rawBody = JSON.stringify({
      id: "evt_pg17_fail_01",
      type: "payment_intent.payment_failed",
      created: nowSec,
      data: {
        object: {
          id: "pi_pg17_failed",
          amount: 3000,
          currency: "usd",
          metadata: {
            orderId: webhookCheckout.output!.orderId,
            checkoutId: "chk_pg17_wh",
            channelSlug: "us-retail",
          },
        },
      },
    });
    const sig = signStripeWebhookPayload({
      rawBody,
      secret: "whsec_pg17_active",
      timestampSeconds: nowSec,
    });

    const firstDelivery = await whSvc.handleRawWebhook({
      rawBody,
      signatureHeader: sig,
      nowSeconds: nowSec + 5,
    });
    assert.equal(firstDelivery.duplicate, false);
    assert.equal(firstDelivery.updatedPaymentStatus, "FAILED");
    assert.equal(firstDelivery.releasedWarehouseSlices, 1);
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-SAGA"))?.quantityAllocated, 0);

    const dupDelivery = await whSvc.handleRawWebhook({
      rawBody,
      signatureHeader: sig,
      nowSeconds: nowSec + 10,
    });
    assert.equal(dupDelivery.duplicate, true);
  });

  it("persists B2B corporate POs, EXPIRED_TTL reaping (migration 0003), and dynamic RBAC audit logs on real PG 17", async () => {
    await resetTransactionalTables(pool);

    const wfStore = new PgWorkflowStateStore(pool);
    const inv = new PgMsiInventoryService(pool);
    const outbox = new PgTransactionalOutboxService(pool);
    const b2b = new PgB2bOrganizationService({
      pool,
      inventoryService: inv,
      outboxService: outbox,
      workflowStateStore: wfStore,
    });
    await b2b.seedDefaultEnterpriseHierarchy();

    await inv.upsertExternalSlots([
      {
        warehouseId: "WH-EAST",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-PG17-B2B",
        quantityOnHand: 20,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    const baseNow = Date.parse("2026-11-18T12:00:00.000Z");
    await b2b.submitPurchaseOrder({
      idempotencyKey: "idem_pg17_b2b_exp",
      input: {
        poId: "po_pg17_exp_1",
        poNumber: "PO-PG17-01",
        companyId: "comp-kronos-b2b",
        costCenterId: "cc-hw-lab",
        buyerId: "buyer-elena",
        channelSlug: "us-b2b",
        ttlSecondsOverride: 60,
        nowMs: baseNow - 180_000,
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 825,
          lines: [
            {
              lineId: "L-B2B-PG17",
              variantId: "SKU-PG17-B2B",
              quantity: 4,
              baseUnitPrice: 75_000n,
              taxRateBps: 825,
            },
          ],
        },
      },
    });
    assert.equal((await inv.getSlot("WH-EAST", "SKU-PG17-B2B"))?.quantityReserved, 4);

    const reaper = new PgReservationTtlReaperService({
      pool,
      inventoryService: inv,
      b2bService: b2b,
      outboxService: outbox,
    });
    const sweep = await reaper.reapExpired(baseNow);
    assert.equal(sweep.stockReap.reapedReservationCount, 1);
    assert.equal(sweep.stockReap.totalUnitsReleased, 4);
    assert.equal(sweep.expiredPos[0]?.status, "EXPIRED_TTL");

    // Verify dynamic RBAC role creation & audit log persistence
    const rbac = new PgAdminAuthRbacService(pool);
    await rbac.seedInitialRolesAndUsers();
    const login = await rbac.authenticateWithPassword("admin@kronos.io", "Kronos!Admin2026");
    assert.equal(login.ok, true, "Seeded SUPER_ADMIN must authenticate against real PG 17");
    const createdRole = await rbac.createOrUpdateRole({
      roleSlug: "PG17_AUDITOR",
      displayName: "PG17 Live Auditor",
      description: "Read-only auditor created in PG 17 CI",
      permissions: ["finance:audit_webhooks"],
    });
    assert.equal(createdRole.roleSlug, "PG17_AUDITOR");
    const roles = await rbac.listRoles();
    assert.ok(roles.some((r) => r.roleSlug === "PG17_AUDITOR"));
  });

  it("executes C-end customer auth, persistent cart merge, Stripe PaymentIntent 3DS/manual-capture, and OMS Order Editing on real PostgreSQL", async () => {
    await resetTransactionalTables(pool);

    const wfStore = new PgWorkflowStateStore(pool);
    const inv = new PgMsiInventoryService(pool);
    const outbox = new PgTransactionalOutboxService(pool);
    const custCartSvc = new PgCustomerAuthAndCartService(pool);
    const piSvc = new PgStripePaymentIntentService({ pool });
    const subledger = new PgDoubleEntryLedgerService(pool);

    await inv.upsertExternalSlots([
      {
        warehouseId: "WH-PG17-OMS",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-PG17-OMS-1",
        quantityOnHand: 12,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    const guestCart = await custCartSvc.createOrGetActiveCart({
      channelSlug: "us-retail",
      guestToken: "gtok_pg17_live",
      shippingBaseAmount: 0n,
      shippingTaxRateBps: 0,
    });
    await custCartSvc.upsertCartLine({
      cartId: guestCart.cartId,
      variantId: "SKU-PG17-OMS-1",
      sku: "SKU-PG17-OMS-1",
      title: "PG17 Live DAC",
      quantity: 2,
      baseUnitPrice: 15_000n,
      taxRateBps: 1000,
    });

    const reg = await custCartSvc.registerCustomer({
      email: "lena@pg17.example",
      passwordPlain: "Lena!Pg17Password2026",
      fullName: "Lena Lindqvist",
    });
    await custCartSvc.saveAddress({
      customerId: reg.customer.customerId,
      recipientName: "Lena Lindqvist",
      line1: "42 Sveavagen",
      city: "Stockholm",
      postalCode: "11157",
      countryCode: "SE",
      isDefaultShipping: true,
    });
    const login = await custCartSvc.authenticateCustomer({
      email: "lena@pg17.example",
      passwordPlain: "Lena!Pg17Password2026",
      guestCartId: guestCart.cartId,
    });
    assert.equal(login.ok, true);
    assert.equal(login.mergedCart?.pricing.totalGrossAmount, 33_000n);

    // Manual-capture PaymentIntent -> capture -> checkout -> OMS Order Edit down by 1 unit
    const piManual = await piSvc.createPaymentIntent({
      idempotencyKey: "pg17-pi-manual-1",
      checkoutId: "chk_pg17_oms_1",
      customerId: reg.customer.customerId,
      channelSlug: "us-retail",
      currencyCode: "USD",
      amount: 33_000n,
      captureMethod: "manual",
      paymentMethodToken: "pm_card_visa_manual",
      confirmImmediately: true,
    });
    assert.equal(piManual.status, "requires_capture");

    const checkoutWf = buildCompleteCheckoutWorkflow({
      inventoryService: inv,
      paymentGateway: piSvc.asPaymentGatewayStrategy(),
      outboxService: outbox,
      pgPool: pool,
    });
    const chk = await checkoutWf.execute(
      {
        checkoutId: "chk_pg17_oms_1",
        channelSlug: "us-retail",
        customerId: reg.customer.customerId,
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        paymentToken: piManual.paymentIntentId,
        expectedTotalGrossAmount: 33_000n,
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [
            {
              lineId: "L-OMS-1",
              variantId: "SKU-PG17-OMS-1",
              quantity: 2,
              baseUnitPrice: 15_000n,
              taxRateBps: 1000,
            },
          ],
        },
      },
      { idempotencyKey: "idem_pg17_oms_chk_1", store: wfStore }
    );
    assert.equal(chk.status, "COMPLETED");
    const orderId = chk.output!.orderId;

    const editWf = buildEditOrderWorkflow({
      pgPool: pool,
      inventoryService: inv,
      paymentGateway: piSvc.asPaymentGatewayStrategy(),
      outboxService: outbox,
    });
    const edited = await editWf.execute(
      {
        editId: "oe_pg17_live_1",
        orderId,
        editedBy: "admin@kronos.io",
        reason: "Reduce quantity from 2 to 1 prior to warehouse pick",
        lineMutations: [{ lineId: "L-OMS-1", quantity: 1 }],
      },
      { idempotencyKey: "idem_pg17_oms_edit_1", store: wfStore }
    );
    assert.equal(edited.status, "COMPLETED");
    assert.equal(edited.output!.deltaGrossAmount, -16_500n);
    assert.equal(edited.output!.settlementKind, "PARTIAL_REFUND");
    assert.equal((await inv.getSlot("WH-PG17-OMS", "SKU-PG17-OMS-1"))?.quantityAllocated, 1);

    const edits = await listOrderEditsFromPg(pool, { orderId });
    assert.equal(edits.length, 1);

    const tb = await subledger.getTrialBalance("USD");
    assert.equal(tb.isBalanced, true);
    assert.equal(tb.grandTotalDebits, 49_500n);
    assert.equal(tb.grandTotalCredits, 49_500n);
  });

  it("executes Global Multi-Site B2C suite (CJK search, shipping/tax, 20-way concurrent per-customer voucher cap, partial fulfillment, carrier webhook, FX, loyalty & GDPR) on real PostgreSQL", async () => {
    await resetTransactionalTables(pool);
    await pool.query(`
      TRUNCATE TABLE
        voucher_redemptions,
        vouchers,
        shipping_methods,
        tax_rates,
        fx_exchange_rates,
        carrier_tracking_events,
        loyalty_ledger_entries,
        loyalty_accounts,
        gift_card_ledger_entries,
        gift_cards,
        subscription_billing_cycles,
        customer_subscriptions,
        product_reviews,
        customer_wishlists,
        abandoned_cart_reminders
      RESTART IDENTITY CASCADE
    `);

    const wfStore = new PgWorkflowStateStore(pool);
    const inv = new PgMsiInventoryService(pool);
    const outbox = new PgTransactionalOutboxService(pool);
    const ordersRepo = new PgOrdersRepository(pool);
    const customers = new PgCustomersService(pool);
    const discounts = new PgDiscountsAndVouchersService(pool);
    const taxonomy = new PgCatalogTaxonomyI18nService(pool);
    const catalogAdmin = new PgCatalogAdminService(pool, taxonomy);
    const shipTax = new PgShippingAndTaxService(pool);
    const fx = new PgFxRateService(pool);
    const giftCards = new PgGiftCardService({ pool, outbox });
    const loyalty = new PgLoyaltyProgramService({ pool, customersService: customers, outbox });
    const ledgerLive = new PgDoubleEntryLedgerService(pool);
    const subsLive = new PgSubscriptionService({
      pool,
      paymentGateway: {
        async capture(p) {
          return { transactionId: `pi_sub_live_${p.checkoutId}`, provider: "stripe", capturedAmount: p.amount };
        },
        async voidOrRefund() {},
      },
      ordersRepo,
      ledger: ledgerLive,
      loyaltyService: loyalty,
      outbox,
    });
    const growth = new PgB2cGrowthAndComplianceService({ pool, outbox });
    const carrierSecret = "whsec_pg_live_carrier_32bytes_ok";
    const carrier = new PgCarrierTrackingService({
      pool,
      endpointSecrets: [carrierSecret],
      outbox,
    });

    // 1. Seed channel + product via PgCatalogAdminService + zh-CN translation -> real PG CJK search
    await pool.query(
      `INSERT INTO channels (slug, name, currency_code, default_country, tax_inclusion_mode)
       VALUES ('us-retail', 'US Retail', 'USD', 'US', 'TAX_EXCLUSIVE')
       ON CONFLICT (slug) DO NOTHING`
    );
    const sku = `SKU-LIVE-CJK-${Date.now()}`;
    const slug = `live-cjk-kb-${Date.now()}`;
    await inv.upsertExternalSlots([
      {
        warehouseId: "WH-PG-A",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: sku,
        quantityOnHand: 2,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
      {
        warehouseId: "WH-PG-B",
        priorityRank: 2,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: sku,
        quantityOnHand: 5,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);
    const prod = await catalogAdmin.upsertProduct({
      slug,
      name: "Live CJK Mechanical Keyboard",
      taxClassSlug: "STANDARD",
      variant: { sku, name: "Obsidian", weightGrams: 1_100 },
      channelListing: {
        channelSlug: "us-retail",
        priceAmount: 20_000n,
        costAmount: 8_000n,
        isPublished: true,
      },
    });
    await taxonomy.upsertTranslation({
      entityType: "PRODUCT",
      entityId: prod.productId,
      locale: "zh-CN",
      fields: { name: "实时客制化机械键盘" },
    });
    const cjkSearch = await queryCatalogMultilingualPg(pool, {
      channelSlug: "us-retail",
      locale: "zh-CN",
      queryText: "客制化机械键盘",
    });
    assert.ok(cjkSearch.hits.some((h) => h.projection.productSlug === slug));

    // 2. Real PostgreSQL 20-way concurrent race for perCustomerLimit = 1 voucher!
    await discounts.upsertVoucher({
      code: "PG_LIVE_ONCE",
      discountType: "PERCENTAGE",
      discountValue: 1_000n,
      usageLimit: 50,
      perCustomerLimit: 1,
      isActive: true,
    });
    const race = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        discounts.consumeVoucherUsage("PG_LIVE_ONCE", undefined, {
          checkoutId: `pg_live_race_${i}`,
          customerId: "cust_pg_race_1",
        })
      )
    );
    assert.equal(race.filter(Boolean).length, 1);
    assert.equal(race.filter((x) => !x).length, 19);

    // 3. Shipping & Tax table rules + multi-parcel partial fulfillment + carrier delivery webhook
    await shipTax.upsertShippingMethod({
      channelSlug: "us-retail",
      code: "live-ground",
      carrier: "UPS",
      serviceName: "Ground",
      countries: ["US"],
      pricingType: "FLAT",
      baseAmountMinor: 999n,
      freeShippingMinOrderMinor: 15_000n,
    });
    const quotedShip = await shipTax.quoteRates({
      channelSlug: "us-retail",
      currencyCode: "USD",
      destinationCountry: "US",
      totalWeightGrams: 1_100,
      subtotalNetAmount: 20_000n,
    });
    assert.equal(quotedShip[0]?.amountMinor, 0n);

    const authCart = new PgCustomerAuthAndCartService(pool);
    const reg = await authCart.registerCustomer({
      email: "pg-live-b2c@example.test",
      passwordPlain: "StrongLivePass6!",
      fullName: "Live B2C Shopper",
    });

    const checkoutWf = buildCompleteCheckoutWorkflow({
      inventoryService: inv,
      paymentGateway: {
        async capture(p) {
          return { transactionId: `pi_${p.checkoutId}`, provider: "stripe", capturedAmount: p.amount };
        },
        async voidOrRefund() {},
      },
      outboxService: outbox,
      pgPool: pool,
    });
    const chk = await checkoutWf.execute(
      {
        checkoutId: "chk_pg_live_split_1",
        channelSlug: "us-retail",
        customerId: reg.customer.customerId,
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "PRIORITIZE_RANK_ORDER",
        paymentToken: "tok_live",
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 0n,
          shippingTaxRateBps: 0,
          lines: [
            { lineId: "L-1", variantId: sku, quantity: 3, baseUnitPrice: 20_000n, taxRateBps: 0 },
          ],
        },
      },
      { idempotencyKey: "idem_pg_live_split_1", store: wfStore }
    );
    assert.equal(chk.status, "COMPLETED");
    const orderId = chk.output!.orderId;

    const fulfillWf = buildFulfillmentDispatchWorkflow({
      inventoryService: inv,
      outboxService: outbox,
      ordersRepository: ordersRepo,
      pgPool: pool,
    });
    const p1 = await fulfillWf.execute(
      {
        orderId,
        warehouseId: "WH-PG-A",
        carrier: "UPS",
        trackingNumber: "1ZPGLIVE001",
        trackingUrl: "https://track.ups.example/1ZPGLIVE001",
      },
      { idempotencyKey: "idem_pg_live_p1", store: wfStore }
    );
    assert.equal(p1.status, "COMPLETED");
    assert.equal(p1.output?.orderFulfillmentStatusAfter, "PARTIALLY_FULFILLED");

    const delivBody = JSON.stringify({
      eventId: "evt_pg_live_delivered_1",
      carrier: "UPS",
      trackingNumber: "1ZPGLIVE001",
      deliveryStatus: "DELIVERED",
      location: "Seattle, WA",
    });
    const whRes = await carrier.handleRawWebhook({
      rawBody: delivBody,
      signatureHeader: signCarrierWebhookPayload({ rawBody: delivBody, secret: carrierSecret }),
    });
    assert.equal(whRes.matchedFulfillmentId, p1.output?.fulfillmentId);

    // 4. FX conversion + Loyalty VIP redemption + Verified Review + BI Metrics + GDPR Anonymization on real PG
    await fx.upsertRate({ baseCurrency: "USD", quoteCurrency: "JPY", rateMicros: 150_000_000n });
    const fxConv = await fx.convertAmount({ amountMinor: 60_000n, fromCurrency: "USD", toCurrency: "JPY" });
    assert.equal(fxConv.convertedAmountMinor, 90_000n);

    const earned = await loyalty.earnPoints({
      customerId: reg.customer.customerId,
      basePoints: 3_000n,
      reason: "Live PG order earn",
      idempotencyKey: "pg_live_loy_1",
    });
    assert.equal(earned.account.tier, "SILVER");
    const redeemed = await loyalty.redeemPointsToStoreCredit({
      customerId: reg.customer.customerId,
      pointsToRedeem: 1_000n,
      idempotencyKey: "pg_live_loy_redeem_1",
    });
    assert.equal(redeemed.newStoreCreditBalanceMinor, 1_000n);

    // 4b. Real PostgreSQL 20-way concurrent Gift Card redemption race (SELECT ... FOR UPDATE)
    const liveCard = await giftCards.issueGiftCard({
      currencyCode: "USD",
      initialBalanceMinor: 3_000n,
      issuedToEmail: "gc.race@example.test",
    });
    const gcRace = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        giftCards.redeem({
          code: liveCard.code,
          amountMinor: 1_000n,
          currencyCode: "USD",
          idempotencyKey: `pg_live_gc_race_${i}`,
        })
      )
    );
    assert.equal(gcRace.filter((r) => r.status === "fulfilled").length, 3);
    assert.equal(gcRace.filter((r) => r.status === "rejected").length, 17);
    const gcAfterRace = await giftCards.checkBalance(liveCard.code);
    assert.equal(gcAfterRace.currentBalanceMinor, 0n);

    // 4c. Real PostgreSQL idempotent loyalty clawback on RMA/refund
    const cbRes = await loyalty.clawbackPoints({
      customerId: reg.customer.customerId,
      pointsToClawback: 500n,
      reason: "Live PG partial refund clawback",
      idempotencyKey: "pg_live_loy_cb_1",
    });
    assert.equal(cbRes.clawedBackPoints, 500n);
    assert.equal(cbRes.account.pointsBalance, 1_500n);

    // 4d. Real PostgreSQL recurring subscription auto-renewal (FOR UPDATE SKIP LOCKED)
    const liveSub = await subsLive.createSubscription({
      customerId: reg.customer.customerId,
      channelSlug: "us-retail",
      currencyCode: "USD",
      variantId: sku,
      sku,
      productTitle: "Live Recurring Switch Pack",
      quantity: 1,
      unitPriceMinor: 10_000n,
      discountBps: 1_000,
      intervalUnit: "MONTH",
      intervalCount: 1,
      firstBillingAt: "2026-12-01T00:00:00.000Z",
    });
    assert.equal(liveSub.cycleGrossMinor, 9_000n);
    const subSweep = await subsLive.processDueRenewals({
      nowMs: Date.parse("2026-12-02T00:00:00.000Z"),
    });
    assert.equal(subSweep.renewedCount, 1);
    const subCycles = await subsLive.listBillingCycles({ subscriptionId: liveSub.subscriptionId });
    assert.equal(subCycles.length, 1);
    assert.equal(subCycles[0]!.status, "SUCCEEDED");

    const rev = await growth.submitReview({
      customerId: reg.customer.customerId,
      productId: prod.productId,
      rating: 5,
      title: "Verified PG16 review",
      body: "Runs like butter on real PostgreSQL",
    });
    assert.equal(rev.isVerifiedPurchase, true);

    const bi = await growth.getB2cBusinessMetrics({ channelSlug: "us-retail" });
    assert.equal(bi.orderCount, 2);
    assert.equal(bi.gmvGrossMinor, 69_000n);

    const invoicesSvc = new PgInvoicesService({ pool, outbox, defaultSellerName: "Kronos Flagship" });
    const invOrdRes = await pool.query<{ id: string }>(
      `SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [reg.customer.customerId]
    );
    // Customer Segments + Exclusivity-Group Promotion Targeting (v0.19.0)
    const segSvc = new PgCustomerSegmentsService(pool);
    const diamondSeg = await segSvc.upsertSegment({
      slug: "vip-diamond",
      name: "VIP Diamond",
      description: "Curated Diamond tier for non-stacking 30% promotions",
      kind: "MANUAL",
    });
    const goldSeg = await segSvc.upsertSegment({
      slug: "vip-gold",
      name: "VIP Gold",
      kind: "MANUAL",
    });
    await segSvc.addMembers({
      groupId: diamondSeg.groupId,
      customerIds: [reg.customer.customerId],
      addedBy: "pg-live@local.test",
    });
    await segSvc.addMembers({
      groupId: goldSeg.groupId,
      customerIds: [reg.customer.customerId],
      addedBy: "pg-live@local.test",
    });
    const effSlugs = await segSvc.resolveEffectiveSegmentSlugs(reg.customer.customerId);
    assert.ok(effSlugs.includes("vip-diamond"));
    assert.ok(effSlugs.includes("vip-gold"));
    assert.ok(effSlugs.includes("loyalty-silver"));

    await discounts.upsertPromotion({
      id: "promo_live_vip_gold_10",
      name: "Gold 10% Off",
      type: "ORDER",
      discountType: "PERCENTAGE",
      discountValue: 1_000n,
      channelSlugs: ["us-retail"],
      eligibleGroupSlugs: ["vip-gold"],
      exclusivityGroup: "pg-live-vip-tier-discount",
      priority: 10,
      isActive: true,
    });
    await discounts.upsertPromotion({
      id: "promo_live_vip_diamond_30",
      name: "Diamond 30% Off",
      type: "ORDER",
      discountType: "PERCENTAGE",
      discountValue: 3_000n,
      channelSlugs: ["us-retail"],
      eligibleGroupSlugs: ["vip-diamond"],
      exclusivityGroup: "pg-live-vip-tier-discount",
      priority: 10,
      isActive: true,
    });
    const guestPromos = await discounts.listActivePromotionsForChannel(
      "us-retail",
      new Date().toISOString(),
      undefined,
      { customerGroupSlugs: [] }
    );
    assert.equal(
      guestPromos.some((p) => p.exclusivityGroup === "pg-live-vip-tier-discount"),
      false
    );
    const memberPromos = await discounts.listActivePromotionsForChannel(
      "us-retail",
      new Date().toISOString(),
      undefined,
      { customerGroupSlugs: effSlugs }
    );
    const vipWinners = memberPromos.filter((p) => p.exclusivityGroup === "pg-live-vip-tier-discount");
    assert.equal(vipWinners.length, 1, "Exclusivity group must prevent Gold 10% + Diamond 30% stacking");
    assert.equal(vipWinners[0]!.id, "promo_live_vip_diamond_30");

    await discounts.upsertVoucher({
      code: "DIAMONDONLY",
      discountType: "FIXED",
      discountValue: 500n,
      eligibleGroupSlugs: ["vip-diamond"],
      isActive: true,
    });
    const deniedVoucher = await discounts.resolveActiveVoucherForCart({
      code: "DIAMONDONLY",
      channelSlug: "us-retail",
      subtotalNetAmount: 10_000n,
      customerGroupSlugs: ["vip-gold"],
    });
    assert.equal(deniedVoucher.valid, false);
    assert.equal(deniedVoucher.reason, "CUSTOMER_GROUP_NOT_ELIGIBLE");
    const allowedVoucher = await discounts.resolveActiveVoucherForCart({
      code: "DIAMONDONLY",
      channelSlug: "us-retail",
      subtotalNetAmount: 10_000n,
      customerGroupSlugs: effSlugs,
    });
    assert.equal(allowedVoucher.valid, true);

    await pool.query(`DELETE FROM customer_group_members WHERE group_id IN ($1, $2)`, [diamondSeg.groupId, goldSeg.groupId]).catch(() => {});
    await pool.query(`DELETE FROM customer_groups WHERE group_id IN ($1, $2)`, [diamondSeg.groupId, goldSeg.groupId]).catch(() => {});
    await pool.query(`DELETE FROM promotions WHERE id IN ('promo_live_vip_gold_10', 'promo_live_vip_diamond_30')`).catch(() => {});
    await pool.query(`DELETE FROM vouchers WHERE code = 'DIAMONDONLY'`).catch(() => {});

    const issuedInv = await invoicesSvc.issueInvoice({
      orderId: invOrdRes.rows[0]!.id,
      issuedBy: "pg-live@local.test",
      note: "Net 30 corporate terms",
    });
    assert.match(issuedInv.invoiceNumber, /^INV-US-RETAIL-\d{4}-\d{6}$/);
    assert.equal(issuedInv.status, "ISSUED");
    assert.equal(issuedInv.recipientEmail, "pg-live-b2c@example.test");
    const printHtml = renderInvoicePrintHtml(issuedInv);
    assert.match(printHtml, /Tax Invoice/);
    assert.match(printHtml, new RegExp(issuedInv.invoiceNumber));
    assert.equal(printHtml.includes("—"), false);
    assert.equal(printHtml.includes("–"), false);

    await assert.rejects(
      () =>
        invoicesSvc.issueCreditNote({
          orderId: issuedInv.orderId,
          parentInvoiceId: issuedInv.invoiceId,
          amountGrossMinor: issuedInv.totalGrossAmount + 1n,
          reason: "Over-credit attempt",
          issuedBy: "pg-live@local.test",
        }),
      /exceed/
    );
    const issuedCn = await invoicesSvc.issueCreditNote({
      orderId: issuedInv.orderId,
      parentInvoiceId: issuedInv.invoiceId,
      amountGrossMinor: 1_000n,
      reason: "Partial goodwill refund",
      issuedBy: "pg-live@local.test",
    });
    assert.match(issuedCn.invoiceNumber, /^CN-US-RETAIL-\d{4}-\d{6}$/);
    assert.equal(issuedCn.parentInvoiceId, issuedInv.invoiceId);
    const voidedInv = await invoicesSvc.voidInvoice({
      invoiceId: issuedInv.invoiceId,
      reason: "Duplicate draft",
      voidedBy: "pg-live@local.test",
    });
    assert.equal(voidedInv.status, "VOIDED");

    const gdprExport = await growth.exportCustomerData(reg.customer.customerId);
    assert.equal(gdprExport.customer.customerId, reg.customer.customerId);
    assert.equal(gdprExport.customer.email, "pg-live-b2c@example.test");
    assert.equal(gdprExport.customer.storeCreditBalance, 1_000n);
    assert.equal(gdprExport.orders.length, 2);
    assert.equal(gdprExport.reviews.length, 1);

    const anon = await growth.anonymizeCustomerAccount({
      customerId: reg.customer.customerId,
      reason: "Live PG GDPR verification",
    });
    assert.equal(anon.scrubbedOrdersCount, 2);
    assert.equal(await authCart.isCustomerSessionActive(reg.customer.customerId, 1), false);

    // Clean up ephemeral catalog/inventory fixtures so repeated pg-live runs keep storefront clean.
    await pool.query(`DELETE FROM catalog_channel_projections WHERE product_slug = $1`, [slug]).catch(() => {});
    await pool.query(`DELETE FROM products WHERE id = $1`, [prod.productId]).catch(() => {});
    await pool.query(`DELETE FROM msi_stock_slots WHERE variant_id = $1`, [sku]).catch(() => {});
    await pool.query(`DELETE FROM gift_cards WHERE code = $1`, [liveCard.code]).catch(() => {});
  });
});
