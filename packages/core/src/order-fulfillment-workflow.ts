/**
 * `order-fulfillment-workflow` - Multi-Step Sagas for Fulfillment Dispatch and Order Cancellation.
 *
 * Guarantees:
 * 1. Fulfillment Dispatch:
 *    - Validates order exists and fulfillment_status is UNFULFILLED or PARTIALLY_FULFILLED
 *    - Atomically decrements MSI allocated and onHand stock in PostgreSQL / memory
 *    - Records dispatch in `order_fulfillments` and `order_fulfillment_lines`
 *    - Updates `orders.fulfillment_status = 'FULFILLED'`
 *    - Enqueues `fulfillment.dispatched.v1` and `fulfillment.3pl_dispatch_manifest` transactional outbox events
 *
 * 2. Pre-fulfillment Cancellation:
 *    - Validates order exists and fulfillment_status is UNFULFILLED (rejects fulfilled orders)
 *    - Atomically releases MSI allocated stock back to available pool
 *    - Voids or refunds payment gateway authorization/capture and restores store credit
 *    - Updates `orders.fulfillment_status = 'CANCELLED'`, `cancelled_at = now()`, `cancel_reason = reason`
 *    - Enqueues `order.cancelled.v1` and `inventory.stock_released.v1` transactional outbox events
 */

import { randomUUID } from "node:crypto";
import {
  deserializeWithBigInt,
  serializeWithBigInt,
  type PgPoolLike,
} from "@super-ecommerce/db";
import { createStep, createWorkflow } from "@super-ecommerce/workflow";
import type { MinorUnits } from "@super-ecommerce/kernel";
import type {
  MsiInventoryServiceLike,
  ShipmentSlice,
} from "./inventory-service.ts";
import type { OutboxStoreLike } from "./outbox-service.ts";
import type {
  OrderRecord,
  PaymentGatewayStrategy,
  StoreCreditLedger,
} from "./complete-checkout-workflow.ts";
import type { PgOrdersRepository } from "./orders-repository.ts";
import {
  computeOrderLoyaltyBasePoints,
  type PgLoyaltyProgramService,
} from "./fx-carrier-loyalty.ts";
import type { PgGiftCardService } from "./gift-cards.ts";

export interface DispatchFulfillmentLineRequest {
  readonly lineId: string;
  readonly quantity: number;
  readonly warehouseId?: string;
}

export interface DispatchFulfillmentInput {
  readonly orderId: string;
  readonly fulfillmentId?: string;
  readonly warehouseId?: string;
  readonly lines?: readonly DispatchFulfillmentLineRequest[];
  readonly trackingNumber?: string;
  readonly trackingUrl?: string;
  readonly carrier?: string;
  readonly createdBy?: string;
  readonly simulateFulfillmentFault?: boolean;
}

export interface OrderFulfillmentLineRecord {
  readonly id: string;
  readonly fulfillmentId: string;
  readonly orderId: string;
  readonly lineId: string;
  readonly variantId: string;
  readonly sku: string;
  readonly warehouseId: string;
  readonly quantity: number;
}

export type FulfillmentDeliveryStatus = "SHIPPED" | "IN_TRANSIT" | "DELIVERED";

export interface OrderFulfillmentRecord {
  readonly fulfillmentId: string;
  readonly orderId: string;
  readonly warehouseId: string;
  readonly trackingNumber?: string;
  readonly trackingUrl?: string;
  readonly deliveryStatus?: FulfillmentDeliveryStatus;
  readonly carrier?: string;
  readonly status: "FULFILLED";
  readonly orderFulfillmentStatusAfter?: "PARTIALLY_FULFILLED" | "FULFILLED";
  readonly lines: readonly OrderFulfillmentLineRecord[];
  readonly createdBy: string;
  readonly shippedAt?: string;
  readonly deliveredAt?: string;
  readonly createdAt: string;
}

