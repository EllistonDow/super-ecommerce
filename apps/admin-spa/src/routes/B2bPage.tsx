import { useId, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { formatMinorUnits } from "../lib/money.ts";

export function B2bPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const companiesCaptionId = useId();
  const poCaptionId = useId();
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [approverId, setApproverId] = useState<string>("buyer_cto_1");

  const companiesQuery = useQuery({
    queryKey: ["b2b", "listCompanies"],
    queryFn: () => rpc.b2b.listCompanies(),
  });

  const posQuery = useQuery({
    queryKey: ["b2b", "listPurchaseOrders"],
    queryFn: () => rpc.b2b.listPurchaseOrders(30),
  });

  const decidePoMutation = useMutation({
    mutationFn: (params: { poId: string; decision: "APPROVE" | "REJECT" }) =>
      rpc.b2b.decidePo({
        idempotencyKey: `spa_po_decide_${params.poId}_${params.decision}_${Date.now()}`,
        poId: params.poId,
        approverId: approverId.trim() || "buyer_cto_1",
        decision: params.decision,
      }),
    onSuccess: (res, vars) => {
      const orderSuffix = res.order?.orderId ? ` -> Order ${res.order.orderId}` : "";
      setStatusMessage(
        `Purchase Order ${res.purchaseOrder.poNumber} ${vars.decision === "APPROVE" ? "approved" : "rejected"} (${res.purchaseOrder.status})${orderSuffix}`
      );
      void queryClient.invalidateQueries({ queryKey: ["b2b"] });
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (err) => {
      setStatusMessage(`PO decision failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const companies = companiesQuery.data ?? [];
  const purchaseOrders = posQuery.data ?? [];
  const pendingCount = purchaseOrders.filter((po) => po.status === "PENDING_APPROVAL").length;
  const approvedCount = purchaseOrders.filter(
    (po) => po.status === "APPROVED_AUTO" || po.status === "APPROVED_BY_SUPERVISOR"
  ).length;

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>B2B Enterprise Credit &amp; PO Approval Studio</h1>
          <p>
            Corporate Net-30/Net-60 credit pools, tax-exemption verification, 72-hour MSI
            reservation holds, and supervisory purchase order approvals.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            onClick={() => {
              void companiesQuery.refetch();
              void posQuery.refetch();
            }}
          >
            Refresh B2B Ledger
          </button>
        </div>
      </header>

      <section className="kpi-grid" style={{ marginTop: "1.25rem" }}>
        <div className="card">
          <div className="kpi-label">ENTERPRISE ACCOUNTS</div>
          <div className="kpi-value">{companies.length}</div>
          <div className="kpi-meta">Active corporate credit pools</div>
        </div>
        <div className="card">
          <div className="kpi-label">PENDING SUPERVISOR APPROVAL</div>
          <div className="kpi-value">{pendingCount}</div>
          <div className="kpi-meta">72h MSI hold active awaiting sign-off</div>
        </div>
        <div className="card">
          <div className="kpi-label">APPROVED PURCHASE ORDERS</div>
          <div className="kpi-value">{approvedCount}</div>
          <div className="kpi-meta">Settled via Auto-Approve or Supervisor Saga</div>
        </div>
      </section>

      <section className="card" style={{ marginTop: "1.25rem" }}>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="b2b-approver-id">Acting Approver / Supervisor ID</label>
            <input
              id="b2b-approver-id"
              value={approverId}
              onChange={(e) => setApproverId(e.target.value)}
              required
              pattern="[A-Za-z0-9_.-]{2,64}"
            />
            <span className="hint">Must be an APPROVER or COMPANY_ADMIN member ID.</span>
            <span className="error-msg">Enter a valid approver identifier.</span>
          </div>
        </div>
      </section>

      {statusMessage ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusMessage}
        </div>
      ) : null}

      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={companiesCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Terms / Tax"',
              "--col-3": '"Credit Limit"',
              "--col-4": '"Used / Reserved"',
              "--col-5": '"Contract Discount"',
            } as CSSProperties
          }
        >
          <caption id={companiesCaptionId}>B2B Enterprise Companies &amp; Net-Terms Credit Pools</caption>
          <thead>
            <tr>
              <th scope="col">Company</th>
              <th scope="col">Terms &amp; Tax Status</th>
              <th scope="col">Credit Limit</th>
              <th scope="col">Used / Reserved</th>
              <th scope="col">Contract Tier</th>
            </tr>
          </thead>
          <tbody>
            {companies.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_COMPANIES
                </th>
                <td colSpan={4}>No B2B enterprise companies seeded.</td>
              </tr>
            ) : (
              companies.map((c) => (
                <tr key={c.companyId}>
                  <th scope="row">
                    <div>{c.name}</div>
                    <div className="mono" style={{ fontSize: "0.76rem", opacity: 0.75 }}>
                      {c.companyId} · {c.taxId}
                    </div>
                  </th>
                  <td>
                    <span className="badge">{c.paymentTerms}</span>{" "}
                    <span className={`badge ${c.taxExemptVerified ? "badge-ok" : "badge-warn"}`}>
                      {c.taxExemptVerified ? "Tax Exempt Verified" : "Taxable"}
                    </span>
                  </td>
                  <td className="mono">{formatMinorUnits(c.creditLimit, c.currencyCode)}</td>
                  <td className="mono">
                    {formatMinorUnits(c.creditUsed, c.currencyCode)} used /{" "}
                    {formatMinorUnits(c.creditReserved, c.currencyCode)} rsv
                  </td>
                  <td className="mono">{c.contractDiscountBps} bps</td>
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
        aria-labelledby={poCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Company / Buyer"',
              "--col-3": '"Status"',
              "--col-4": '"Total Gross"',
              "--col-5": '"Action"',
            } as CSSProperties
          }
        >
          <caption id={poCaptionId}>Purchase Order Approval Queue</caption>
          <thead>
            <tr>
              <th scope="col">PO Number</th>
              <th scope="col">Company &amp; Buyer</th>
              <th scope="col">Status</th>
              <th scope="col">Total Gross</th>
              <th scope="col">Approval Decision</th>
            </tr>
          </thead>
          <tbody>
            {purchaseOrders.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_POS
                </th>
                <td colSpan={4}>No B2B purchase orders submitted yet.</td>
              </tr>
            ) : (
              purchaseOrders.map((po) => (
                <tr key={po.poId}>
                  <th scope="row" className="mono">
                    <div>{po.poNumber}</div>
                    <div style={{ fontSize: "0.75rem", opacity: 0.75 }}>{po.poId}</div>
                  </th>
                  <td>
                    <div>{po.companyName}</div>
                    <div style={{ fontSize: "0.78rem", opacity: 0.8 }}>
                      {po.costCenterName} · {po.buyerName} ({po.buyerRole})
                    </div>
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        po.status.startsWith("APPROVED")
                          ? "badge-ok"
                          : po.status === "PENDING_APPROVAL"
                            ? "badge-warn"
                            : "badge-danger"
                      }`}
                    >
                      {po.status}
                    </span>
                  </td>
                  <td className="mono">
                    {formatMinorUnits(po.pricing.totalGrossAmount, po.pricing.currencyCode)}
                  </td>
                  <td>
                    {po.status === "PENDING_APPROVAL" ? (
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={decidePoMutation.isPending}
                          onClick={() =>
                            decidePoMutation.mutate({ poId: po.poId, decision: "APPROVE" })
                          }
                        >
                          Approve PO
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={decidePoMutation.isPending}
                          onClick={() =>
                            decidePoMutation.mutate({ poId: po.poId, decision: "REJECT" })
                          }
                        >
                          Reject
                        </button>
                      </div>
                    ) : (
                      <span className="mono">{po.orderId ?? po.approverName ?? "Resolved"}</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
