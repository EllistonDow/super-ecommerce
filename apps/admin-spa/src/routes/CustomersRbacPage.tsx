import { useId, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient, CustomerSummaryDto } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { useToast } from "../components/Toast.tsx";
import { formatMinorUnits, parseDecimalToMinorUnits } from "../lib/money.ts";

type CustomersTab = "customers" | "subscriptions" | "rbac";

const ALL_ADMIN_PERMISSIONS = [
  "cockpit:read",
  "msi:route_and_sync",
  "mcp:diagnose",
  "saga:execute_checkout",
  "configurator:deploy_dag",
  "chaos:inject_faults",
  "finance:audit_webhooks",
] as const;

export function CustomersRbacPage({
  rpc,
  initialTab = "customers",
}: {
  readonly rpc: AdminRpcClient;
  readonly initialTab?: CustomersTab;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const customersCaptionId = useId();
  const subsCaptionId = useId();
  const rolesCaptionId = useId();
  const auditCaptionId = useId();

  const [activeTab, setActiveTab] = useState<CustomersTab>(initialTab);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [creditTarget, setCreditTarget] = useState<CustomerSummaryDto | null>(null);
  const [creditDecimal, setCreditDecimal] = useState("25.00");
  const [creditReason, setCreditReason] = useState("ADMIN_GOODWILL_CREDIT");
  const [creditError, setCreditError] = useState<string | null>(null);

  const [gdprExportBundle, setGdprExportBundle] = useState<{
    readonly customerId: string;
    readonly json: string;
  } | null>(null);
  const [gdprAnonymizeTarget, setGdprAnonymizeTarget] = useState<CustomerSummaryDto | null>(null);

  const [roleDialogOpen, setRoleDialogOpen] = useState(false);
  const [roleSlug, setRoleSlug] = useState("CATALOG_EDITOR");
  const [roleDisplayName, setRoleDisplayName] = useState("Catalog Editor");
  const [roleDescription, setRoleDescription] = useState("Manages PIM ingestion and channel listings");
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>([
    "cockpit:read",
    "configurator:deploy_dag",
  ]);

  const customersQuery = useQuery({
    queryKey: ["customers", "list"],
    queryFn: () => rpc.customers.list(50),
  });

  const rolesQuery = useQuery({
    queryKey: ["rbac", "listRoles"],
    queryFn: () => rpc.rbac.listRoles(),
  });

  const usersQuery = useQuery({
    queryKey: ["rbac", "listUsers"],
    queryFn: () => rpc.rbac.listUsers(),
  });

  const auditQuery = useQuery({
    queryKey: ["rbac", "listAuditLogs"],
    queryFn: () => rpc.rbac.listAuditLogs(25),
  });

  const subsQuery = useQuery({
    queryKey: ["subscriptions", "listAll"],
    queryFn: () => rpc.subscriptions.listAll(50),
  });

  const runRenewalsMutation = useMutation({
    mutationFn: () => rpc.subscriptions.runRenewalsNow(25),
    onSuccess: (res) => {
      setStatusBanner(
        `Renewal sweep complete: ${res.renewedCount} renewed, ${res.dunningRetryCount} dunning retries, ${res.cancelledAfterDunningCount} cancelled`
      );
      void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err) => {
      setStatusBanner(`Renewal sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const creditMutation = useMutation({
    mutationFn: (params: {
      customerId: string;
      amount: string;
      currencyCode: string;
      reason: string;
    }) => rpc.customers.addStoreCredit(params),
    onSuccess: (res, vars) => {
      setStatusBanner(
        `Store credit adjusted for ${vars.customerId}; new balance: ${formatMinorUnits(res.balanceAfter, vars.currencyCode)}`
      );
      setCreditTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["customers"] });
    },
    onError: (err) => {
      setCreditError(err instanceof Error ? err.message : String(err));
    },
  });

  const upsertRoleMutation = useMutation({
    mutationFn: () =>
      rpc.rbac.upsertRole({
        roleSlug,
        displayName: roleDisplayName,
        description: roleDescription,
        permissions: selectedPermissions,
      }),
    onSuccess: (role) => {
      setStatusBanner(
        `Saved RBAC role ${role.roleSlug} (${role.permissions.length} permissions granted)`
      );
      setRoleDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["rbac"] });
    },
    onError: (err) => {
      setStatusBanner(`Role update blocked: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const exportGdprMutation = useMutation({
    mutationFn: (customerId: string) => rpc.customers.exportGdprData(customerId),
    onSuccess: (bundle, customerId) => {
      setGdprExportBundle({ customerId, json: JSON.stringify(bundle, null, 2) });
      toast.success(`Exported GDPR data bundle for ${customerId}.`);
    },
    onError: (err) => {
      toast.error(`GDPR export failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const anonymizeGdprMutation = useMutation({
    mutationFn: (customerId: string) =>
      rpc.customers.anonymizeGdprAccount({
        customerId,
        reason: "Admin-processed GDPR erasure request",
      }),
    onSuccess: (res) => {
      toast.success(`Anonymized customer ${res.customerId} and revoked active sessions.`);
      setGdprAnonymizeTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["customers"] });
    },
    onError: (err) => {
      toast.error(`GDPR anonymization failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function handleCreditSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!creditTarget) return;
    setCreditError(null);
    try {
      const minor = parseDecimalToMinorUnits(creditDecimal, creditTarget.currencyCode);
      creditMutation.mutate({
        customerId: creditTarget.customerId,
        amount: minor.toString(),
        currencyCode: creditTarget.currencyCode,
        reason: creditReason.trim() || "ADMIN_ADJUSTMENT",
      });
    } catch (err) {
      setCreditError(err instanceof Error ? err.message : "Invalid monetary amount");
    }
  }

  function togglePermission(perm: string) {
    setSelectedPermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
  }

  const customers = customersQuery.data ?? [];
  const subscriptions = subsQuery.data ?? [];
  const roles = rolesQuery.data ?? [];
  const users = usersQuery.data ?? [];
  const auditLogs = auditQuery.data ?? [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Customers, Store Credit &amp; Dynamic RBAC</h1>
          <p>
            Append-only PostgreSQL store credit ledger with overdraft constraints, live admin role
            permission matrices, and security audit trails.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setRoleDialogOpen(true)}
          >
            Create / Update RBAC Role
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void customersQuery.refetch();
              void rolesQuery.refetch();
              void usersQuery.refetch();
              void auditQuery.refetch();
            }}
          >
            Refresh Directory
          </button>
        </div>
      </header>

      <section className="kpi-grid" style={{ marginTop: "1.25rem" }}>
        <div className="card">
          <div className="kpi-label">REGISTERED CUSTOMERS</div>
          <div className="kpi-value">{customers.length}</div>
          <div className="kpi-meta">Backed by append-only store_credit_ledger</div>
        </div>
        <div className="card">
          <div className="kpi-label">RBAC ROLES</div>
          <div className="kpi-value">{roles.length}</div>
          <div className="kpi-meta">Hot-evaluated per API request in PostgreSQL</div>
        </div>
        <div className="card">
          <div className="kpi-label">ADMIN OPERATORS</div>
          <div className="kpi-value">{users.filter((u) => u.isActive).length}</div>
          <div className="kpi-meta">Active scrypt-authenticated principals</div>
        </div>
      </section>

      {statusBanner ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusBanner}
        </div>
      ) : null}

      <section className="list-card" aria-label="Customers, subscriptions, and RBAC workspace">
      <div className="tab-bar" role="tablist" aria-label="Customers and RBAC sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "customers"}
          className={activeTab === "customers" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("customers")}
        >
          Customers &amp; GDPR ({customers.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "subscriptions"}
          className={activeTab === "subscriptions" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("subscriptions")}
        >
          Subscriptions ({subscriptions.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "rbac"}
          className={activeTab === "rbac" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("rbac")}
        >
          RBAC &amp; Audit Logs ({roles.length})
        </button>
      </div>

      {activeTab === "customers" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={customersCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Email"',
              "--col-3": '"Channel"',
              "--col-4": '"Store Credit"',
              "--col-5": '"Action"',
            } as CSSProperties
          }
        >
          <caption id={customersCaptionId}>C-End Customers &amp; Store Credit Balances</caption>
          <thead>
            <tr>
              <th scope="col">Customer</th>
              <th scope="col">Email</th>
              <th scope="col">Default Channel</th>
              <th scope="col">Store Credit Balance</th>
              <th scope="col">Ledger Action</th>
            </tr>
          </thead>
          <tbody>
            {customers.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_CUSTOMERS
                </th>
                <td colSpan={4}>No registered customers found.</td>
              </tr>
            ) : (
              customers.map((c) => (
                <tr key={c.customerId}>
                  <th scope="row">
                    <div>{c.fullName}</div>
                    <div className="mono" style={{ fontSize: "0.75rem", opacity: 0.75 }}>
                      {c.customerId}
                    </div>
                  </th>
                  <td
                    title={c.email}
                    style={{
                      maxInlineSize: "200px",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {c.email}
                  </td>
                  <td>{c.defaultChannelSlug}</td>
                  <td className="mono">{formatMinorUnits(c.storeCreditBalance, c.currencyCode)}</td>
                  <td>
                    <div className="btn-row" style={{ gap: "0.35rem", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn"
                        style={{ paddingInline: "0.55rem", fontSize: "0.78rem" }}
                        onClick={() => {
                          setCreditError(null);
                          setCreditTarget(c);
                        }}
                      >
                        Adjust Credit
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ paddingInline: "0.55rem", fontSize: "0.78rem" }}
                        disabled={exportGdprMutation.isPending}
                        onClick={() => exportGdprMutation.mutate(c.customerId)}
                      >
                        Export GDPR
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ paddingInline: "0.55rem", fontSize: "0.78rem" }}
                        disabled={anonymizeGdprMutation.isPending}
                        onClick={() => setGdprAnonymizeTarget(c)}
                      >
                        Anonymize
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "subscriptions" ? (
      <div
        style={{ marginTop: "1.5rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={subsCaptionId}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: "0.5rem",
          }}
        >
          <strong id={subsCaptionId}>Recurring Subscriptions &amp; Dunning Queue</strong>
          <button
            type="button"
            className="btn btn-primary"
            disabled={runRenewalsMutation.isPending}
            onClick={() => runRenewalsMutation.mutate()}
          >
            Run Due Renewals Now
          </button>
        </div>
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Subscription</th>
              <th scope="col">Customer &amp; SKU</th>
              <th scope="col">Cycle Amount</th>
              <th scope="col">Status &amp; Dunning</th>
              <th scope="col">Next Billing</th>
            </tr>
          </thead>
          <tbody>
            {subscriptions.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_SUBSCRIPTIONS
                </th>
                <td colSpan={4}>No recurring B2C subscriptions created yet.</td>
              </tr>
            ) : (
              subscriptions.map((sub) => (
                <tr key={sub.subscriptionId}>
                  <th scope="row" className="mono">
                    {sub.subscriptionId}
                  </th>
                  <td>
                    <div>{sub.productTitle}</div>
                    <div className="mono" style={{ fontSize: "0.75rem", opacity: 0.75 }}>
                      {sub.customerId} · {sub.sku} x{sub.quantity} (Every {sub.intervalCount}{" "}
                      {sub.intervalUnit})
                    </div>
                  </td>
                  <td className="mono">
                    {formatMinorUnits(sub.cycleGrossMinor, sub.currencyCode)}
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        sub.status === "ACTIVE"
                          ? "badge-ok"
                          : sub.status === "PAST_DUE"
                            ? "badge-danger"
                            : "badge-warn"
                      }`}
                    >
                      {sub.status}
                    </span>
                    {sub.failedRenewalAttempts > 0 ? (
                      <span className="mono" style={{ marginLeft: "0.4rem", fontSize: "0.75rem" }}>
                        dunning {sub.failedRenewalAttempts}/{sub.maxDunningAttempts}
                      </span>
                    ) : null}
                  </td>
                  <td className="mono">{sub.nextBillingAt.slice(0, 16)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "rbac" ? (
      <>
      <div
        style={{ marginTop: "1.5rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={rolesCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Display Name"',
              "--col-3": '"Type"',
              "--col-4": '"Granted Permissions"',
              "--col-5": '"Edit"',
            } as CSSProperties
          }
        >
          <caption id={rolesCaptionId}>PostgreSQL Dynamic RBAC Role Matrix</caption>
          <thead>
            <tr>
              <th scope="col">Role Slug</th>
              <th scope="col">Display Name</th>
              <th scope="col">Scope</th>
              <th scope="col">Granted Permissions</th>
              <th scope="col">Manage</th>
            </tr>
          </thead>
          <tbody>
            {roles.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_ROLES
                </th>
                <td colSpan={4}>No RBAC roles provisioned yet.</td>
              </tr>
            ) : (
              roles.map((r) => (
                <tr key={r.roleSlug}>
                  <th scope="row" className="mono">
                    {r.roleSlug}
                  </th>
                  <td>{r.displayName}</td>
                  <td>
                    <span className={`badge ${r.isSystem ? "badge-ok" : "badge-warn"}`}>
                      {r.isSystem ? "SYSTEM" : "CUSTOM"}
                    </span>
                  </td>
                  <td className="mono" style={{ whiteSpace: "normal" }}>
                    {r.permissions.join(", ") || "(none)"}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setRoleSlug(r.roleSlug);
                        setRoleDisplayName(r.displayName);
                        setRoleDescription(r.description);
                        setSelectedPermissions([...r.permissions]);
                        setRoleDialogOpen(true);
                      }}
                    >
                      Edit Grants
                    </button>
                  </td>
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
        aria-labelledby={auditCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Actor"',
              "--col-3": '"Action"',
              "--col-4": '"Decision"',
              "--col-5": '"Timestamp"',
            } as CSSProperties
          }
        >
          <caption id={auditCaptionId}>Immutable Admin Security &amp; RBAC Audit Log</caption>
          <thead>
            <tr>
              <th scope="col">Audit ID</th>
              <th scope="col">Principal</th>
              <th scope="col">Action</th>
              <th scope="col">Decision</th>
              <th scope="col">Recorded At</th>
            </tr>
          </thead>
          <tbody>
            {auditLogs.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_AUDIT_LOGS
                </th>
                <td colSpan={4}>No RBAC audit events recorded yet.</td>
              </tr>
            ) : (
              auditLogs.map((log) => {
                const decision = String(log.details?.["decision"] ?? "RECORDED");
                return (
                  <tr key={log.id}>
                    <th scope="row" className="mono" style={{ fontSize: "0.75rem", maxInlineSize: "190px", overflow: "hidden", textOverflow: "ellipsis" }} title={log.id}>
                      {log.id}
                    </th>
                    <td style={{ maxInlineSize: "170px", overflow: "hidden", textOverflow: "ellipsis" }} title={log.actorEmail}>{log.actorEmail}</td>
                    <td className="mono" style={{ fontSize: "0.75rem", whiteSpace: "normal", maxInlineSize: "230px", overflowWrap: "anywhere" }}>{log.action}</td>
                    <td>
                      <span
                        className={`badge ${
                          decision === "ALLOW"
                            ? "badge-ok"
                            : decision.startsWith("DENY")
                              ? "badge-danger"
                              : "badge-warn"
                        }`}
                      >
                        {decision}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: "0.75rem" }} title={log.createdAt}>
                      {log.createdAt.replace(/\.\d+/, "").slice(0, 19)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      </>
      ) : null}
      </section>

      <LightDismissDialog
        open={gdprExportBundle !== null}
        title={gdprExportBundle ? `GDPR Data Export · ${gdprExportBundle.customerId}` : "GDPR Data Export"}
        onClose={() => setGdprExportBundle(null)}
      >
        {gdprExportBundle ? (
          <div>
            <pre className="code-block" style={{ maxBlockSize: "340px" }}>
              {gdprExportBundle.json}
            </pre>
            <div className="btn-row" style={{ marginTop: "0.9rem", justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const blob = new Blob([gdprExportBundle.json], { type: "application/json" });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `gdpr-${gdprExportBundle.customerId}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                Download JSON
              </button>
            </div>
          </div>
        ) : null}
      </LightDismissDialog>

      <ConfirmDialog
        open={gdprAnonymizeTarget !== null}
        title="Anonymize customer account (GDPR)?"
        description={
          gdprAnonymizeTarget
            ? `Permanently scrub PII for ${gdprAnonymizeTarget.fullName} (${gdprAnonymizeTarget.customerId}), remove wishlists, and revoke all active sessions. This cannot be undone.`
            : ""
        }
        confirmLabel="Permanently Anonymize"
        destructive
        pending={anonymizeGdprMutation.isPending}
        onCancel={() => setGdprAnonymizeTarget(null)}
        onConfirm={() => {
          if (gdprAnonymizeTarget) {
            anonymizeGdprMutation.mutate(gdprAnonymizeTarget.customerId);
          }
        }}
      />

      <LightDismissDialog
        open={creditTarget !== null}
        title={creditTarget ? `Adjust Store Credit · ${creditTarget.fullName}` : "Adjust Store Credit"}
        onClose={() => setCreditTarget(null)}
      >
        {creditTarget ? (
          <form onSubmit={handleCreditSubmit} className="form-grid">
            <div className="field">
              <label htmlFor="credit-decimal-amount">
                Delta Amount ({creditTarget.currencyCode})
              </label>
              <input
                id="credit-decimal-amount"
                value={creditDecimal}
                onChange={(e) => setCreditDecimal(e.target.value)}
                required
                pattern="-?\d+(\.\d{1,4})?"
              />
              <span className="hint">
                Parsed as exact integer minor units (e.g. 25.00 or -10.00).
              </span>
              <span className="error-msg">Enter a valid decimal currency amount.</span>
            </div>
            <div className="field">
              <label htmlFor="credit-reason">Ledger Reason</label>
              <input
                id="credit-reason"
                value={creditReason}
                onChange={(e) => setCreditReason(e.target.value)}
                required
                minLength={3}
              />
              <span className="error-msg">Reason must be at least 3 characters.</span>
            </div>
            {creditError ? (
              <div className="card" role="alert" style={{ gridColumn: "1 / -1" }}>
                {creditError}
              </div>
            ) : null}
            <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={creditMutation.isPending}
              >
                Post Append-Only Ledger Entry
              </button>
            </div>
          </form>
        ) : null}
      </LightDismissDialog>

      <LightDismissDialog
        open={roleDialogOpen}
        title="Create or Update Dynamic RBAC Role"
        onClose={() => setRoleDialogOpen(false)}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            upsertRoleMutation.mutate();
          }}
          className="form-grid"
        >
          <div className="field">
            <label htmlFor="rbac-role-slug">Role Slug</label>
            <input
              id="rbac-role-slug"
              value={roleSlug}
              onChange={(e) => setRoleSlug(e.target.value.toUpperCase())}
              required
              pattern="[A-Z][A-Z0-9_]{1,48}"
            />
            <span className="error-msg">Uppercase letters, digits, and underscores only.</span>
          </div>
          <div className="field">
            <label htmlFor="rbac-role-name">Display Name</label>
            <input
              id="rbac-role-name"
              value={roleDisplayName}
              onChange={(e) => setRoleDisplayName(e.target.value)}
              required
              minLength={2}
            />
            <span className="error-msg">Display name is required.</span>
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="rbac-role-desc">Description</label>
            <input
              id="rbac-role-desc"
              value={roleDescription}
              onChange={(e) => setRoleDescription(e.target.value)}
            />
          </div>
          <fieldset style={{ gridColumn: "1 / -1", border: "1px solid var(--border-subtle)", borderRadius: "0.5rem", padding: "0.75rem" }}>
            <legend style={{ fontSize: "0.82rem", fontWeight: 600 }}>Permission Grants</legend>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem" }}>
              {ALL_ADMIN_PERMISSIONS.map((perm) => (
                <label key={perm} style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem", fontSize: "0.84rem" }}>
                  <input
                    type="checkbox"
                    checked={selectedPermissions.includes(perm)}
                    onChange={() => togglePermission(perm)}
                  />
                  <span className="mono">{perm}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertRoleMutation.isPending}
            >
              Save Role Grants
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
