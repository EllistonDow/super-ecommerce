import { useId, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { formatMinorUnits } from "../lib/money.ts";

export function CartsPaymentsPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const cartsCaptionId = useId();
  const piCaptionId = useId();
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const needle = searchQuery.trim().toLowerCase();

  const cartsQuery = useQuery({
    queryKey: ["carts", "listRecent"],
    queryFn: () => rpc.carts.listRecent(25),
  });

  const intentsQuery = useQuery({
    queryKey: ["payments", "listRecent"],
    queryFn: () => rpc.payments.listRecent(25),
  });

  const filteredCarts = (cartsQuery.data ?? []).filter((c) => {
    if (!needle) return true;
    return (
      c.cartId.toLowerCase().includes(needle) ||
      c.channelSlug.toLowerCase().includes(needle) ||
      (c.customerId ?? "").toLowerCase().includes(needle) ||
      (c.guestToken ?? "").toLowerCase().includes(needle) ||
      c.status.toLowerCase().includes(needle)
    );
  });

  const filteredIntents = (intentsQuery.data ?? []).filter((pi) => {
    if (!needle) return true;
    return (
      pi.paymentIntentId.toLowerCase().includes(needle) ||
      pi.providerMode.toLowerCase().includes(needle) ||
      pi.captureMethod.toLowerCase().includes(needle) ||
      pi.status.toLowerCase().includes(needle)
    );
  });

  const complete3dsMutation = useMutation({
    mutationFn: (piId: string) => rpc.payments.complete3ds(piId),
    onSuccess: (pi) => {
      setActionStatus(`3DS2 challenge completed for ${pi.paymentIntentId} -> ${pi.status}`);
      void queryClient.invalidateQueries({ queryKey: ["payments"] });
    },
    onError: (err) => {
      setActionStatus(`3DS2 action failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const captureMutation = useMutation({
    mutationFn: (piId: string) => rpc.payments.captureIntent(piId),
    onSuccess: (pi) => {
      setActionStatus(`Captured manual authorization for ${pi.paymentIntentId} -> ${pi.status}`);
      void queryClient.invalidateQueries({ queryKey: ["payments"] });
    },
    onError: (err) => {
      setActionStatus(`Capture failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>C-End Persistent Carts &amp; Stripe PaymentIntents</h1>
          <p>
            Multi-channel guest/member cart hydration and dual-mode Stripe 3DS2 / manual-capture
            state machine.
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => {
            void cartsQuery.refetch();
            void intentsQuery.refetch();
          }}
        >
          Refresh Carts &amp; Intents
        </button>
      </header>

      {actionStatus ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {actionStatus}
        </div>
      ) : null}

      <div className="list-card">
        <div className="list-card-toolbar">
          <input
            type="search"
            className="list-card-search"
            aria-label="Filter carts and payment intents"
            placeholder="Search cart ID, channel, owner, PaymentIntent, or status..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <span className="kpi-meta mono">
            {filteredCarts.length} carts · {filteredIntents.length} intents
          </span>
        </div>

        <div
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby={cartsCaptionId}
        >
          <table
            className="data-table"
            style={
              {
                "--col-2": '"Channel"',
                "--col-3": '"Owner"',
                "--col-4": '"Status"',
                "--col-5": '"Hydrated Gross"',
              } as CSSProperties
            }
          >
            <caption id={cartsCaptionId}>Persistent Multi-Channel Carts (PostgreSQL + Rust Pricing)</caption>
            <thead>
              <tr>
                <th scope="col">Cart ID</th>
                <th scope="col">Channel</th>
                <th scope="col">Owner</th>
                <th scope="col">Status</th>
                <th scope="col">Hydrated Gross</th>
              </tr>
            </thead>
            <tbody>
              {filteredCarts.length === 0 ? (
                <tr>
                  <th scope="row" className="mono">
                    NO_CARTS
                  </th>
                  <td colSpan={4}>
                    {needle ? "No carts match this filter." : "No persistent carts created yet."}
                  </td>
                </tr>
              ) : (
                filteredCarts.map((cart) => (
                  <tr key={cart.cartId}>
                    <th scope="row" className="mono">
                      {cart.cartId}
                    </th>
                    <td>{cart.channelSlug}</td>
                    <td className="mono">
                      {cart.customerId ?? (cart.guestToken ? `guest:${cart.guestToken}` : "anon")}
                    </td>
                    <td>
                      <span className={`badge ${cart.status === "ACTIVE" ? "badge-ok" : "badge-warn"}`}>
                        {cart.status}
                      </span>
                    </td>
                    <td className="mono">
                      {formatMinorUnits(cart.pricing.totalGrossAmount, cart.currencyCode)} (
                      {cart.lines.length} lines)
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby={piCaptionId}
        >
          <table
            className="data-table"
            style={
              {
                "--col-2": '"Mode"',
                "--col-3": '"Status"',
                "--col-4": '"Amount"',
                "--col-5": '"Action"',
              } as CSSProperties
            }
          >
            <caption id={piCaptionId}>Stripe PaymentIntents State Machine</caption>
            <thead>
              <tr>
                <th scope="col">PaymentIntent ID</th>
                <th scope="col">Mode / Method</th>
                <th scope="col">Status</th>
                <th scope="col">Amount / Captured</th>
                <th scope="col">Operator Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredIntents.length === 0 ? (
                <tr>
                  <th scope="row" className="mono">
                    NO_INTENTS
                  </th>
                  <td colSpan={4}>
                    {needle ? "No PaymentIntents match this filter." : "No PaymentIntents recorded yet."}
                  </td>
                </tr>
              ) : (
                filteredIntents.map((pi) => (
                  <tr key={pi.paymentIntentId}>
                    <th scope="row" className="mono">
                      {pi.paymentIntentId}
                    </th>
                    <td>
                      {pi.providerMode} ({pi.captureMethod})
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          pi.status === "succeeded"
                            ? "badge-ok"
                            : pi.status.startsWith("requires_")
                              ? "badge-warn"
                              : "badge-danger"
                        }`}
                      >
                        {pi.status}
                      </span>
                    </td>
                    <td className="mono">
                      {formatMinorUnits(pi.amount, pi.currencyCode)} / rcvd{" "}
                      {formatMinorUnits(pi.amountReceived, pi.currencyCode)}
                    </td>
                    <td>
                      {pi.status === "requires_action" ? (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => complete3dsMutation.mutate(pi.paymentIntentId)}
                        >
                          Complete 3DS2
                        </button>
                      ) : pi.status === "requires_capture" ? (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => captureMutation.mutate(pi.paymentIntentId)}
                        >
                          Capture Funds
                        </button>
                      ) : (
                        <span className="kpi-meta">Settled</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