export interface FulfillmentWorkflowDeps {
  readonly inventoryService: MsiInventoryServiceLike;
  readonly outboxService: OutboxStoreLike;
  readonly ordersRepository?: PgOrdersRepository;
  readonly pgPool?: PgPoolLike;
  readonly orderStore?: Map<string, OrderRecord>;
  readonly fulfillmentStore?: Map<string, OrderFulfillmentRecord[]>;
}

export interface CancelOrderInput {
  readonly orderId: string;
  readonly reason?: string;
  readonly cancelledBy?: string;
  readonly simulateCancelFault?: boolean;
}

export interface CancelOrderResult {
  readonly orderId: string;
  readonly status: "CANCELLED";
  readonly cancelledAt: string;
  readonly cancelReason: string;
  readonly releasedStockUnits: number;
  readonly paymentVoidedAmount: MinorUnits;
  readonly storeCreditRestoredAmount: MinorUnits;
}

export interface CancelOrderWorkflowDeps {
  readonly inventoryService: MsiInventoryServiceLike;
  readonly paymentGateway: PaymentGatewayStrategy;
  readonly outboxService: OutboxStoreLike;
  readonly storeCreditLedger?: StoreCreditLedger;
  readonly ordersRepository?: PgOrdersRepository;
  readonly pgPool?: PgPoolLike;
  readonly orderStore?: Map<string, OrderRecord>;
  readonly loyaltyService?: PgLoyaltyProgramService;
  readonly giftCardService?: PgGiftCardService;
}

async function loadOrder(
  orderId: string,
  deps: { pgPool?: PgPoolLike; orderStore?: Map<string, OrderRecord> }
): Promise<OrderRecord | null> {
  if (deps.pgPool) {
    const res = await deps.pgPool.query<{
      id: string;
      fulfillment_status: string | null;
      payment_status: OrderRecord["paymentStatus"];
      payload_json: string | null;
    }>(
      `SELECT id, fulfillment_status, payment_status, payload_json
       FROM orders
       WHERE id = $1`,
      [orderId]
    );
    const row = res.rows[0];
    if (row?.payload_json) {
      const parsed = deserializeWithBigInt<OrderRecord>(row.payload_json);
      return {
        ...parsed,
        orderId: parsed.orderId ?? row.id,
        paymentStatus: row.payment_status ?? parsed.paymentStatus,
        fulfillmentStatus:
          (row.fulfillment_status as OrderRecord["fulfillmentStatus"]) ??
          parsed.fulfillmentStatus ??
          "UNFULFILLED",
      };
    }
  }

  const mem = deps.orderStore?.get(orderId);
  return mem ? { ...mem } : null;
}

async function loadAlreadyDispatchedBySlice(
  orderId: string,
  deps: FulfillmentWorkflowDeps
): Promise<Map<string, number>> {
  const dispatched = new Map<string, number>();

  if (deps.pgPool) {
    const activeFulfillmentsRes = await deps.pgPool.query<{ fulfillment_id: string }>(
      `SELECT fulfillment_id
       FROM order_fulfillments
       WHERE order_id = $1 AND status = 'FULFILLED'`,
      [orderId]
    );
    if (activeFulfillmentsRes.rows.length > 0) {
      const activeIds = new Set(activeFulfillmentsRes.rows.map((r) => r.fulfillment_id));
      const linesRes = await deps.pgPool.query<{
        fulfillment_id: string;
        warehouse_id: string;
        line_id: string;
        quantity: string | number;
      }>(
        `SELECT fulfillment_id, warehouse_id, line_id, quantity
         FROM order_fulfillment_lines
         WHERE order_id = $1`,
        [orderId]
      );
      for (const fl of linesRes.rows) {
        if (!activeIds.has(fl.fulfillment_id)) continue;
        const key = `${fl.warehouse_id}::${fl.line_id}`;
        dispatched.set(key, (dispatched.get(key) ?? 0) + Number(fl.quantity));
      }
    }

    // Subtract any unfulfilled units already cancelled/released via pre-fulfillment RMA
    const rmaRes = await deps.pgPool.query<{ payload_json: string }>(
      `SELECT payload_json FROM order_returns WHERE order_id = $1`,
      [orderId]
    );
    for (const r of rmaRes.rows) {
      const parsed = deserializeWithBigInt<{
        restockedSlices?: readonly {
          warehouseId: string;
          lineId: string;
          quantityReturned: number;
          wasFulfilled?: boolean;
        }[];
      }>(r.payload_json);
      for (const s of parsed.restockedSlices ?? []) {
        if (s.wasFulfilled) continue;
        const key = `${s.warehouseId}::${s.lineId}`;
        dispatched.set(key, (dispatched.get(key) ?? 0) + Number(s.quantityReturned));
      }
    }
  } else if (deps.fulfillmentStore) {
    for (const f of deps.fulfillmentStore.get(orderId) ?? []) {
      if (f.status !== "FULFILLED") continue;
      for (const fl of f.lines) {
        const key = `${fl.warehouseId}::${fl.lineId}`;
        dispatched.set(key, (dispatched.get(key) ?? 0) + fl.quantity);
      }
    }
  }

  return dispatched;
}

