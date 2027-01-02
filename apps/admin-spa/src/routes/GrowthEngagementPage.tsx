import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { useToast } from "../components/Toast.tsx";

type GrowthTab = "reviews" | "loyalty" | "wishlist";

export function GrowthEngagementPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const reviewsCaptionId = useId();
  const loyaltyCaptionId = useId();
  const wishlistCaptionId = useId();

  const [activeTab, setActiveTab] = useState<GrowthTab>("reviews");
  const [statusFilter, setStatusFilter] = useState<"" | "PENDING" | "PUBLISHED" | "REJECTED">("");
  const [pendingRejectId, setPendingRejectId] = useState<string | null>(null);

  // Loyalty manual adjustment fields
  const [customerId, setCustomerId] = useState("");
  const [pointsDelta, setPointsDelta] = useState("100");
  const [reason, setReason] = useState("Support goodwill bonus");

  const reviewsQuery = useQuery({
    queryKey: ["reviews", "listAll", statusFilter],
    queryFn: () => rpc.reviews.listAll(statusFilter || undefined),
  });

  const loyaltyQuery = useQuery({
    queryKey: ["loyalty", "listAccounts"],
    queryFn: () => rpc.loyalty.listAccounts(),
  });

  const wishlistQuery = useQuery({
    queryKey: ["wishlist", "topProducts"],
    queryFn: () => rpc.wishlist.getTopProducts(),
  });

  const moderateMutation = useMutation({
    mutationFn: (params: { reviewId: string; status: "PENDING" | "PUBLISHED" | "REJECTED" }) =>
      rpc.reviews.moderate(params),
    onSuccess: (res, vars) => {
      toast.success(`Review ${vars.reviewId} marked ${res.status ?? vars.status}.`);
      setPendingRejectId(null);
      void queryClient.invalidateQueries({ queryKey: ["reviews"] });
    },
    onError: (err) => {
      toast.error(`Moderation failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const adjustPointsMutation = useMutation({
    mutationFn: (params: { customerId: string; basePoints: string; reason: string }) =>
      rpc.loyalty.earnPoints({
        customerId: params.customerId,
        basePoints: params.basePoints,
        applyTierMultiplier: false,
        entryType: "ADJUSTMENT",
        reason: params.reason,
        idempotencyKey: `admin-adj-${Date.now()}-${params.customerId}`,
      }),
    onSuccess: (_res, vars) => {
      toast.success(`Adjusted ${vars.basePoints} points for ${vars.customerId}.`);
      setCustomerId("");
      void queryClient.invalidateQueries({ queryKey: ["loyalty"] });
    },
    onError: (err) => {
      toast.error(`Points adjustment failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const handleAdjustSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!customerId.trim()) {
      toast.error("Customer ID is required.");
      return;
    }
    adjustPointsMutation.mutate({
      customerId: customerId.trim(),
      basePoints: pointsDelta.trim(),
      reason: reason.trim() || "Manual admin adjustment",
    });
  };

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Reviews, Loyalty &amp; Wishlist</h1>
          <p className="page-subtitle">
            Moderate verified customer reviews, manage VIP loyalty balances, and track top saved products.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            onClick={() => {
              void reviewsQuery.refetch();
              void loyaltyQuery.refetch();
              void wishlistQuery.refetch();
              toast.info("Refreshed growth & engagement telemetry.");
            }}
          >
            Refresh
          </button>
        </div>
      </header>

      <section className="list-card" aria-label="Reviews, loyalty, and wishlist workspace">
      <div className="tab-bar" role="tablist" aria-label="Growth and Engagement sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "reviews"}
          className={activeTab === "reviews" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("reviews")}
        >
          Reviews Moderation ({(reviewsQuery.data ?? []).length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "loyalty"}
          className={activeTab === "loyalty" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("loyalty")}
        >
          Loyalty &amp; Points ({(loyaltyQuery.data ?? []).length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "wishlist"}
          className={activeTab === "wishlist" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("wishlist")}
        >
          Wishlist Insights ({(wishlistQuery.data ?? []).length})
        </button>
      </div>

      {activeTab === "reviews" ? (
        <section>
          <div className="list-card-toolbar">
            <label htmlFor="reviews-status-filter" className="visually-hidden">
              Filter review status
            </label>
            <select
              id="reviews-status-filter"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as "" | "PENDING" | "PUBLISHED" | "REJECTED")
              }
              style={{
                minBlockSize: "34px",
                padding: "0.3rem 0.65rem",
                borderRadius: "7px",
                border: "1px solid var(--border-subtle)",
                background: "var(--bg-canvas)",
                color: "var(--text-primary)",
                fontSize: "0.82rem",
              }}
            >
              <option value="">All Statuses</option>
              <option value="PENDING">Pending</option>
              <option value="PUBLISHED">Published</option>
              <option value="REJECTED">Rejected</option>
            </select>
            <span className="kpi-meta" style={{ margin: 0 }}>
              {(reviewsQuery.data ?? []).length} review(s)
            </span>
          </div>
          <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby={reviewsCaptionId}>
            <table className="data-table">
              <caption id={reviewsCaptionId}>Customer Product Reviews</caption>
              <thead>
                <tr>
                  <th scope="col">Review</th>
                  <th scope="col">Product</th>
                  <th scope="col">Rating</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {(reviewsQuery.data ?? []).length === 0 ? (
                  <tr>
                    <th scope="row" className="mono">
                      NONE
                    </th>
                    <td colSpan={4}>No product reviews match the current filter.</td>
                  </tr>
                ) : (
                  (reviewsQuery.data ?? []).map((rev) => (
                    <tr key={rev.reviewId}>
                      <th scope="row" style={{ whiteSpace: "normal", maxInlineSize: "280px" }}>
                        <div style={{ fontWeight: 600 }}>{rev.title}</div>
                        <div style={{ fontSize: "0.76rem", color: "var(--text-muted)", overflowWrap: "anywhere" }}>
                          {rev.authorName}
                          {rev.isVerifiedPurchase ? " · Verified Buyer" : ""} — {rev.body}
                        </div>
                      </th>
                      <td className="mono" style={{ fontSize: "0.74rem", maxInlineSize: "175px", overflow: "hidden", textOverflow: "ellipsis" }} title={rev.productId}>
                        {rev.productId}
                      </td>
                      <td className="mono" style={{ fontSize: "0.78rem" }}>{"★".repeat(Math.max(1, Math.min(5, rev.rating)))} ({rev.rating}/5)</td>
                      <td>
                        <span className={`badge ${rev.status === "PUBLISHED" ? "badge-ok" : rev.status === "REJECTED" ? "badge-danger" : "badge-warn"}`}>
                          {rev.status}
                        </span>
                      </td>
                      <td>
                        <div className="btn-row" style={{ gap: "0.35rem", flexWrap: "wrap" }}>
                          {rev.status !== "PUBLISHED" ? (
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={moderateMutation.isPending}
                              onClick={() =>
                                moderateMutation.mutate({
                                  reviewId: rev.reviewId,
                                  status: "PUBLISHED",
                                })
                              }
                            >
                              Publish
                            </button>
                          ) : null}
                          {rev.status !== "REJECTED" ? (
                            <button
                              type="button"
                              className="btn btn-danger"
                              disabled={moderateMutation.isPending}
                              onClick={() => setPendingRejectId(rev.reviewId)}
                            >
                              Reject
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {activeTab === "loyalty" ? (
        <section style={{ marginTop: "1.25rem", display: "grid", gap: "1.25rem" }}>
          <form className="card" onSubmit={handleAdjustSubmit}>
            <h2 style={{ margin: "0 0 0.75rem", fontSize: "1rem" }}>Manual Points Adjustment</h2>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="loyalty-customer-id">Customer ID</label>
                <input
                  id="loyalty-customer-id"
                  required
                  placeholder="cust_..."
                  value={customerId}
                  onChange={(e) => setCustomerId(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="loyalty-points-delta">Points Delta</label>
                <input
                  id="loyalty-points-delta"
                  required
                  pattern="^-?\d+$"
                  value={pointsDelta}
                  onChange={(e) => setPointsDelta(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="loyalty-reason">Audit Reason</label>
                <input
                  id="loyalty-reason"
                  required
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </div>
            </div>
            <div className="btn-row" style={{ marginTop: "0.9rem" }}>
              <button type="submit" className="btn btn-primary" disabled={adjustPointsMutation.isPending}>
                {adjustPointsMutation.isPending ? "Applying..." : "Apply Points Adjustment"}
              </button>
            </div>
          </form>

          <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby={loyaltyCaptionId}>
            <table className="data-table">
              <caption id={loyaltyCaptionId}>VIP Loyalty Member Accounts</caption>
              <thead>
                <tr>
                  <th scope="col">Customer ID</th>
                  <th scope="col">Tier</th>
                  <th scope="col">Points Balance</th>
                  <th scope="col">Lifetime Earned</th>
                  <th scope="col">Updated</th>
                </tr>
              </thead>
              <tbody>
                {(loyaltyQuery.data ?? []).length === 0 ? (
                  <tr>
                    <th scope="row" className="mono">
                      NONE
                    </th>
                    <td colSpan={4}>No loyalty accounts have been initialized yet.</td>
                  </tr>
                ) : (
                  (loyaltyQuery.data ?? []).map((acct) => (
                    <tr key={acct.customerId}>
                      <th scope="row" className="mono">
                        {acct.customerId}
                      </th>
                      <td>
                        <span className="pill">{acct.tier}</span>
                      </td>
                      <td className="mono">{acct.pointsBalance}</td>
                      <td className="mono">{acct.lifetimePointsEarned}</td>
                      <td className="mono">{acct.updatedAt}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {activeTab === "wishlist" ? (
        <section style={{ marginTop: "1.25rem" }}>
          <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby={wishlistCaptionId}>
            <table className="data-table">
              <caption id={wishlistCaptionId}>Top Wishlisted Products</caption>
              <thead>
                <tr>
                  <th scope="col">Product ID</th>
                  <th scope="col">Channel</th>
                  <th scope="col">Saved Count</th>
                </tr>
              </thead>
              <tbody>
                {(wishlistQuery.data ?? []).length === 0 ? (
                  <tr>
                    <th scope="row" className="mono">
                      NONE
                    </th>
                    <td colSpan={2}>No customer wishlist saves recorded yet.</td>
                  </tr>
                ) : (
                  (wishlistQuery.data ?? []).map((entry) => (
                    <tr key={`${entry.productId}:${entry.channelSlug}`}>
                      <th scope="row" className="mono">
                        {entry.productId}
                      </th>
                      <td className="mono">{entry.channelSlug}</td>
                      <td className="mono">{entry.saveCount}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      </section>

      <ConfirmDialog
        open={Boolean(pendingRejectId)}
        title="Reject customer review?"
        description="This hides the review from the public storefront until manually re-published."
        confirmLabel="Reject Review"
        destructive
        pending={moderateMutation.isPending}
        onCancel={() => setPendingRejectId(null)}
        onConfirm={() => {
          if (pendingRejectId) {
            moderateMutation.mutate({ reviewId: pendingRejectId, status: "REJECTED" });
          }
        }}
      />
    </div>
  );
}
