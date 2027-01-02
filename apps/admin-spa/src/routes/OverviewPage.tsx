import { useEffect, useId, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";
import { formatMinorUnits } from "../lib/money.ts";

interface LiveSseItem {
  readonly id: string;
  readonly type: string;
  readonly channel: string;
  readonly summary: string;
  readonly timestampIso: string;
}

export function OverviewPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const ledgerCaptionId = useId();
  const skuCaptionId = useId();
  const channelsCaptionId = useId();
  const sseCaptionId = useId();

  const [currencyCode, setCurrencyCode] = useState("USD");
  const [channelDialogOpen, setChannelDialogOpen] = useState(false);
  const [channelSlug, setChannelSlug] = useState("us-retail");
  const [channelName, setChannelName] = useState("US Retail Store");
  const [channelCurrency, setChannelCurrency] = useState("USD");
  const [channelCountry, setChannelCountry] = useState("US");
  const [channelTaxMode, setChannelTaxMode] = useState<"TAX_EXCLUSIVE" | "TAX_INCLUSIVE">(
    "TAX_EXCLUSIVE"
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [sseEnabled, setSseEnabled] = useState(false);
  const [sseEvents, setSseEvents] = useState<LiveSseItem[]>([]);
  const [metricsSnapshot, setMetricsSnapshot] = useState<string>("");

  useEffect(() => {
    if (!sseEnabled || typeof EventSource === "undefined") return;
    const source = new EventSource("/api/admin/events");
    const onMessage = (event: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(event.data) as LiveSseItem;
        setSseEvents((prev) => [parsed, ...prev.filter((item) => item.id !== parsed.id)].slice(0, 20));
      } catch {
        // Ignore malformed frame
      }
    };
    source.onmessage = onMessage;
    source.addEventListener("rpc.checkout.complete", onMessage);
    source.addEventListener("rpc.orders.edit", onMessage);
    source.addEventListener("rpc.orders.fulfill", onMessage);
    source.addEventListener("rpc.orders.cancel", onMessage);
    source.addEventListener("rpc.b2b.decidePo", onMessage);
    source.addEventListener("rpc.pim.sync", onMessage);
    source.addEventListener("rpc.discounts.upsertVoucher", onMessage);
    source.addEventListener("webhook.stripe", onMessage);
    return () => {
      source.close();
    };
  }, [sseEnabled]);

  const metricsMutation = useMutation({
    mutationFn: () => rpc.getMetricsText(),
    onSuccess: (text) => setMetricsSnapshot(text),
    onError: (err) => {
      setStatusMessage(`Metrics fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const healthQuery = useQuery({
    queryKey: ["healthz"],
    queryFn: () => rpc.getHealth(),
  });

  const trialBalanceQuery = useQuery({
    queryKey: ["ledger", "trialBalance", currencyCode],
    queryFn: () => rpc.ledger.getTrialBalance(currencyCode),
  });

  const skuAnalyticsQuery = useQuery({
    queryKey: ["orders", "analyticsBySku"],
    queryFn: () => rpc.orders.analyticsBySku(),
  });

  const channelsQuery = useQuery({
    queryKey: ["channels", "list"],
    queryFn: () => rpc.channels.list(true),
  });

  const biMetricsQuery = useQuery({
    queryKey: ["analytics", "b2cMetrics", currencyCode],
    queryFn: () => rpc.analytics.getB2cMetrics({ currencyCode }),
  });

  const upsertChannelMutation = useMutation({
    mutationFn: () =>
      rpc.channels.upsert({
        slug: channelSlug,
        name: channelName,
        currencyCode: channelCurrency,
        defaultCountry: channelCountry,
        taxInclusionMode: channelTaxMode,
      }),
    onSuccess: (ch) => {
      setStatusMessage(
        `Saved sales channel ${ch.slug} (${ch.currencyCode}, ${ch.taxInclusionMode})`
      );
      setChannelDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["channels"] });
    },
    onError: (err) => {
      setStatusMessage(
        `Channel update failed: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  function handleChannelSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    upsertChannelMutation.mutate();
  }

  const tb = trialBalanceQuery.data;
  const bi = biMetricsQuery.data;
  const skuRows = skuAnalyticsQuery.data ?? [];
  const channels = channelsQuery.data ?? [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Operations & Double-Entry Subledger</h1>
          <p>
            Real-time financial trial balance, normalized SQL SKU revenue telemetry, and Rust
            kernel readiness.
          </p>
        </div>
        <div className="btn-row">
          <label htmlFor="overview-currency-select" className="visually-hidden">
            Subledger Currency
          </label>
          <select
            id="overview-currency-select"
            className="btn"
            value={currencyCode}
            onChange={(e) => setCurrencyCode(e.target.value)}
          >
            <option value="USD">USD Ledger</option>
            <option value="EUR">EUR Ledger</option>
            <option value="GBP">GBP Ledger</option>
            <option value="JPY">JPY Ledger</option>
            <option value="KWD">KWD Ledger</option>
          </select>
          <span className={`badge ${tb?.isBalanced !== false ? "badge-ok" : "badge-danger"}`}>
            {tb?.isBalanced !== false ? "Subledger Balanced (Dr == Cr)" : "Ledger Out of Balance"}
          </span>
          <button
            type="button"
            className="btn"
            onClick={() => setChannelDialogOpen(true)}
          >
            Configure Channel
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void healthQuery.refetch();
              void trialBalanceQuery.refetch();
              void skuAnalyticsQuery.refetch();
              void channelsQuery.refetch();
              void biMetricsQuery.refetch();
            }}
          >
            Refresh Telemetry
          </button>
        </div>
      </header>

      {statusMessage ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusMessage}
        </div>
      ) : null}

      <div className="overview-grid">
        <div className="overview-col">
          <section className="kpi-grid" aria-label="Key Financial and Engine Indicators">
            <div className="card">
              <div className="kpi-label">B2C GMV &amp; AOV</div>
              <div className="kpi-value">
                {bi ? formatMinorUnits(bi.gmvGrossMinor, bi.currencyCode) : "USD 0.00"}
              </div>
              <div className="kpi-meta">
                AOV: {bi ? formatMinorUnits(bi.aovMinor, bi.currencyCode) : "USD 0.00"} ·{" "}
                {bi?.orderCount ?? 0} orders ({bi?.guestOrderCount ?? 0} guest /{" "}
                {bi?.memberOrderCount ?? 0} member)
              </div>
            </div>
            <div className="card">
              <div className="kpi-label">Grand Total Debits</div>
              <div className="kpi-value">
                {tb ? formatMinorUnits(tb.grandTotalDebits, tb.currencyCode) : "USD 0.00"}
              </div>
              <div className="kpi-meta">Immutable journal postings</div>
            </div>
            <div className="card">
              <div className="kpi-label">Grand Total Credits</div>
              <div className="kpi-value">
                {tb ? formatMinorUnits(tb.grandTotalCredits, tb.currencyCode) : "USD 0.00"}
              </div>
              <div className="kpi-meta">Zero-float BigInt accounting</div>
            </div>
            <div className="card">
              <div className="kpi-label">Conversion &amp; Return Rate</div>
              <div className="kpi-value">
                {bi ? `${(bi.conversionRateBps / 100).toFixed(1)}%` : "0.0%"} CVR
              </div>
              <div className="kpi-meta">
                Return Rate: {bi ? `${(bi.returnRateBps / 100).toFixed(1)}%` : "0.0%"}
                {bi?.estimatedGrossMarginBps !== null && bi?.estimatedGrossMarginBps !== undefined
                  ? ` · Gross Margin: ${(bi.estimatedGrossMarginBps / 100).toFixed(1)}%`
                  : ""}
              </div>
            </div>
          </section>

          {skuRows.length > 0 ? (() => {
            const topSkus = skuRows.slice(0, 6);
            const maxGross = topSkus.reduce((max, row) => {
              const val = BigInt(row.totalGrossAmount || "0");
              return val > max ? val : max;
            }, 1n);
            return (
              <section className="card chart-card" aria-label="SKU Revenue Distribution Chart">
                <div className="chart-header">
                  <h2>Top SKU Gross Revenue ({currencyCode})</h2>
                  <span className="kpi-meta">Zero-float BigInt proportional bars</span>
                </div>
                <svg
                  className="chart-svg"
                  viewBox="0 0 600 180"
                  role="img"
                  aria-label="Bar chart showing top SKU gross revenue"
                >
                  {topSkus.map((row, idx) => {
                    const val = BigInt(row.totalGrossAmount || "0");
                    const ratioBp = Number((val * 1000n) / (maxGross > 0n ? maxGross : 1n));
                    const barHeight = Math.max(6, Math.round((ratioBp / 1000) * 116));
                    const slotW = 600 / topSkus.length;
                    const barW = Math.min(56, slotW * 0.56);
                    const x = idx * slotW + (slotW - barW) / 2;
                    const y = 138 - barHeight;
                    const label =
                      row.variantId.length > 14 ? `${row.variantId.slice(0, 12)}…` : row.variantId;
                    return (
                      <g key={`${row.variantId}:${row.channelSlug}`}>
                        <rect
                          x={x}
                          y={y}
                          width={barW}
                          height={barHeight}
                          rx={5}
                          fill="var(--accent-chart)"
                          opacity={0.92}
                        />
                        <text
                          x={x + barW / 2}
                          y={156}
                          textAnchor="middle"
                          fontSize="10"
                          fill="var(--text-muted)"
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {label}
                        </text>
                        <text
                          x={x + barW / 2}
                          y={Math.max(12, y - 6)}
                          textAnchor="middle"
                          fontSize="10"
                          fill="var(--text-primary)"
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {formatMinorUnits(row.totalGrossAmount, row.currencyCode)}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </section>
            );
          })() : null}

          <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby={ledgerCaptionId}>
            <table
              className="data-table"
              style={
                {
                  "--col-2": '"Normal"',
                  "--col-3": '"Debits"',
                  "--col-4": '"Credits"',
                  "--col-5": '"Net Balance"',
                } as CSSProperties
              }
            >
              <caption id={ledgerCaptionId}>Double-Entry Subledger Trial Balance ({currencyCode})</caption>
              <thead>
                <tr>
                  <th scope="col">Account Code</th>
                  <th scope="col">Normal</th>
                  <th scope="col">Debits</th>
                  <th scope="col">Credits</th>
                  <th scope="col">Net Balance</th>
                </tr>
              </thead>
              <tbody>
                {(tb?.accounts ?? []).length === 0 ? (
                  <tr>
                    <th scope="row" className="mono">
                      NO_POSTINGS_YET
                    </th>
                    <td colSpan={4}>Complete a checkout or OMS order edit to record journal entries.</td>
                  </tr>
                ) : (
                  tb!.accounts.map((acc) => (
                    <tr key={acc.accountCode}>
                      <th scope="row" className="mono">
                        {acc.accountCode}
                      </th>
                      <td>
                        <span className="badge">{acc.normalBalance}</span>
                      </td>
                      <td className="mono">{formatMinorUnits(acc.debitTotal, tb!.currencyCode)}</td>
                      <td className="mono">{formatMinorUnits(acc.creditTotal, tb!.currencyCode)}</td>
                      <td className="mono">{formatMinorUnits(acc.netBalance, tb!.currencyCode)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <aside className="overview-col" aria-label="Store health and shortcuts">
          <section className="card">
            <div className="card-title-row">
              <h2>Engine &amp; Storage</h2>
              <span className="badge badge-ok">{healthQuery.data?.status ?? "ok"}</span>
            </div>
            <div className="kpi-value" style={{ marginTop: 0 }}>
              {healthQuery.data?.version ?? "0.19.0"}
            </div>
            <div className="kpi-meta">
              DB: {healthQuery.data?.database ?? "loading"} ({healthQuery.data?.pgVersion ?? "Offline AST / PG17"})
            </div>
            <div className="kpi-meta">Active Revenue SKUs: {skuRows.length}</div>
          </section>

          <section className="card">
            <div className="card-title-row">
              <h2>Top Products</h2>
              <a href="/admin-spa/catalog" style={{ fontSize: "0.78rem", color: "var(--accent-chart)", textDecoration: "none", fontWeight: 550 }}>
                Catalog →
              </a>
            </div>
            {skuRows.length === 0 ? (
              <div className="kpi-meta">No SKU revenue rows recorded yet.</div>
            ) : (
              <ul className="saleor-list">
                {skuRows.slice(0, 5).map((row) => (
                  <li className="saleor-list-item" key={`${row.channelSlug}:${row.variantId}`}>
                    <div style={{ minInlineSize: 0 }}>
                      <div className="mono" style={{ fontSize: "0.78rem", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" }}>
                        {row.variantId}
                      </div>
                      <div style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                        {row.channelSlug} · {row.unitsSold} units sold
                      </div>
                    </div>
                    <strong className="mono" style={{ fontSize: "0.8rem" }}>
                      {formatMinorUnits(row.totalGrossAmount, row.currencyCode)}
                    </strong>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card">
            <div className="card-title-row">
              <h2>Sales Channels</h2>
              <span className="badge">{channels.length}</span>
            </div>
            {channels.length === 0 ? (
              <div className="kpi-meta">No sales channels configured yet.</div>
            ) : (
              <ul className="saleor-list">
                {channels.map((ch) => (
                  <li className="saleor-list-item" key={ch.slug}>
                    <div>
                      <div style={{ fontWeight: 550 }}>{ch.name}</div>
                      <div className="mono" style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                        {ch.slug} · {ch.currencyCode}
                      </div>
                    </div>
                    <span className={`badge ${ch.isActive ? "badge-ok" : "badge-warn"}`}>
                      {ch.isActive ? "ACTIVE" : "INACTIVE"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card">
            <div className="card-title-row">
              <h2>Quick Actions</h2>
            </div>
            <ul className="saleor-list">
              <li className="saleor-list-item">
                <a href="/admin-spa/orders">Orders &amp; RMA Queue</a>
                <span aria-hidden="true">→</span>
              </li>
              <li className="saleor-list-item">
                <a href="/admin-spa/catalog">Products &amp; Media Library</a>
                <span aria-hidden="true">→</span>
              </li>
              <li className="saleor-list-item">
                <a href="/admin-spa/customers">Customers, GDPR &amp; RBAC</a>
                <span aria-hidden="true">→</span>
              </li>
              <li className="saleor-list-item">
                <a href="/admin-spa/discounts">Vouchers &amp; Gift Cards</a>
                <span aria-hidden="true">→</span>
              </li>
            </ul>
          </section>
        </aside>
      </div>

      <div style={{ marginTop: "1.5rem" }} className="table-wrapper" tabIndex={0} role="region" aria-labelledby={skuCaptionId}>
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Channel"',
              "--col-3": '"Units Sold"',
              "--col-4": '"Net Revenue"',
              "--col-5": '"Gross Revenue"',
            } as CSSProperties
          }
        >
          <caption id={skuCaptionId}>Normalized SKU Revenue & Tax Aggregation (order_lines)</caption>
          <thead>
            <tr>
              <th scope="col">Variant SKU</th>
              <th scope="col">Channel</th>
              <th scope="col">Units Sold</th>
              <th scope="col">Net Revenue</th>
              <th scope="col">Gross Revenue</th>
            </tr>
          </thead>
          <tbody>
            {skuRows.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  EMPTY
                </th>
                <td colSpan={4}>No SKU revenue rows recorded yet.</td>
              </tr>
            ) : (
              skuRows.map((row) => (
                <tr key={`${row.channelSlug}:${row.variantId}:${row.currencyCode}`}>
                  <th scope="row" className="mono">
                    {row.variantId}
                  </th>
                  <td>{row.channelSlug}</td>
                  <td className="mono">{row.unitsSold}</td>
                  <td className="mono">{formatMinorUnits(row.totalNetAmount, row.currencyCode)}</td>
                  <td className="mono">{formatMinorUnits(row.totalGrossAmount, row.currencyCode)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div style={{ marginTop: "1.5rem" }} className="table-wrapper" tabIndex={0} role="region" aria-labelledby={channelsCaptionId}>
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Name"',
              "--col-3": '"Currency / Tax"',
              "--col-4": '"MSI Mode"',
              "--col-5": '"Status"',
            } as CSSProperties
          }
        >
          <caption id={channelsCaptionId}>Channel-First Storefronts &amp; Financial Policies</caption>
          <thead>
            <tr>
              <th scope="col">Channel Slug</th>
              <th scope="col">Name</th>
              <th scope="col">Currency &amp; Tax</th>
              <th scope="col">Stock &amp; Allocation</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {channels.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_CHANNELS
                </th>
                <td colSpan={4}>No sales channels configured yet.</td>
              </tr>
            ) : (
              channels.map((ch) => (
                <tr key={ch.slug}>
                  <th scope="row" className="mono">
                    {ch.slug}
                  </th>
                  <td>{ch.name}</td>
                  <td className="mono">
                    {ch.currencyCode} ({ch.defaultCountry}) · {ch.taxInclusionMode}
                  </td>
                  <td className="mono">{ch.stockAvailabilityMode}</td>
                  <td>
                    <span className={`badge ${ch.isActive ? "badge-ok" : "badge-warn"}`}>
                      {ch.isActive ? "ACTIVE" : "INACTIVE"}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <section className="card" style={{ marginTop: "1.5rem" }}>
        <div className="page-header">
          <div>
            <h2 style={{ margin: 0, fontSize: "1.1rem" }}>
              Live Telemetry Stream (SSE) &amp; Prometheus Metrics
            </h2>
            <p>
              Real-time <code>/api/admin/events</code> operational stream and{" "}
              <code>/metrics</code> Prometheus exposition diagnostics.
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className={`btn ${sseEnabled ? "btn-primary" : ""}`}
              onClick={() => setSseEnabled((prev) => !prev)}
            >
              {sseEnabled ? "Disconnect SSE Stream" : "Connect SSE Stream"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={metricsMutation.isPending}
              onClick={() => metricsMutation.mutate()}
            >
              Fetch /metrics Snapshot
            </button>
          </div>
        </div>

        <div
          style={{ marginTop: "1rem" }}
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby={sseCaptionId}
        >
          <table
            className="data-table"
            style={
              {
                "--col-2": '"Channel"',
                "--col-3": '"Summary"',
                "--col-4": '"Timestamp"',
                "--col-5": '"ID"',
              } as CSSProperties
            }
          >
            <caption id={sseCaptionId}>Live Admin SSE Event Stream</caption>
            <thead>
              <tr>
                <th scope="col">Event Type</th>
                <th scope="col">Channel</th>
                <th scope="col">Summary</th>
                <th scope="col">Timestamp</th>
                <th scope="col">Event ID</th>
              </tr>
            </thead>
            <tbody>
              {sseEvents.length === 0 ? (
                <tr>
                  <th scope="row" className="mono">
                    {sseEnabled ? "LISTENING" : "IDLE"}
                  </th>
                  <td colSpan={4}>
                    {sseEnabled
                      ? "Connected to /api/admin/events; waiting for live commerce mutations."
                      : "Click Connect SSE Stream to watch live checkouts, OMS edits, and webhooks."}
                  </td>
                </tr>
              ) : (
                sseEvents.map((ev) => (
                  <tr key={ev.id}>
                    <th scope="row" className="mono">
                      {ev.type}
                    </th>
                    <td className="mono">{ev.channel}</td>
                    <td>{ev.summary}</td>
                    <td className="mono">{ev.timestampIso}</td>
                    <td className="mono">{ev.id}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {metricsSnapshot ? (
          <pre className="code-block" style={{ marginTop: "1rem", maxBlockSize: "240px" }}>
            <code>{metricsSnapshot}</code>
          </pre>
        ) : null}
      </section>

      <LightDismissDialog
        open={channelDialogOpen}
        title="Configure Sales Channel"
        onClose={() => setChannelDialogOpen(false)}
      >
        <form onSubmit={handleChannelSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="ch-slug">Channel Slug</label>
            <input
              id="ch-slug"
              value={channelSlug}
              onChange={(e) => setChannelSlug(e.target.value.toLowerCase())}
              required
              pattern="[a-z0-9][a-z0-9-]{1,62}"
            />
            <span className="error-msg">Lowercase letters, numbers, and hyphens only.</span>
          </div>
          <div className="field">
            <label htmlFor="ch-name">Channel Name</label>
            <input
              id="ch-name"
              value={channelName}
              onChange={(e) => setChannelName(e.target.value)}
              required
              minLength={2}
            />
            <span className="error-msg">Channel name is required.</span>
          </div>
          <div className="field">
            <label htmlFor="ch-currency">Currency (ISO-4217)</label>
            <input
              id="ch-currency"
              value={channelCurrency}
              onChange={(e) => setChannelCurrency(e.target.value.toUpperCase())}
              required
              pattern="[A-Z]{3}"
            />
            <span className="error-msg">3-letter ISO-4217 code (e.g. USD, EUR).</span>
          </div>
          <div className="field">
            <label htmlFor="ch-country">Country (ISO-3166)</label>
            <input
              id="ch-country"
              value={channelCountry}
              onChange={(e) => setChannelCountry(e.target.value.toUpperCase())}
              required
              pattern="[A-Z]{2}"
            />
            <span className="error-msg">2-letter country code (e.g. US, DE).</span>
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="ch-tax-mode">Tax Inclusion Mode</label>
            <select
              id="ch-tax-mode"
              value={channelTaxMode}
              onChange={(e) =>
                setChannelTaxMode(
                  e.target.value === "TAX_INCLUSIVE" ? "TAX_INCLUSIVE" : "TAX_EXCLUSIVE"
                )
              }
            >
              <option value="TAX_EXCLUSIVE">TAX_EXCLUSIVE (US / B2B)</option>
              <option value="TAX_INCLUSIVE">TAX_INCLUSIVE (EU VAT)</option>
            </select>
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertChannelMutation.isPending}
            >
              Save Channel Configuration
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