interface VerifiedFulfillmentPlan {
  readonly order: OrderRecord;
  readonly slicesToDispatch: readonly ShipmentSlice[];
  readonly nextOrderFulfillmentStatus: "PARTIALLY_FULFILLED" | "FULFILLED";
  readonly remainingUnitsAfter: number;
}

export function buildFulfillmentDispatchWorkflow(deps: FulfillmentWorkflowDeps) {
  const verifyOrderFulfillableStep = createStep({
    name: "verify-order-fulfillable",
    invoke: async (input: DispatchFulfillmentInput): Promise<VerifiedFulfillmentPlan> => {
      const order = await loadOrder(input.orderId, deps);
      if (!order) {
        throw new Error(`Order '${input.orderId}' not found for fulfillment dispatch`);
      }

      if (order.fulfillmentStatus === "FULFILLED") {
        throw new Error(`Order '${input.orderId}' is already fulfilled`);
      }

      if (order.fulfillmentStatus === "CANCELLED") {
        throw new Error(`Cannot fulfill cancelled order '${input.orderId}'`);
      }

      if (!order.shipments || order.shipments.length === 0) {
        throw new Error(`Order '${input.orderId}' has no warehouse stock allocations to fulfill`);
      }

      const alreadyDispatched = await loadAlreadyDispatchedBySlice(input.orderId, deps);
      const remainingPool: {
        warehouseId: string;
        lineId: string;
        variantId: string;
        remaining: number;
      }[] = [];

      for (const ship of order.shipments) {
        const key = `${ship.warehouseId}::${ship.lineId}`;
        const prev = alreadyDispatched.get(key) ?? 0;
        const rem = Math.max(0, ship.quantityAllocated - prev);
        if (rem > 0) {
          remainingPool.push({
            warehouseId: ship.warehouseId,
            lineId: ship.lineId,
            variantId: ship.variantId,
            remaining: rem,
          });
        }
      }

      const totalRemainingBefore = remainingPool.reduce((sum, s) => sum + s.remaining, 0);
      if (totalRemainingBefore === 0) {
        throw new Error(`Order '${input.orderId}' has no remaining unfulfilled units`);
      }

      const targetWarehouse = input.warehouseId?.trim() || undefined;
      let slicesToDispatch: ShipmentSlice[] = [];

      if (input.lines && input.lines.length > 0) {
        const dispatchedAcc = new Map<string, ShipmentSlice>();
        for (const reqLine of input.lines) {
          const lineId = reqLine.lineId?.trim();
          const qty = reqLine.quantity;
          if (!lineId || !Number.isSafeInteger(qty) || qty < 1) {
            throw new Error(
              `Invalid fulfillment line request: lineId and positive integer quantity are required`
            );
          }
          const effectiveWarehouse = reqLine.warehouseId?.trim() || targetWarehouse;
          const matching = remainingPool.filter(
            (slot) =>
              slot.lineId === lineId &&
              slot.remaining > 0 &&
              (!effectiveWarehouse || slot.warehouseId === effectiveWarehouse)
          );
          const available = matching.reduce((sum, s) => sum + s.remaining, 0);
          if (qty > available) {
            throw new Error(
              `Requested fulfillment quantity ${qty} exceeds remaining unfulfilled quantity ${available} for line '${lineId}'${effectiveWarehouse ? ` in warehouse '${effectiveWarehouse}'` : ""}`
            );
          }
          let toTake = qty;
          for (const slot of matching) {
            if (toTake <= 0) break;
            const take = Math.min(toTake, slot.remaining);
            slot.remaining -= take;
            toTake -= take;
            const accKey = `${slot.warehouseId}::${slot.lineId}`;
            const existing = dispatchedAcc.get(accKey);
            dispatchedAcc.set(accKey, {
              warehouseId: slot.warehouseId,
              lineId: slot.lineId,
              variantId: slot.variantId,
              quantityAllocated: (existing?.quantityAllocated ?? 0) + take,
            });
          }
        }
        slicesToDispatch = Array.from(dispatchedAcc.values());
      } else if (targetWarehouse) {
        const matching = remainingPool.filter(
          (slot) => slot.warehouseId === targetWarehouse && slot.remaining > 0
        );
        if (matching.length === 0) {
          throw new Error(
            `No remaining unfulfilled allocations found for order '${input.orderId}' in warehouse '${targetWarehouse}'`
          );
        }
        slicesToDispatch = matching.map((slot) => ({
          warehouseId: slot.warehouseId,
          lineId: slot.lineId,
          variantId: slot.variantId,
          quantityAllocated: slot.remaining,
        }));
      } else {
        // Default backward-compatible behavior: dispatch all remaining unfulfilled slices.
        slicesToDispatch = remainingPool.map((slot) => ({
          warehouseId: slot.warehouseId,
          lineId: slot.lineId,
          variantId: slot.variantId,
          quantityAllocated: slot.remaining,
        }));
      }

      const totalDispatchedNow = slicesToDispatch.reduce(
        (sum, s) => sum + s.quantityAllocated,
        0
      );
      if (totalDispatchedNow <= 0) {
        throw new Error(`Fulfillment dispatch must include at least one unit`);
      }
      const remainingUnitsAfter = Math.max(0, totalRemainingBefore - totalDispatchedNow);
      const nextOrderFulfillmentStatus =
        remainingUnitsAfter === 0 ? "FULFILLED" : "PARTIALLY_FULFILLED";

      return {
        order,
        slicesToDispatch,
        nextOrderFulfillmentStatus,
        remainingUnitsAfter,
      };
    },
  });

  const deductMsiStockStep = createStep({
    name: "deduct-msi-stock",
    invoke: async (params: {
      slicesToDispatch: readonly ShipmentSlice[];
    }): Promise<{ deductedSlices: readonly ShipmentSlice[] }> => {
      await deps.inventoryService.deductAllocatedStock(params.slicesToDispatch);
      return { deductedSlices: params.slicesToDispatch };
    },
    compensate: async (output) => {
      await deps.inventoryService.revertDeductAllocatedStock(output.deductedSlices);
    },
  });

  const commitFulfillmentAndOutboxStep = createStep({
    name: "commit-fulfillment-and-outbox",
    invoke: async (params: {
      input: DispatchFulfillmentInput;
      order: OrderRecord;
      deductedSlices: readonly ShipmentSlice[];
      nextOrderFulfillmentStatus: "PARTIALLY_FULFILLED" | "FULFILLED";
      remainingUnitsAfter: number;
    }): Promise<OrderFulfillmentRecord> => {
      if (params.input.simulateFulfillmentFault) {
        throw new Error("FULFILLMENT_COMMIT_FAULT_SIMULATION");
      }

      const fulfillmentId = params.input.fulfillmentId ?? `ful_${randomUUID()}`;
      const nowIso = new Date().toISOString();
      const primaryWarehouse =
        params.input.warehouseId?.trim() || params.deductedSlices[0]?.warehouseId || "wh_main";
      const carrier = params.input.carrier ?? "DHL Express";
      const trackingNumber =
        params.input.trackingNumber ?? `TRACK-${randomUUID().slice(0, 8).toUpperCase()}`;
      const trackingUrl = params.input.trackingUrl?.trim() || undefined;
      const createdBy = params.input.createdBy ?? "admin@super-ecommerce.com";

      const fulfillmentLines: OrderFulfillmentLineRecord[] = params.deductedSlices.map(
        (slice, idx) => ({
          id: `ful_line_${fulfillmentId}_${idx + 1}`,
          fulfillmentId,
          orderId: params.order.orderId,
          lineId: slice.lineId,
          variantId: slice.variantId,
          sku: slice.variantId,
          warehouseId: slice.warehouseId,
          quantity: slice.quantityAllocated,
        })
      );

      const fulfillmentRecord: OrderFulfillmentRecord = {
        fulfillmentId,
        orderId: params.order.orderId,
        warehouseId: primaryWarehouse,
        trackingNumber,
        trackingUrl,
        deliveryStatus: "SHIPPED",
        carrier,
        status: "FULFILLED",
        orderFulfillmentStatusAfter: params.nextOrderFulfillmentStatus,
        lines: fulfillmentLines,
        createdBy,
        shippedAt: nowIso,
        createdAt: nowIso,
      };

      const updatedOrder: OrderRecord = {
        ...params.order,
        fulfillmentStatus: params.nextOrderFulfillmentStatus,
      };

      const dispatchedEventPayload = {
        fulfillmentId,
        orderId: params.order.orderId,
        orderNumber: params.order.orderNumber ?? null,
        guestEmail: params.order.guestEmail ?? null,
        customerId: params.order.customerId ?? null,
        trackingNumber,
        trackingUrl: trackingUrl ?? null,
        carrier,
        warehouseId: primaryWarehouse,
        orderFulfillmentStatusAfter: params.nextOrderFulfillmentStatus,
        remainingUnitsAfter: params.remainingUnitsAfter,
        totalUnits: params.deductedSlices.reduce((s, l) => s + l.quantityAllocated, 0),
        lines: fulfillmentLines,
      };

      if (deps.pgPool) {
        await deps.pgPool.withTransaction(async (tx) => {
          await tx.query(
            `UPDATE orders
             SET fulfillment_status = $1,
                 payload_json = $2::jsonb,
                 updated_at = $3::timestamptz
             WHERE id = $4`,
            [
              params.nextOrderFulfillmentStatus,
              serializeWithBigInt(updatedOrder),
              nowIso,
              updatedOrder.orderId,
            ]
          );

          await tx.query(
            `INSERT INTO order_fulfillments (
               fulfillment_id, order_id, warehouse_id, tracking_number,
               tracking_url, delivery_status, shipped_at,
               carrier, status, created_by, created_at
             ) VALUES (
               $1, $2, $3, $4,
               $5, 'SHIPPED', $6::timestamptz,
               $7, 'FULFILLED', $8, $6::timestamptz
             )`,
            [
              fulfillmentId,
              params.order.orderId,
              primaryWarehouse,
              trackingNumber,
              trackingUrl ?? null,
              nowIso,
              carrier,
              createdBy,
            ]
          );

          for (const line of fulfillmentLines) {
            await tx.query(
              `INSERT INTO order_fulfillment_lines (
                 id, fulfillment_id, order_id, line_id, variant_id, sku, warehouse_id, quantity
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                line.id,
                line.fulfillmentId,
                line.orderId,
                line.lineId,
                line.variantId,
                line.sku,
                line.warehouseId,
                line.quantity,
              ]
            );
          }

          if (deps.outboxService.enqueue) {
            await deps.outboxService.enqueue(
              {
                eventType: "fulfillment.dispatched.v1",
                aggregateType: "OrderFulfillment",
                aggregateId: fulfillmentId,
                channelSlug: params.order.channelSlug,
                payload: dispatchedEventPayload,
              },
              tx
            );

            await deps.outboxService.enqueue(
              {
                eventType: "fulfillment.3pl_dispatch_manifest",
                aggregateType: "OrderFulfillment",
                aggregateId: fulfillmentId,
                channelSlug: params.order.channelSlug,
                payload: {
                  fulfillmentId,
                  orderId: params.order.orderId,
                  carrier,
                  trackingNumber,
                  trackingUrl: trackingUrl ?? null,
                  shipments: params.deductedSlices,
                },
              },
              tx
            );
          }
        });
      } else {
        if (deps.outboxService.enqueue) {
          deps.outboxService.enqueue({
            eventType: "fulfillment.dispatched.v1",
            aggregateType: "OrderFulfillment",
            aggregateId: fulfillmentId,
            channelSlug: params.order.channelSlug,
            payload: dispatchedEventPayload,
          });

          deps.outboxService.enqueue({
            eventType: "fulfillment.3pl_dispatch_manifest",
            aggregateType: "OrderFulfillment",
            aggregateId: fulfillmentId,
            channelSlug: params.order.channelSlug,
            payload: {
              fulfillmentId,
              orderId: params.order.orderId,
              carrier,
              trackingNumber,
              trackingUrl: trackingUrl ?? null,
              shipments: params.deductedSlices,
            },
          });
        }
      }

      if (deps.orderStore) {
        deps.orderStore.set(updatedOrder.orderId, updatedOrder);
      }
      if (deps.fulfillmentStore) {
        const list = deps.fulfillmentStore.get(updatedOrder.orderId) ?? [];
        list.push(fulfillmentRecord);
        deps.fulfillmentStore.set(updatedOrder.orderId, list);
      }

      return fulfillmentRecord;
    },
  });

  return createWorkflow(
    "dispatch-fulfillment",
    async (input: DispatchFulfillmentInput, ctx) => {
      const plan = await ctx.run(verifyOrderFulfillableStep, input);
      const { deductedSlices } = await ctx.run(deductMsiStockStep, {
        slicesToDispatch: plan.slicesToDispatch,
      });
      return await ctx.run(commitFulfillmentAndOutboxStep, {
        input,
        order: plan.order,
        deductedSlices,
        nextOrderFulfillmentStatus: plan.nextOrderFulfillmentStatus,
        remainingUnitsAfter: plan.remainingUnitsAfter,
      });
    }
  );
}

export function buildCancelOrderWorkflow(deps: CancelOrderWorkflowDeps) {
  const verifyOrderCancellableStep = createStep({
    name: "verify-order-cancellable",
    invoke: async (input: CancelOrderInput): Promise<{ order: OrderRecord }> => {
      const order = await loadOrder(input.orderId, deps);
      if (!order) {
        throw new Error(`Order '${input.orderId}' not found for cancellation`);
      }

      if (order.fulfillmentStatus === "FULFILLED") {
        throw new Error(
          `Cannot cancel already fulfilled order '${input.orderId}'. Use RMA return flow instead.`
        );
      }

      if (order.fulfillmentStatus === "PARTIALLY_FULFILLED") {
        throw new Error(
          `Cannot cancel partially fulfilled order '${input.orderId}'. Use RMA return flow instead.`
        );
      }

      if (order.fulfillmentStatus === "CANCELLED") {
        throw new Error(`Order '${input.orderId}' is already cancelled`);
      }

      return { order };
    },
  });

  const releaseMsiStockStep = createStep({
    name: "release-msi-stock",
    invoke: async (params: { order: OrderRecord }): Promise<{ releasedUnits: number }> => {
      const slices = params.order.shipments ?? [];
      const totalUnits = slices.reduce((s, l) => s + l.quantityAllocated, 0);
      if (slices.length > 0) {
        await deps.inventoryService.releaseAllocations(slices);
      }
      return { releasedUnits: totalUnits };
    },
    compensate: async (output, params) => {
      if (params.order.shipments && params.order.shipments.length > 0) {
        await deps.inventoryService.upsertExternalSlots(
          params.order.shipments.map((s) => ({
            warehouseId: s.warehouseId,
            variantId: s.variantId,
            priorityRank: 100,
            linkedToChannel: true,
            supportsShippingZone: true,
            quantityOnHand: s.quantityAllocated,
            quantityReserved: 0,
            quantityAllocated: s.quantityAllocated,
          })),
          { preserveAllocated: false }
        );
      }
    },
  });

  const voidOrRefundPaymentStep = createStep({
    name: "void-or-refund-payment",
    invoke: async (params: {
      order: OrderRecord;
    }): Promise<{ voidedAmount: MinorUnits; storeCreditRestored: MinorUnits }> => {
      const amountToVoid = params.order.paymentCapturedAmount ?? params.order.pricing.totalGrossAmount;
      const txId = params.order.paymentTransactionId ?? `tx_${params.order.checkoutId}`;

      if (amountToVoid > 0n) {
        await deps.paymentGateway.voidOrRefund({
          checkoutId: params.order.checkoutId,
          transactionId: txId,
          amount: amountToVoid,
        });
      }

      let storeCreditRestored = 0n;
      if (params.order.customerId && deps.storeCreditLedger) {
        const giftOrCreditLines = params.order.pricing.lines.filter((l) =>
          Boolean(l.allocatedOrderDiscountAmount > 0n)
        );
        const creditAmount = giftOrCreditLines.reduce(
          (s, l) => s + l.allocatedOrderDiscountAmount,
          0n
        );
        if (creditAmount > 0n) {
          await deps.storeCreditLedger.restore(
            params.order.customerId,
            `cancel_${params.order.orderId}`,
            creditAmount
          );
          storeCreditRestored = creditAmount;
        }
      }

      return {
        voidedAmount: amountToVoid,
        storeCreditRestored,
      };
    },
    compensate: async (output, params) => {
      if (output.voidedAmount > 0n) {
        await deps.paymentGateway.capture({
          checkoutId: params.order.checkoutId,
          amount: output.voidedAmount,
          currencyCode: params.order.currencyCode,
          paymentToken: `tok_cancel_revert_${params.order.orderId}`,
        });
      }
      if (output.storeCreditRestored > 0n && params.order.customerId && deps.storeCreditLedger) {
        await deps.storeCreditLedger.deduct(
          params.order.customerId,
          output.storeCreditRestored
        );
      }
    },
  });

  const commitCancelAndOutboxStep = createStep({
    name: "commit-cancel-and-outbox",
    invoke: async (params: {
      input: CancelOrderInput;
      order: OrderRecord;
      releasedUnits: number;
      voidedAmount: MinorUnits;
      storeCreditRestored: MinorUnits;
    }): Promise<CancelOrderResult> => {
      if (params.input.simulateCancelFault) {
        throw new Error("ORDER_CANCEL_COMMIT_FAULT_SIMULATION");
      }

      const nowIso = new Date().toISOString();
      const cancelReason = params.input.reason ?? "Pre-fulfillment cancellation by customer request";

      const updatedOrder: OrderRecord = {
        ...params.order,
        fulfillmentStatus: "CANCELLED",
        paymentStatus: "VOIDED",
      };

      if (deps.pgPool) {
        await deps.pgPool.withTransaction(async (tx) => {
          await tx.query(
            `UPDATE orders
             SET fulfillment_status = 'CANCELLED',
                 payment_status = 'VOIDED',
                 cancelled_at = $1::timestamptz,
                 cancel_reason = $2,
                 payload_json = $3::jsonb,
                 updated_at = $1::timestamptz
             WHERE id = $4`,
            [nowIso, cancelReason, serializeWithBigInt(updatedOrder), updatedOrder.orderId]
          );

          if (deps.loyaltyService && params.order.customerId) {
            const clawbackPts = computeOrderLoyaltyBasePoints(
              params.order.pricing.totalNetAmount,
              params.order.currencyCode
            );
            if (clawbackPts > 0n) {
              await deps.loyaltyService.clawbackPoints(
                {
                  customerId: params.order.customerId,
                  pointsToClawback: clawbackPts,
                  reason: `Order ${params.order.orderId} cancelled loyalty clawback`,
                  referenceType: "ORDER_CANCEL_CLAWBACK",
                  referenceId: params.order.orderId,
                  idempotencyKey: `order_cancel_clawback:${params.order.orderId}`,
                },
                tx
              );
            }
          }

          if (
            deps.giftCardService &&
            params.order.giftCardCode &&
            params.order.giftCardRedeemedAmount &&
            params.order.giftCardRedeemedAmount > 0n
          ) {
            await deps.giftCardService.restore(
              {
                code: params.order.giftCardCode,
                amountMinor: params.order.giftCardRedeemedAmount,
                idempotencyKey: `order_cancel_gc_restore:${params.order.orderId}`,
                referenceType: "ORDER_CANCEL",
                referenceId: params.order.orderId,
                reason: `Restored gift card balance for cancelled order ${params.order.orderId}`,
              },
              tx
            );
          }

          if (deps.outboxService.enqueue) {
            await deps.outboxService.enqueue(
              {
                eventType: "order.cancelled.v1",
                aggregateType: "Order",
                aggregateId: params.order.orderId,
                channelSlug: params.order.channelSlug,
                payload: {
                  orderId: params.order.orderId,
                  cancelledAt: nowIso,
                  cancelReason,
                  totalGrossAmount: params.order.pricing.totalGrossAmount.toString(),
                  voidedAmount: params.voidedAmount.toString(),
                },
              },
              tx
            );

            await deps.outboxService.enqueue(
              {
                eventType: "inventory.stock_released.v1",
                aggregateType: "Order",
                aggregateId: params.order.orderId,
                channelSlug: params.order.channelSlug,
                payload: {
                  orderId: params.order.orderId,
                  releasedUnits: params.releasedUnits,
                  shipments: params.order.shipments,
                },
              },
              tx
            );
          }
        });
      } else {
        if (deps.outboxService.enqueue) {
          deps.outboxService.enqueue({
            eventType: "order.cancelled.v1",
            aggregateType: "Order",
            aggregateId: params.order.orderId,
            channelSlug: params.order.channelSlug,
            payload: {
              orderId: params.order.orderId,
              cancelledAt: nowIso,
              cancelReason,
              totalGrossAmount: params.order.pricing.totalGrossAmount.toString(),
              voidedAmount: params.voidedAmount.toString(),
            },
          });

          deps.outboxService.enqueue({
            eventType: "inventory.stock_released.v1",
            aggregateType: "Order",
            aggregateId: params.order.orderId,
            channelSlug: params.order.channelSlug,
            payload: {
              orderId: params.order.orderId,
              releasedUnits: params.releasedUnits,
              shipments: params.order.shipments,
            },
          });
        }
      }

      if (deps.orderStore) {
        deps.orderStore.set(updatedOrder.orderId, updatedOrder);
      }

      return {
        orderId: params.order.orderId,
        status: "CANCELLED",
        cancelledAt: nowIso,
        cancelReason,
        releasedStockUnits: params.releasedUnits,
        paymentVoidedAmount: params.voidedAmount,
        storeCreditRestoredAmount: params.storeCreditRestored,
      };
    },
  });

  return createWorkflow(
    "cancel-order",
    async (input: CancelOrderInput, ctx) => {
      const { order } = await ctx.run(verifyOrderCancellableStep, input);
      const { releasedUnits } = await ctx.run(releaseMsiStockStep, { order });
      const { voidedAmount, storeCreditRestored } = await ctx.run(voidOrRefundPaymentStep, { order });
      return await ctx.run(commitCancelAndOutboxStep, {
        input,
        order,
        releasedUnits,
        voidedAmount,
        storeCreditRestored,
      });
    }
  );
}
