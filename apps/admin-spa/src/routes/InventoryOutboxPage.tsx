import { useId, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";

export function InventoryOutboxPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const slotsCaptionId = useId();
  const reservationsCaptionId = useId();
  const outboxCaptionId = useId();
  const [opsReport, setOpsReport] = useState<string | null>(null);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [warehouseId, setWarehouseId] = useState("WH-US-EAST");
  const [variantId, setVariantId] = useState("");
  const [quantityOnHand, setQuantityOnHand] = useState("25");
  const [priorityRank, setPriorityRank] = useState("1");

  const slotsQuery = useQuery({
    queryKey: ["inventory", "listSlots"],
    queryFn: () => rpc.inventory.listSlots(50),
  });

  const reservationsQuery = useQuery({
    queryKey: ["inventory", "listReservations"],
    queryFn: () => rpc.inventory.listReservations(),
  });

  const outboxQuery = useQuery({
    queryKey: ["outbox", "listPending"],
    queryFn: () => rpc.outbox.listPending(30),
  });

  const reapMutation = useMutation({
    mutationFn: () => rpc.inventory.reapExpired(),
    onSuccess: (res) => {
      setOpsReport(
        `TTL Reaper swept ${res.stockReap.reapedReservationCount} expired holds (${res.stockReap.totalUnitsReleased} units released)`
      );
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (err) => {
      setOpsReport(`TTL Reaper failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const recoverMutation = useMutation({
    mutationFn: () => rpc.workflow.recoverOrphans(),
    onSuccess: (res) => {
      setOpsReport(
        `SagaRecoveryWorker scanned ${res.scannedCount} zombie leases, recovered ${res.recoveredCount} runs`
      );
    },
    onError: (err) => {
      setOpsReport(`Saga recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const adjustMutation = useMutation({
    mutationFn: () =>
      rpc.inventory.adjustSlot({
        warehouseId: warehouseId.trim(),
        variantId: variantId.trim(),
        quantityOnHand: Number.parseInt(quantityOnHand, 10),
        priorityRank: Number.parseInt(priorityRank, 10) || 1,
      }),
    onSuccess: (slot) => {
      setOpsReport(
        `Updated slot ${slot.warehouseId}:${slot.variantId} -> ${slot.quantityOnHand} on hand (${slot.quantityReserved} reserved, ${slot.quantityAllocated} allocated)`
      );
      setAdjustOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (err) => {
      setOpsReport(
        `Stock adjustment blocked: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  function handleAdjustSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    adjustMutation.mutate();
  }

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>MSI Warehouse Slots, Saga Leases &amp; Outbox</h1>
          <p>
            Multi-warehouse stock availability, expired reservation reaping, zombie Saga lease
            recovery, and transactional outbox inspection.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            onClick={() => setAdjustOpen(true)}
          >
            Adjust Warehouse Stock
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => reapMutation.mutate()}
            disabled={reapMutation.isPending}
          >
            Reap Expired TTL Holds
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => recoverMutation.mutate()}
            disabled={recoverMutation.isPending}
          >
            Recover Orphaned Saga Leases
          </button>
        </div>
      </header>

      {opsReport ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {opsReport}
        </div>
      ) : null}

      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={slotsCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Warehouse"',
              "--col-3": '"On Hand"',
              "--col-4": '"Reserved / Allocated"',
              "--col-5": '"Available"',
            } as CSSProperties
          }
        >
          <caption id={slotsCaptionId}>Multi-Source Inventory (MSI) Warehouse Slots</caption>
          <thead>
            <tr>
              <th scope="col">Variant SKU</th>
              <th scope="col">Warehouse</th>
              <th scope="col">On Hand</th>
              <th scope="col">Reserved / Allocated</th>
              <th scope="col">Sellable Available</th>
            </tr>
          </thead>
          <tbody>
            {(slotsQuery.data ?? []).length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_SLOTS
                </th>
                <td colSpan={4}>No warehouse stock slots configured.</td>
              </tr>
            ) : (
              slotsQuery.data!.map((slot) => {
                const sellable = Math.max(
                  0,
                  slot.quantityOnHand - slot.quantityReserved - slot.quantityAllocated
                );
                return (
                  <tr key={`${slot.warehouseId}:${slot.variantId}`}>
                    <th scope="row" className="mono">
                      {slot.variantId}
                    </th>
                    <td>
                      {slot.warehouseId} (P{slot.priorityRank})
                    </td>
                    <td className="mono">{slot.quantityOnHand}</td>
                    <td className="mono">
                      {slot.quantityReserved} rsv / {slot.quantityAllocated} alloc
                    </td>
                    <td>
                      <span className={`badge ${sellable > 0 ? "badge-ok" : "badge-danger"}`}>
                        {sellable} units
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div
        style={{ marginTop: "1.5rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={reservationsCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Holder"',
              "--col-3": '"Warehouse / SKU"',
              "--col-4": '"Status"',
              "--col-5": '"Expires At"',
            } as CSSProperties
          }
        >
          <caption id={reservationsCaptionId}>MSI Stock Reservations &amp; TTL Holds</caption>
          <thead>
            <tr>
              <th scope="col">Reservation ID</th>
              <th scope="col">Holder</th>
              <th scope="col">Warehouse &amp; SKU</th>
              <th scope="col">Status &amp; Qty</th>
              <th scope="col">Expires At</th>
            </tr>
          </thead>
          <tbody>
            {(reservationsQuery.data ?? []).length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NONE
                </th>
                <td colSpan={4}>No stock reservations recorded.</td>
              </tr>
            ) : (
              reservationsQuery.data!.map((r) => (
                <tr key={r.reservationId}>
                  <th scope="row" className="mono">
                    {r.reservationId}
                  </th>
                  <td className="mono">{r.holderId}</td>
                  <td className="mono">
                    {r.warehouseId} · {r.variantId}
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        r.status === "ACTIVE"
                          ? "badge-warn"
                          : r.status === "COMMITTED"
                            ? "badge-ok"
                            : "badge-danger"
                      }`}
                    >
                      {r.status} ({r.quantity})
                    </span>
                  </td>
                  <td className="mono">{r.expiresAt}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div
        style={{ marginTop: "1.5rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={outboxCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Event Type"',
              "--col-3": '"Aggregate"',
              "--col-4": '"Status"',
              "--col-5": '"Attempts"',
            } as CSSProperties
          }
        >
          <caption id={outboxCaptionId}>Transactional Outbox Pending Queue</caption>
          <thead>
            <tr>
              <th scope="col">Event ID</th>
              <th scope="col">Event Type</th>
              <th scope="col">Aggregate</th>
              <th scope="col">Status</th>
              <th scope="col">Attempts</th>
            </tr>
          </thead>
          <tbody>
            {(outboxQuery.data ?? []).length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  DRAINED
                </th>
                <td colSpan={4}>Outbox queue is completely drained (0 pending events).</td>
              </tr>
            ) : (
              outboxQuery.data!.map((evt) => (
                <tr key={evt.id}>
                  <th scope="row" className="mono">
                    {evt.id}
                  </th>
                  <td className="mono">{evt.eventType}</td>
                  <td className="mono">
                    {evt.aggregateType}:{evt.aggregateId}
                  </td>
                  <td>
                    <span className="badge badge-warn">{evt.status}</span>
                  </td>
                  <td className="mono">{evt.attempts}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <LightDismissDialog
        open={adjustOpen}
        title="Adjust MSI Warehouse Stock Slot"
        onClose={() => setAdjustOpen(false)}
      >
        <form onSubmit={handleAdjustSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="msi-wh-id">Warehouse ID</label>
            <input
              id="msi-wh-id"
              value={warehouseId}
              onChange={(e) => setWarehouseId(e.target.value)}
              required
              pattern="[A-Za-z0-9_.-]{2,64}"
            />
            <span className="error-msg">Enter a valid warehouse identifier.</span>
          </div>
          <div className="field">
            <label htmlFor="msi-sku-id">Variant SKU</label>
            <input
              id="msi-sku-id"
              value={variantId}
              onChange={(e) => setVariantId(e.target.value)}
              required
              minLength={2}
            />
            <span className="error-msg">Variant SKU is required.</span>
          </div>
          <div className="field">
            <label htmlFor="msi-qty-on-hand">Quantity On Hand</label>
            <input
              id="msi-qty-on-hand"
              type="number"
              min={0}
              step={1}
              value={quantityOnHand}
              onChange={(e) => setQuantityOnHand(e.target.value)}
              required
            />
            <span className="error-msg">Must be a non-negative integer.</span>
          </div>
          <div className="field">
            <label htmlFor="msi-priority">Priority Rank</label>
            <input
              id="msi-priority"
              type="number"
              min={1}
              step={1}
              value={priorityRank}
              onChange={(e) => setPriorityRank(e.target.value)}
              required
            />
            <span className="error-msg">Priority rank must be &gt;= 1.</span>
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={adjustMutation.isPending}
            >
              Save Warehouse Stock Slot
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
