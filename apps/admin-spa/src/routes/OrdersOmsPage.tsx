import { useId, useMemo, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState,
} from "@tanstack/react-table";
import type { AdminRpcClient, OrderSummaryDto } from "../api/rpc-client.ts";
import { formatMinorUnits, parseBigIntMinor, parseDecimalToMinorUnits } from "../lib/money.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { useToast } from "../components/Toast.tsx";

const columnHelper = createColumnHelper<OrderSummaryDto>();

type OrdersTab = "orders" | "rma" | "edits" | "invoices";

export function OrdersOmsPage({
  rpc,
  initialTab = "orders",
}: {
  readonly rpc: AdminRpcClient;
  readonly initialTab?: OrdersTab;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const ordersCaptionId = useId();
  const editsCaptionId = useId();
  const rmaQueueCaptionId = useId();
  const invoicesCaptionId = useId();
  const [activeTab, setActiveTab] = useState<OrdersTab>(initialTab);
  const [confirmRejectRmaId, setConfirmRejectRmaId] = useState<string | null>(null);
  const [confirmCancelOrderId, setConfirmCancelOrderId] = useState<string | null>(null);
  const [confirmVoidInvoiceId, setConfirmVoidInvoiceId] = useState<string | null>(null);
  const [invoiceSearch, setInvoiceSearch] = useState("");
  const [searchText, setSearchText] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [sorting, setSorting] = useState<SortingState>([]);
  const [sortStatusMessage, setSortStatusMessage] = useState("");
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [mutationBanner, setMutationBanner] = useState<string | null>(null);

  // OMS Edit form fields
  const [targetLineId, setTargetLineId] = useState("L-ADDED");
  const [targetVariantId, setTargetVariantId] = useState("SKU-ADDON-STAND");
  const [targetQty, setTargetQty] = useState("1");
  const [targetUnitPriceMajor, setTargetUnitPriceMajor] = useState("25.00");
  const [editReason, setEditReason] = useState("Pre-fulfillment customer line modification");
  const [carrier, setCarrier] = useState("DHL Express");
  const [trackingNumber, setTrackingNumber] = useState("TRK-2026-0001");
  const [trackingUrl, setTrackingUrl] = useState("");
  const [fulfillWarehouseId, setFulfillWarehouseId] = useState("");
  const [cancelReason, setCancelReason] = useState("Customer requested cancellation before dispatch");
  const [rmaReturnCondition, setRmaReturnCondition] = useState<"RESELLABLE" | "DAMAGED_QUARANTINE">("RESELLABLE");

  const ordersQuery = useQuery({
    queryKey: ["orders", "list", searchText, cursor],
    queryFn: () =>
      rpc.orders.list({
        limit: 20,
        q: searchText.trim() || undefined,
        cursor,
      }),
  });

  const selectedOrderQuery = useQuery({
    queryKey: ["orders", "detail", editingOrderId],
    queryFn: () => rpc.orders.get(editingOrderId!),
    enabled: Boolean(editingOrderId),
  });

  const selectedFulfillmentsQuery = useQuery({
    queryKey: ["orders", "fulfillments", editingOrderId],
    queryFn: () => rpc.orders.listFulfillments(editingOrderId!),
    enabled: Boolean(editingOrderId),
  });

  const selectedTrackingEventsQuery = useQuery({
    queryKey: ["orders", "trackingEvents", editingOrderId],
    queryFn: () => rpc.fulfillments.listTrackingEvents({ orderId: editingOrderId!, limit: 50 }),
    enabled: Boolean(editingOrderId),
  });

  const editsQuery = useQuery({
    queryKey: ["orders", "edits"],
    queryFn: () => rpc.orders.listEdits(),
  });

  const rmaRequestsQuery = useQuery({
    queryKey: ["rma", "requests"],
    queryFn: () => rpc.rma.listRequests(),
  });

  const invoicesQuery = useQuery({
    queryKey: ["invoices", "list", invoiceSearch],
    queryFn: () => rpc.invoices.list({ q: invoiceSearch.trim() || undefined, limit: 100 }),
  });

  const selectedOrderInvoicesQuery = useQuery({
    queryKey: ["invoices", "order", editingOrderId],
    queryFn: () => rpc.invoices.list({ orderId: editingOrderId!, limit: 25 }),
    enabled: Boolean(editingOrderId),
  });

  const issueInvoiceMutation = useMutation({
    mutationFn: (orderId: string) => rpc.invoices.issue({ orderId }),
    onSuccess: (inv) => {
      const msg = `Issued invoice ${inv.invoiceNumber} for ${inv.orderId}`;
      setMutationBanner(msg);
      toast.success(msg);
      void queryClient.invalidateQueries({ queryKey: ["invoices"] });
      void queryClient.invalidateQueries({ queryKey: ["outbox"] });
    },
    onError: (err) => {
      const msg = `Invoice issue failed: ${err instanceof Error ? err.message : String(err)}`;
      setMutationBanner(msg);
      toast.error(msg);
    },
  });

  const issueCreditNoteMutation = useMutation({
    mutationFn: (params: { orderId: string; parentInvoiceId?: string; reason: string }) =>
      rpc.invoices.issueCreditNote(params),
    onSuccess: (cn) => {
      const msg = `Issued credit note ${cn.invoiceNumber} (${formatMinorUnits(cn.totalGrossAmount, cn.currencyCode)})`;
      setMutationBanner(msg);
      toast.success(msg);
      void queryClient.invalidateQueries({ queryKey: ["invoices"] });
      void queryClient.invalidateQueries({ queryKey: ["outbox"] });
    },
    onError: (err) => {
      const msg = `Credit note failed: ${err instanceof Error ? err.message : String(err)}`;
      setMutationBanner(msg);
      toast.error(msg);
    },
  });

  const voidInvoiceMutation = useMutation({
    mutationFn: (params: { invoiceId: string; reason: string }) => rpc.invoices.void(params),
    onSuccess: (inv) => {
      const msg = `Voided invoice ${inv.invoiceNumber}`;
      setMutationBanner(msg);
      toast.success(msg);
      void queryClient.invalidateQueries({ queryKey: ["invoices"] });
      void queryClient.invalidateQueries({ queryKey: ["outbox"] });
    },
    onError: (err) => {
      const msg = `Void invoice failed: ${err instanceof Error ? err.message : String(err)}`;
      setMutationBanner(msg);
      toast.error(msg);
    },
  });

  const decideRmaMutation = useMutation({
    mutationFn: (params: {
      requestId: string;
      decision: "APPROVED" | "REJECTED";
    }) => rpc.rma.decideRequest(params),
    onSuccess: (res) => {
      setMutationBanner(`RMA Request ${res.requestId} transitioned to ${res.status}`);
      void queryClient.invalidateQueries({ queryKey: ["rma", "requests"] });
    },
    onError: (err) => {
      setMutationBanner(
        `RMA review failed: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  const executeRmaMutation = useMutation({
    mutationFn: (params: {
      requestId: string;
      conditionOverride?: "RESELLABLE" | "DAMAGED_QUARANTINE";
    }) => rpc.rma.executeRequest(params),
    onSuccess: (res) => {
      setMutationBanner(
        `RMA Request ${res.request.requestId} executed via Saga (${res.workflowStatus} -> ${res.request.status})`
      );
      void queryClient.invalidateQueries({ queryKey: ["rma", "requests"] });
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
      void queryClient.invalidateQueries({ queryKey: ["ledger"] });
      void queryClient.invalidateQueries({ queryKey: ["outbox"] });
    },
    onError: (err) => {
      setMutationBanner(
        `RMA Saga execution failed: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  const editMutation = useMutation({
    mutationFn: async (params: {
      orderId: string;
      lineId: string;
      variantId: string;
      quantity: number;
      baseUnitPriceMinor: string;
      reason: string;
    }) => {
      const editId = `oe_${Date.now()}`;
      return rpc.orders.edit({
        idempotencyKey: `spa-edit-${editId}`,
        input: {
          editId,
          orderId: params.orderId,
          editedBy: "admin-spa",
          reason: params.reason,
          paymentTokenForIncrementalCapture: "pm_card_visa_incremental",
          lineMutations: [
            {
              lineId: params.lineId,
              variantId: params.variantId,
              quantity: params.quantity,
              baseUnitPrice: params.baseUnitPriceMinor,
              taxRateBps: 1000,
            },
          ],
        },
      });
    },
    onSuccess: (res) => {
      setMutationBanner(
        res.status === "COMPLETED" && res.output
          ? `OMS Edit ${res.output.editId} committed (${res.output.settlementKind}, delta ${res.output.deltaGrossAmount} minor units)`
          : `OMS Edit finished with status: ${res.status}`
      );
      setEditingOrderId(null);
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["ledger"] });
    },
    onError: (err) => {
      setMutationBanner(`OMS Edit failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const rmaMutation = useMutation({
    mutationFn: async (params: { orderId: string; lineId: string }) => {
      const rmaId = `rma_${Date.now()}`;
      return rpc.rma.processReturn({
        idempotencyKey: `spa-rma-${rmaId}`,
        input: {
          rmaId,
          orderId: params.orderId,
          reason: "Admin SPA 1-unit RMA return",
          linesToReturn: [{ lineId: params.lineId, quantity: 1, condition: "RESELLABLE" }],
        },
      });
    },
    onSuccess: (res) => {
      setMutationBanner(`RMA Saga completed with status: ${res.status}`);
      setEditingOrderId(null);
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["ledger"] });
    },
    onError: (err) => {
      setMutationBanner(`RMA failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const fulfillMutation = useMutation({
    mutationFn: async (orderId: string) =>
      rpc.orders.fulfill({
        idempotencyKey: `spa-fulfill-${orderId}-${Date.now()}`,
        input: {
          orderId,
          warehouseId: fulfillWarehouseId.trim() || undefined,
          carrier: carrier.trim() || undefined,
          trackingNumber: trackingNumber.trim() || undefined,
          trackingUrl: trackingUrl.trim() || undefined,
        },
      }),
    onSuccess: (res) => {
      setMutationBanner(
        res.status === "COMPLETED" && res.output
          ? `Fulfillment dispatched (${res.output.fulfillmentId} -> ${res.output.orderFulfillmentStatusAfter ?? "FULFILLED"})`
          : `Fulfillment finished with status: ${res.status}`
      );
      setEditingOrderId(null);
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
      void queryClient.invalidateQueries({ queryKey: ["outbox"] });
    },
    onError: (err) => {
      setMutationBanner(`Fulfillment failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async (orderId: string) =>
      rpc.orders.cancel({
        idempotencyKey: `spa-cancel-${orderId}-${Date.now()}`,
        input: {
          orderId,
          reason: cancelReason.trim() || "Admin cancellation",
        },
      }),
    onSuccess: (res) => {
      setMutationBanner(
        res.status === "COMPLETED" && res.output
          ? `Order cancelled (${res.output.releasedStockUnits} allocated units released)`
          : `Cancel finished with status: ${res.status}`
      );
      setEditingOrderId(null);
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
      void queryClient.invalidateQueries({ queryKey: ["outbox"] });
    },
    onError: (err) => {
      setMutationBanner(`Order cancel failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const collator = useMemo(
    () => new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }),
    []
  );

  const columns = useMemo(
    () => [
      columnHelper.accessor("orderId", {
        header: "Order ID",
        sortingFn: (a, b) => collator.compare(a.original.orderId, b.original.orderId),
        cell: (info) => <span className="mono">{info.getValue()}</span>,
      }),
      columnHelper.accessor("channelSlug", {
        header: "Channel",
        sortingFn: (a, b) => collator.compare(a.original.channelSlug, b.original.channelSlug),
      }),
      columnHelper.accessor("paymentStatus", {
        header: "Payment",
        enableSorting: false,
        cell: (info) => (
          <span
            className={`badge ${
              info.getValue() === "CAPTURED"
                ? "badge-ok"
                : info.getValue() === "PARTIALLY_REFUNDED"
                  ? "badge-warn"
                  : "badge-danger"
            }`}
          >
            {info.getValue()}
          </span>
        ),
      }),
      columnHelper.accessor("fulfillmentStatus", {
        header: "Fulfillment",
        enableSorting: false,
        cell: (info) => <span className="badge">{info.getValue() ?? "UNFULFILLED"}</span>,
      }),
      columnHelper.accessor("totalGrossAmount", {
        header: "Total Gross",
        sortingFn: (a, b) => {
          const diff =
            parseBigIntMinor(a.original.totalGrossAmount) -
            parseBigIntMinor(b.original.totalGrossAmount);
          return diff < 0n ? -1 : diff > 0n ? 1 : 0;
        },
        cell: (info) => (
          <span className="mono">
            {formatMinorUnits(info.getValue(), info.row.original.currencyCode)}
          </span>
        ),
      }),
      columnHelper.display({
        id: "actions",
        header: "OMS Actions",
        enableSorting: false,
        cell: ({ row }) => (
          <button
            type="button"
            className="btn"
            onClick={() => {
              const firstLine = row.original.pricing?.lines?.[0];
              if (firstLine) {
                setTargetLineId(firstLine.lineId);
                setTargetVariantId(firstLine.variantId);
                setTargetQty(String(firstLine.quantity + 1));
                setTargetUnitPriceMajor("25.00");
              }
              setEditingOrderId(row.original.orderId);
            }}
          >
            Inspect / Edit OMS
          </button>
        ),
      }),
    ],
    [collator]
  );

  const ordersData = useMemo(
    () => [...(ordersQuery.data?.items ?? [])],
    [ordersQuery.data?.items]
  );

  const table = useReactTable({
    data: ordersData,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const handleEditSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editingOrderId) return;
    const currency = selectedOrderQuery.data?.currencyCode ?? "USD";
    const minor = parseDecimalToMinorUnits(targetUnitPriceMajor, currency);
    editMutation.mutate({
      orderId: editingOrderId,
      lineId: targetLineId.trim(),
      variantId: targetVariantId.trim(),
      quantity: Number(targetQty),
      baseUnitPriceMinor: minor.toString(),
      reason: editReason.trim(),
    });
  };

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Orders & Pre-Fulfillment OMS Studio</h1>
          <p>
            TanStack Table ledger with keyset pagination, live pre-fulfillment Order Editing Saga,
            and multi-wave RMA triggers.
          </p>
        </div>
        {activeTab === "orders" && (ordersQuery.data?.nextCursor || cursor) ? (
          <div className="btn-row">
            {ordersQuery.data?.nextCursor ? (
              <button
                type="button"
                className="btn"
                onClick={() => setCursor(ordersQuery.data?.nextCursor ?? undefined)}
              >
                Next Cursor Page
              </button>
            ) : null}
            {cursor ? (
              <button type="button" className="btn" onClick={() => setCursor(undefined)}>
                Reset First Page
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      {mutationBanner ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {mutationBanner}
        </div>
      ) : null}

      {/* Single polite status region for sort announcements (`sortable-table`) */}
      <div role="status" className="visually-hidden">
        {sortStatusMessage}
      </div>

      <section className="list-card" aria-label="Orders workspace">
        <div className="tab-bar" role="tablist" aria-label="Orders and OMS sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "orders"}
            className={activeTab === "orders" ? "tab-pill active" : "tab-pill"}
            onClick={() => setActiveTab("orders")}
          >
            Orders Ledger ({ordersData.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "rma"}
            className={activeTab === "rma" ? "tab-pill active" : "tab-pill"}
            onClick={() => setActiveTab("rma")}
          >
            RMA &amp; Cancel Queue ({(rmaRequestsQuery.data ?? []).length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "edits"}
            className={activeTab === "edits" ? "tab-pill active" : "tab-pill"}
            onClick={() => setActiveTab("edits")}
          >
            Edit Audit Trail ({(editsQuery.data ?? []).length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "invoices"}
            className={activeTab === "invoices" ? "tab-pill active" : "tab-pill"}
            onClick={() => setActiveTab("invoices")}
          >
            Invoices ({(invoicesQuery.data ?? []).length})
          </button>
        </div>

        {activeTab === "invoices" ? (
          <div className="list-card-toolbar">
            <input
              type="search"
              className="list-card-search"
              placeholder="Filter invoice #, order ID, or email..."
              aria-label="Filter invoices by number, order ID, or email"
              value={invoiceSearch}
              onChange={(e) => setInvoiceSearch(e.target.value)}
            />
            <span className="kpi-meta" style={{ margin: 0 }}>
              {(invoicesQuery.data ?? []).length} document(s)
            </span>
          </div>
        ) : null}

        {activeTab === "orders" ? (
          <div className="list-card-toolbar">
            <input
              type="search"
              className="list-card-search"
              placeholder="Filter order ID or customer..."
              aria-label="Filter orders by ID or customer"
              value={searchText}
              onChange={(e) => {
                setCursor(undefined);
                setSearchText(e.target.value);
              }}
            />
            <span className="kpi-meta" style={{ margin: 0 }}>
              {ordersData.length} order(s) loaded
            </span>
          </div>
        ) : null}

      {activeTab === "orders" ? (
      <div
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={ordersCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Channel"',
              "--col-3": '"Payment"',
              "--col-4": '"Fulfillment"',
              "--col-5": '"Total Gross"',
            } as CSSProperties
          }
        >
          <caption id={ordersCaptionId}>Keyset-Paginated Orders Ledger</caption>
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  const sortedDir = header.column.getIsSorted();
                  const ariaSort =
                    sortedDir === "asc"
                      ? "ascending"
                      : sortedDir === "desc"
                        ? "descending"
                        : undefined;
                  const labelText = String(header.column.columnDef.header ?? header.id);
                  return (
                    <th key={header.id} scope="col" aria-sort={ariaSort}>
                      {canSort ? (
                        <button
                          type="button"
                          className="sort-btn"
                          onClick={() => {
                            const nextDir = sortedDir === "asc" ? "desc" : "asc";
                            setSorting([{ id: header.column.id, desc: nextDir === "desc" }]);
                            setSortStatusMessage(
                              `Sorted by ${labelText}, ${
                                nextDir === "asc" ? "ascending" : "descending"
                              }, ${ordersData.length} rows`
                            );
                          }}
                        >
                          <span>{labelText}</span>
                          <span className="sort-icon" aria-hidden="true">
                            ▲
                          </span>
                        </button>
                      ) : (
                        labelText
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_ORDERS
                </th>
                <td colSpan={5}>No matching orders in PostgreSQL ledger.</td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row) => (
                <tr key={row.original.orderId}>
                  {row.getVisibleCells().map((cell, idx) =>
                    idx === 0 ? (
                      <th key={cell.id} scope="row">
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </th>
                    ) : (
                      <td key={cell.id}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    )
                  )}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "rma" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={rmaQueueCaptionId}
      >
        <table className="data-table">
          <caption id={rmaQueueCaptionId}>Self-Service Cancel &amp; RMA Request Queue</caption>
          <thead>
            <tr>
              <th scope="col">Request ID</th>
              <th scope="col">Order</th>
              <th scope="col">Type / Status</th>
              <th scope="col">Reason</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {(rmaRequestsQuery.data ?? []).length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NONE
                </th>
                <td colSpan={4}>No customer self-service RMA requests pending.</td>
              </tr>
            ) : (
              (rmaRequestsQuery.data ?? []).map((req) => (
                <tr key={req.requestId}>
                  <th scope="row" className="mono">
                    {req.requestId}
                  </th>
                  <td className="mono">{req.orderId}</td>
                  <td>
                    <span className="pill">
                      {req.requestType} / {req.status}
                    </span>
                  </td>
                  <td>{req.reason}</td>
                  <td>
                    <div className="btn-row">
                      {req.status === "REQUESTED" && req.requestType === "CANCEL" ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={executeRmaMutation.isPending || decideRmaMutation.isPending}
                            onClick={() =>
                              executeRmaMutation.mutate({ requestId: req.requestId })
                            }
                          >
                            Approve &amp; Cancel Order
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            disabled={executeRmaMutation.isPending || decideRmaMutation.isPending}
                            onClick={() => setConfirmRejectRmaId(req.requestId)}
                          >
                            Reject
                          </button>
                        </>
                      ) : req.status === "REQUESTED" ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={decideRmaMutation.isPending}
                            onClick={() =>
                              decideRmaMutation.mutate({
                                requestId: req.requestId,
                                decision: "APPROVED",
                              })
                            }
                          >
                            Approve Return
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            disabled={decideRmaMutation.isPending}
                            onClick={() => setConfirmRejectRmaId(req.requestId)}
                          >
                            Reject
                          </button>
                        </>
                      ) : req.status === "APPROVED" ? (
                        <>
                          {req.requestType === "RETURN" ? (
                            <select
                              aria-label="Return item condition"
                              className="input"
                              style={{ maxInlineSize: "11rem" }}
                              value={rmaReturnCondition}
                              onChange={(e) =>
                                setRmaReturnCondition(
                                  e.target.value as "RESELLABLE" | "DAMAGED_QUARANTINE"
                                )
                              }
                            >
                              <option value="RESELLABLE">Resellable (Restock)</option>
                              <option value="DAMAGED_QUARANTINE">Damaged (Quarantine)</option>
                            </select>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={executeRmaMutation.isPending}
                            onClick={() =>
                              executeRmaMutation.mutate({
                                requestId: req.requestId,
                                conditionOverride:
                                  req.requestType === "RETURN" ? rmaReturnCondition : undefined,
                              })
                            }
                          >
                            {req.requestType === "CANCEL"
                              ? "Execute Cancel Saga"
                              : "Execute Refund Saga"}
                          </button>
                        </>
                      ) : (
                        <span className="mono">{req.resolvedBy ?? "closed"}</span>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "edits" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={editsCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Order"',
              "--col-3": '"Delta"',
              "--col-4": '"Settlement"',
              "--col-5": '"Reason"',
            } as CSSProperties
          }
        >
          <caption id={editsCaptionId}>OMS Pre-Fulfillment Order Edit Audit Trail</caption>
          <thead>
            <tr>
              <th scope="col">Edit ID</th>
              <th scope="col">Order</th>
              <th scope="col">Financial Delta</th>
              <th scope="col">Settlement</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody>
            {(editsQuery.data ?? []).length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NONE
                </th>
                <td colSpan={4}>No OMS pre-fulfillment edits recorded yet.</td>
              </tr>
            ) : (
              editsQuery.data!.map((ed) => {
                const orderCurrency =
                  ordersQuery.data?.items.find((o) => o.orderId === ed.orderId)?.currencyCode ??
                  "USD";
                return (
                  <tr key={ed.editId}>
                    <th scope="row" className="mono">
                      {ed.editId}
                    </th>
                    <td className="mono">{ed.orderId}</td>
                    <td className="mono">{formatMinorUnits(ed.deltaGrossAmount, orderCurrency)}</td>
                    <td>
                      <span className="badge badge-ok">{ed.settlementKind}</span>
                    </td>
                    <td>{ed.reason}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "invoices" ? (
      <div
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={invoicesCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Order / Type"',
              "--col-3": '"Status"',
              "--col-4": '"Total"',
              "--col-5": '"Actions"',
            } as CSSProperties
          }
        >
          <caption id={invoicesCaptionId}>Invoices &amp; Credit Notes Registry</caption>
          <thead>
            <tr>
              <th scope="col">Invoice #</th>
              <th scope="col">Order / Type</th>
              <th scope="col">Status</th>
              <th scope="col">Total</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {(invoicesQuery.data ?? []).length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_INVOICES
                </th>
                <td colSpan={4}>No invoices issued yet. Open any order to generate an invoice.</td>
              </tr>
            ) : (
              (invoicesQuery.data ?? []).map((inv) => (
                <tr key={inv.invoiceId}>
                  <th scope="row">
                    <div className="mono">{inv.invoiceNumber}</div>
                    <div className="mono" style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                      {inv.issuedAt.slice(0, 10)}
                    </div>
                  </th>
                  <td>
                    <div className="mono" style={{ fontSize: "0.78rem" }}>{inv.orderId}</div>
                    <span className={`badge ${inv.docType === "CREDIT_NOTE" ? "badge-warn" : ""}`}>
                      {inv.docType}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${inv.status === "VOIDED" ? "badge-danger" : "badge-ok"}`}>
                      {inv.status}
                    </span>
                  </td>
                  <td className="mono">
                    {inv.docType === "CREDIT_NOTE" ? "-" : ""}
                    {formatMinorUnits(inv.totalGrossAmount, inv.currencyCode)}
                  </td>
                  <td>
                    <div className="btn-row" style={{ gap: "0.35rem", flexWrap: "wrap" }}>
                      <a
                        href={`/api/admin/invoices/${encodeURIComponent(inv.invoiceId)}/print`}
                        target="_blank"
                        rel="noreferrer"
                        className="btn"
                        style={{ paddingInline: "0.55rem", fontSize: "0.76rem" }}
                      >
                        Print / PDF
                      </a>
                      {inv.docType === "INVOICE" && inv.status !== "VOIDED" ? (
                        <>
                          <button
                            type="button"
                            className="btn"
                            style={{ paddingInline: "0.55rem", fontSize: "0.76rem" }}
                            disabled={issueCreditNoteMutation.isPending}
                            onClick={() =>
                              issueCreditNoteMutation.mutate({
                                orderId: inv.orderId,
                                parentInvoiceId: inv.invoiceId,
                                reason: "Admin credit note",
                              })
                            }
                          >
                            Credit Note
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            style={{ paddingInline: "0.55rem", fontSize: "0.76rem" }}
                            disabled={voidInvoiceMutation.isPending}
                            onClick={() => setConfirmVoidInvoiceId(inv.invoiceId)}
                          >
                            Void
                          </button>
                        </>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}
      </section>

      <LightDismissDialog
        open={Boolean(editingOrderId)}
        title={`OMS Studio: ${editingOrderId ?? ""}`}
        onClose={() => setEditingOrderId(null)}
        wide
      >
        <div className="detail-grid">
          <div className="detail-col">
            <div className="detail-subcard">
              <h3>Pre-Fulfillment Order Line Edit</h3>
              <form onSubmit={handleEditSubmit}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="oms-line-id">Line ID</label>
              <span id="oms-line-hint" className="hint">
                Existing line ID to adjust, or new line ID to append
              </span>
              <input
                id="oms-line-id"
                name="lineId"
                required
                aria-describedby="oms-line-hint"
                data-error="oms-line-err"
                value={targetLineId}
                onChange={(e) => setTargetLineId(e.target.value)}
              />
              <div id="oms-line-err" className="error-msg">
                <span role="img" aria-label="Error">
                  !
                </span>{" "}
                Enter a non-empty order line ID.
              </div>
            </div>

            <div className="field">
              <label htmlFor="oms-variant-id">Variant SKU</label>
              <span id="oms-sku-hint" className="hint">
                Warehouse-stocked SKU code
              </span>
              <input
                id="oms-variant-id"
                name="variantId"
                required
                aria-describedby="oms-sku-hint"
                data-error="oms-sku-err"
                value={targetVariantId}
                onChange={(e) => setTargetVariantId(e.target.value)}
              />
              <div id="oms-sku-err" className="error-msg">
                <span role="img" aria-label="Error">
                  !
                </span>{" "}
                Enter a valid Variant SKU identifier.
              </div>
            </div>

            <div className="field">
              <label htmlFor="oms-qty">New Quantity (0 = remove)</label>
              <span id="oms-qty-hint" className="hint">
                Whole integer &gt;= 0
              </span>
              <input
                id="oms-qty"
                name="quantity"
                type="number"
                min={0}
                required
                aria-describedby="oms-qty-hint"
                data-error="oms-qty-err"
                value={targetQty}
                onChange={(e) => setTargetQty(e.target.value)}
              />
              <div id="oms-qty-err" className="error-msg">
                <span role="img" aria-label="Error">
                  !
                </span>{" "}
                Enter an integer quantity of 0 or greater.
              </div>
            </div>

            <div className="field">
              <label htmlFor="oms-unit-price">Unit Price (Major Units)</label>
              <span id="oms-price-hint" className="hint">
                Exact decimal, e.g. 25.00
              </span>
              <input
                id="oms-unit-price"
                name="unitPrice"
                required
                pattern="^\d+(\.\d{1,4})?$"
                aria-describedby="oms-price-hint"
                data-error="oms-price-err"
                value={targetUnitPriceMajor}
                onChange={(e) => setTargetUnitPriceMajor(e.target.value)}
              />
              <div id="oms-price-err" className="error-msg">
                <span role="img" aria-label="Error">
                  !
                </span>{" "}
                Enter a valid decimal price such as 25.00.
              </div>
            </div>
          </div>

          <div className="field" style={{ marginTop: "0.9rem" }}>
            <label htmlFor="oms-reason">Audit Reason</label>
            <span id="oms-reason-hint" className="hint">
              Recorded in order_edits &amp; ORDER_EDIT_DELTA subledger journal
            </span>
            <input
              id="oms-reason"
              name="reason"
              required
              minLength={4}
              aria-describedby="oms-reason-hint"
              data-error="oms-reason-err"
              value={editReason}
              onChange={(e) => setEditReason(e.target.value)}
            />
            <div id="oms-reason-err" className="error-msg">
              <span role="img" aria-label="Error">
                !
              </span>{" "}
              Provide an audit reason of at least 4 characters.
            </div>
          </div>

          <div className="btn-row" style={{ marginTop: "1.25rem", justifyContent: "flex-end" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={editMutation.isPending}
            >
              {editMutation.isPending
                ? "Executing OMS Saga..."
                : "Commit Pre-Fulfillment Order Edit"}
            </button>
          </div>
        </form>
            </div>
            {selectedOrderQuery.data && (selectedFulfillmentsQuery.data ?? []).length > 0 ? (
              <div className="detail-subcard">
                <h3>Dispatched Parcels</h3>
                <ul style={{ margin: 0, paddingInlineStart: "1.1rem", fontSize: "0.8rem" }}>
                  {(selectedFulfillmentsQuery.data ?? []).map((f) => (
                    <li key={f.fulfillmentId} className="mono">
                      {f.warehouseId} · {f.carrier ?? "Courier"} · {f.trackingNumber ?? f.fulfillmentId}
                      {f.deliveryStatus ? ` [${f.deliveryStatus}]` : ""}
                      {f.trackingUrl ? ` (${f.trackingUrl})` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {selectedOrderQuery.data && (selectedTrackingEventsQuery.data ?? []).length > 0 ? (
              <div className="detail-subcard">
                <h3>Carrier Tracking Timeline</h3>
                <ul style={{ margin: 0, paddingInlineStart: "1.1rem", fontSize: "0.8rem" }}>
                  {(selectedTrackingEventsQuery.data ?? []).map((ev) => (
                    <li key={ev.eventId} className="mono">
                      [{ev.deliveryStatus}] {ev.carrier} {ev.trackingNumber}
                      {ev.location ? ` · ${ev.location}` : ""}
                      {ev.description ? ` — ${ev.description}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          <aside className="detail-col" aria-label="Order summary and fulfillment actions">
            {selectedOrderQuery.data ? (
              <>
                <div className="detail-subcard">
                  <h3>Summary</h3>
                  <div className="saleor-list-item">
                    <span>Fulfillment</span>
                    <span className="badge">{selectedOrderQuery.data.fulfillmentStatus ?? "UNFULFILLED"}</span>
                  </div>
                  <div className="saleor-list-item">
                    <span>Current Gross</span>
                    <strong className="mono">
                      {formatMinorUnits(
                        selectedOrderQuery.data.totalGrossAmount,
                        selectedOrderQuery.data.currencyCode
                      )}
                    </strong>
                  </div>
                  {(selectedOrderQuery.data.pricing?.lines ?? []).length > 0 ? (
                    <div style={{ marginTop: "0.75rem" }} className="btn-row">
                      {selectedOrderQuery.data.pricing!.lines.map((ln) => (
                        <button
                          key={ln.lineId}
                          type="button"
                          className="btn"
                          style={{ inlineSize: "100%", justifyContent: "flex-start" }}
                          onClick={() =>
                            rmaMutation.mutate({
                              orderId: selectedOrderQuery.data!.orderId,
                              lineId: ln.lineId,
                            })
                          }
                        >
                          1u RMA ({ln.lineId}: {ln.variantId})
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="detail-subcard">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
                    <h3 style={{ margin: 0 }}>Invoices</h3>
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ minBlockSize: "28px", padding: "0.2rem 0.6rem", fontSize: "0.76rem" }}
                      disabled={issueInvoiceMutation.isPending}
                      onClick={() => issueInvoiceMutation.mutate(selectedOrderQuery.data!.orderId)}
                    >
                      {issueInvoiceMutation.isPending ? "Issuing..." : "Generate Invoice"}
                    </button>
                  </div>
                  {(selectedOrderInvoicesQuery.data ?? []).length === 0 ? (
                    <div className="kpi-meta">No invoices generated for this order yet.</div>
                  ) : (
                    <ul className="saleor-list">
                      {(selectedOrderInvoicesQuery.data ?? []).map((inv) => (
                        <li className="saleor-list-item" key={inv.invoiceId} style={{ flexWrap: "wrap", gap: "0.35rem" }}>
                          <div>
                            <div className="mono" style={{ fontSize: "0.76rem", fontWeight: 600 }}>
                              {inv.invoiceNumber}
                            </div>
                            <span className={`badge ${inv.status === "VOIDED" ? "badge-danger" : inv.docType === "CREDIT_NOTE" ? "badge-warn" : "badge-ok"}`}>
                              {inv.docType === "CREDIT_NOTE" ? "CN" : inv.status}
                            </span>
                          </div>
                          <div className="btn-row" style={{ gap: "0.3rem" }}>
                            <a
                              href={`/api/admin/invoices/${encodeURIComponent(inv.invoiceId)}/print`}
                              target="_blank"
                              rel="noreferrer"
                              className="btn"
                              style={{ minBlockSize: "26px", padding: "0.15rem 0.5rem", fontSize: "0.72rem" }}
                            >
                              Print / PDF
                            </a>
                            {inv.docType === "INVOICE" && inv.status !== "VOIDED" ? (
                              <button
                                type="button"
                                className="btn"
                                style={{ minBlockSize: "26px", padding: "0.15rem 0.5rem", fontSize: "0.72rem" }}
                                disabled={issueCreditNoteMutation.isPending}
                                onClick={() =>
                                  issueCreditNoteMutation.mutate({
                                    orderId: inv.orderId,
                                    parentInvoiceId: inv.invoiceId,
                                    reason: "Order detail credit note",
                                  })
                                }
                              >
                                Credit Note
                              </button>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {(selectedOrderQuery.data.fulfillmentStatus ?? "UNFULFILLED") === "UNFULFILLED" ||
                selectedOrderQuery.data.fulfillmentStatus === "PARTIALLY_FULFILLED" ? (
                  <div className="detail-subcard">
                    <h3>Fulfillment &amp; Cancel</h3>
                    <div className="field" style={{ marginBottom: "0.6rem" }}>
                      <label htmlFor="oms-wh">Warehouse ID (optional)</label>
                      <input
                        id="oms-wh"
                        value={fulfillWarehouseId}
                        onChange={(e) => setFulfillWarehouseId(e.target.value)}
                        placeholder="blank = all remaining"
                      />
                    </div>
                    <div className="field" style={{ marginBottom: "0.6rem" }}>
                      <label htmlFor="oms-carrier">Carrier</label>
                      <input id="oms-carrier" value={carrier} onChange={(e) => setCarrier(e.target.value)} />
                    </div>
                    <div className="field" style={{ marginBottom: "0.6rem" }}>
                      <label htmlFor="oms-tracking">Tracking Number</label>
                      <input id="oms-tracking" value={trackingNumber} onChange={(e) => setTrackingNumber(e.target.value)} />
                    </div>
                    <div className="field" style={{ marginBottom: "0.6rem" }}>
                      <label htmlFor="oms-tracking-url">Tracking URL (optional)</label>
                      <input id="oms-tracking-url" value={trackingUrl} onChange={(e) => setTrackingUrl(e.target.value)} placeholder="https://track.carrier.example/..." />
                    </div>
                    {(selectedOrderQuery.data.fulfillmentStatus ?? "UNFULFILLED") === "UNFULFILLED" ? (
                      <div className="field" style={{ marginBottom: "0.75rem" }}>
                        <label htmlFor="oms-cancel-reason">Cancellation Reason</label>
                        <input id="oms-cancel-reason" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
                      </div>
                    ) : null}
                    <div className="btn-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={fulfillMutation.isPending}
                        onClick={() => fulfillMutation.mutate(selectedOrderQuery.data!.orderId)}
                      >
                        {fulfillMutation.isPending ? "Dispatching..." : "Dispatch Parcel"}
                      </button>
                      {(selectedOrderQuery.data.fulfillmentStatus ?? "UNFULFILLED") === "UNFULFILLED" ? (
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={cancelMutation.isPending}
                          onClick={() => setConfirmCancelOrderId(selectedOrderQuery.data!.orderId)}
                        >
                          {cancelMutation.isPending ? "Cancelling..." : "Cancel Order"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="detail-subcard">
                <span className="kpi-meta">Loading order details...</span>
              </div>
            )}
          </aside>
        </div>
      </LightDismissDialog>

      <ConfirmDialog
        open={Boolean(confirmRejectRmaId)}
        title="Reject customer request?"
        description="This closes the self-service request without issuing a refund or cancelling the order."
        confirmLabel="Reject Request"
        destructive
        pending={decideRmaMutation.isPending}
        onCancel={() => setConfirmRejectRmaId(null)}
        onConfirm={() => {
          if (confirmRejectRmaId) {
            decideRmaMutation.mutate({
              requestId: confirmRejectRmaId,
              decision: "REJECTED",
            });
            toast.info(`Rejecting request ${confirmRejectRmaId}...`);
            setConfirmRejectRmaId(null);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(confirmCancelOrderId)}
        title="Cancel this order?"
        description="This executes the cancellation Saga, releases unfulfilled stock allocations, and voids/refunds captured payment."
        confirmLabel="Confirm Cancellation"
        destructive
        pending={cancelMutation.isPending}
        onCancel={() => setConfirmCancelOrderId(null)}
        onConfirm={() => {
          if (confirmCancelOrderId) {
            cancelMutation.mutate(confirmCancelOrderId);
            toast.info(`Submitting cancellation for ${confirmCancelOrderId}...`);
            setConfirmCancelOrderId(null);
          }
        }}
      />
      <ConfirmDialog
        open={Boolean(confirmVoidInvoiceId)}
        title="Void this invoice?"
        description="Voiding preserves the sequential invoice number and audit trail while marking the document VOIDED."
        confirmLabel="Void Invoice"
        destructive
        pending={voidInvoiceMutation.isPending}
        onCancel={() => setConfirmVoidInvoiceId(null)}
        onConfirm={() => {
          if (confirmVoidInvoiceId) {
            voidInvoiceMutation.mutate({
              invoiceId: confirmVoidInvoiceId,
              reason: "Voided by administrator",
            });
            setConfirmVoidInvoiceId(null);
          }
        }}
      />
    </div>
  );
}
