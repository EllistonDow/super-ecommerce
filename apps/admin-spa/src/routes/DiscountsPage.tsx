import { useId, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";
import { formatMinorUnits, parseDecimalToMinorUnits } from "../lib/money.ts";

type DiscountsTab = "vouchers" | "promotions" | "giftcards";

export function DiscountsPage({
  rpc,
  initialTab = "vouchers",
}: {
  readonly rpc: AdminRpcClient;
  readonly initialTab?: DiscountsTab;
}) {
  const queryClient = useQueryClient();
  const vouchersCaptionId = useId();
  const promosCaptionId = useId();
  const giftCardsCaptionId = useId();

  const [activeTab, setActiveTab] = useState<DiscountsTab>(initialTab);

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [gcDialogOpen, setGcDialogOpen] = useState(false);
  const [gcCurrency, setGcCurrency] = useState("USD");
  const [gcAmountMajor, setGcAmountMajor] = useState("50.00");
  const [gcEmail, setGcEmail] = useState("");
  const [gcNote, setGcNote] = useState("VIP Appreciation Gift");
  const [voucherDialogOpen, setVoucherDialogOpen] = useState(false);
  const [code, setCode] = useState("SAVE15");
  const [discountType, setDiscountType] = useState<"PERCENTAGE" | "FIXED">("PERCENTAGE");
  const [valueInput, setValueInput] = useState("1500");
  const [channelSlug, setChannelSlug] = useState("us-retail");
  const [minOrderMajor, setMinOrderMajor] = useState("50.00");
  const [usageLimit, setUsageLimit] = useState("100");
  const [perCustomerLimit, setPerCustomerLimit] = useState("1");
  const [voucherStartsAt, setVoucherStartsAt] = useState("");
  const [voucherEndsAt, setVoucherEndsAt] = useState("");
  const [applicableCategories, setApplicableCategories] = useState("");
  const [voucherGroupSlugs, setVoucherGroupSlugs] = useState("");
  const [promoDialogOpen, setPromoDialogOpen] = useState(false);
  const [promoId, setPromoId] = useState("promo_holiday_10");
  const [promoName, setPromoName] = useState("Holiday 10% Off");
  const [promoType, setPromoType] = useState<"CATALOGUE" | "ORDER">("ORDER");
  const [promoDiscountType, setPromoDiscountType] = useState<"PERCENTAGE" | "FIXED">(
    "PERCENTAGE"
  );
  const [promoValueInput, setPromoValueInput] = useState("1000");
  const [promoChannels, setPromoChannels] = useState("us-retail, eu-flagship");
  const [promoGroupSlugs, setPromoGroupSlugs] = useState("");
  const [promoExclusivityGroup, setPromoExclusivityGroup] = useState("");
  const [promoPriority, setPromoPriority] = useState("0");

  const vouchersQuery = useQuery({
    queryKey: ["discounts", "listVouchers"],
    queryFn: () => rpc.discounts.listVouchers(50),
  });

  const promosQuery = useQuery({
    queryKey: ["discounts", "listPromotions"],
    queryFn: () => rpc.discounts.listPromotions(50),
  });

  const giftCardsQuery = useQuery({
    queryKey: ["giftCards", "list"],
    queryFn: () => rpc.giftCards.list(50),
  });

  const issueGiftCardMutation = useMutation({
    mutationFn: () =>
      rpc.giftCards.issue({
        currencyCode: gcCurrency.trim().toUpperCase(),
        initialBalanceMinor: parseDecimalToMinorUnits(gcAmountMajor, gcCurrency.trim().toUpperCase()).toString(),
        issuedToEmail: gcEmail.trim() || undefined,
        note: gcNote.trim() || undefined,
      }),
    onSuccess: (card) => {
      setStatusMessage(
        `Issued Gift Card ${card.code} (${formatMinorUnits(card.initialBalanceMinor, card.currencyCode)})`
      );
      setGcDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["giftCards"] });
    },
    onError: (err) => {
      setStatusMessage(
        `Gift card issue failed: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  const toggleGiftCardMutation = useMutation({
    mutationFn: (giftCardId: string) => rpc.giftCards.toggle(giftCardId),
    onSuccess: (card) => {
      setStatusMessage(`Gift Card ${card.code} is now ${card.isActive ? "ACTIVE" : "DISABLED"}`);
      void queryClient.invalidateQueries({ queryKey: ["giftCards"] });
    },
    onError: (err) => {
      setStatusMessage(`Toggle failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function handleGiftCardSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    issueGiftCardMutation.mutate();
  }

  const upsertVoucherMutation = useMutation({
    mutationFn: () => {
      const discountValue =
        discountType === "PERCENTAGE"
          ? String(Math.max(0, Math.min(10_000, Number.parseInt(valueInput, 10) || 0)))
          : parseDecimalToMinorUnits(valueInput, "USD").toString();
      const minOrderAmount = parseDecimalToMinorUnits(minOrderMajor, "USD").toString();
      const parsedLimit = usageLimit.trim() ? Number.parseInt(usageLimit, 10) : null;
      const parsedPerCust = perCustomerLimit.trim() ? Number.parseInt(perCustomerLimit, 10) : null;
      return rpc.discounts.upsertVoucher({
        code: code.trim().toUpperCase(),
        discountType,
        discountValue,
        channelSlug: channelSlug.trim() || null,
        minOrderAmount,
        usageLimit: parsedLimit && parsedLimit > 0 ? parsedLimit : null,
        perCustomerLimit: parsedPerCust && parsedPerCust > 0 ? parsedPerCust : null,
        startsAt: voucherStartsAt.trim() || null,
        endsAt: voucherEndsAt.trim() || null,
        applicableCategorySlugs: applicableCategories
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        eligibleGroupSlugs: voucherGroupSlugs
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        isActive: true,
      });
    },
    onSuccess: (v) => {
      setStatusMessage(`Saved voucher ${v.code} (${v.discountType})`);
      setVoucherDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["discounts"] });
    },
    onError: (err) => {
      setStatusMessage(`Voucher save blocked: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const toggleMutation = useMutation({
    mutationFn: (voucherCode: string) => rpc.discounts.toggleVoucher(voucherCode),
    onSuccess: (v) => {
      setStatusMessage(`Voucher ${v.code} is now ${v.isActive ? "ACTIVE" : "PAUSED"}`);
      void queryClient.invalidateQueries({ queryKey: ["discounts"] });
    },
    onError: (err) => {
      setStatusMessage(`Toggle blocked: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function handleVoucherSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    upsertVoucherMutation.mutate();
  }

  const upsertPromoMutation = useMutation({
    mutationFn: () => {
      const discountValue =
        promoDiscountType === "PERCENTAGE"
          ? String(Math.max(0, Math.min(10_000, Number.parseInt(promoValueInput, 10) || 0)))
          : parseDecimalToMinorUnits(promoValueInput, "USD").toString();
      return rpc.discounts.upsertPromotion({
        id: promoId.trim(),
        name: promoName.trim(),
        type: promoType,
        discountType: promoDiscountType,
        discountValue,
        channelSlugs: promoChannels
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        eligibleGroupSlugs: promoGroupSlugs
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        exclusivityGroup: promoExclusivityGroup.trim() || null,
        priority: Number.parseInt(promoPriority, 10) || 0,
        minSubtotalAmount: "0",
        isActive: true,
      });
    },
    onSuccess: (p) => {
      setStatusMessage(`Saved promotion ${p.id} (${p.type})`);
      setPromoDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["discounts"] });
    },
    onError: (err) => {
      setStatusMessage(
        `Promotion save blocked: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  const togglePromoMutation = useMutation({
    mutationFn: (id: string) => rpc.discounts.togglePromotion(id),
    onSuccess: (p) => {
      setStatusMessage(`Promotion ${p.id} is now ${p.isActive ? "ACTIVE" : "PAUSED"}`);
      void queryClient.invalidateQueries({ queryKey: ["discounts"] });
    },
    onError: (err) => {
      setStatusMessage(`Promotion toggle failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function openEditVoucher(v: (typeof vouchers)[number]) {
    setCode(v.code);
    setDiscountType(v.discountType);
    setValueInput(
      v.discountType === "PERCENTAGE"
        ? String(v.discountValue)
        : (Number(v.discountValue) / 100).toFixed(2)
    );
    setChannelSlug(v.channelSlug ?? "");
    setMinOrderMajor((Number(v.minOrderAmount) / 100).toFixed(2));
    setUsageLimit(v.usageLimit !== null ? String(v.usageLimit) : "");
    setPerCustomerLimit(v.perCustomerLimit ? String(v.perCustomerLimit) : "");
    setVoucherStartsAt(v.startsAt ?? "");
    setVoucherEndsAt(v.endsAt ?? "");
    setApplicableCategories((v.applicableCategorySlugs ?? []).join(", "));
    setVoucherGroupSlugs((v.eligibleGroupSlugs ?? []).join(", "));
    setVoucherDialogOpen(true);
  }

  function openEditPromotion(p: (typeof promotions)[number]) {
    setPromoId(p.id);
    setPromoName(p.name);
    setPromoType(p.type);
    setPromoDiscountType(p.discountType);
    setPromoValueInput(
      p.discountType === "PERCENTAGE"
        ? String(p.discountValue)
        : (Number(p.discountValue) / 100).toFixed(2)
    );
    setPromoChannels(p.channelSlugs.join(", "));
    setPromoGroupSlugs((p.eligibleGroupSlugs ?? []).join(", "));
    setPromoExclusivityGroup(p.exclusivityGroup ?? "");
    setPromoPriority(String(p.priority ?? 0));
    setPromoDialogOpen(true);
  }

  function handlePromoSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    upsertPromoMutation.mutate();
  }

  const vouchers = vouchersQuery.data ?? [];
  const promotions = promosQuery.data ?? [];
  const giftCards = giftCardsQuery.data ?? [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Discounts, Vouchers, Promotions &amp; Gift Cards</h1>
          <p>
            Server-authoritative PostgreSQL voucher eligibility, atomic usage-limit enforcement,
            promotion policies, and multi-use Gift Card balances.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setVoucherDialogOpen(true)}
          >
            Create / Update Voucher
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setPromoDialogOpen(true)}
          >
            Create / Update Promotion
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setGcDialogOpen(true)}
          >
            Issue Gift Card
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void vouchersQuery.refetch();
              void promosQuery.refetch();
            }}
          >
            Refresh Registry
          </button>
        </div>
      </header>

      {statusMessage ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusMessage}
        </div>
      ) : null}

      <section className="list-card" aria-label="Discounts, promotions, and gift cards workspace">
      <div className="tab-bar" role="tablist" aria-label="Discounts and gift card sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "vouchers"}
          className={activeTab === "vouchers" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("vouchers")}
        >
          Vouchers ({vouchers.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "promotions"}
          className={activeTab === "promotions" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("promotions")}
        >
          Promotions ({promotions.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "giftcards"}
          className={activeTab === "giftcards" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("giftcards")}
        >
          Gift Cards ({giftCards.length})
        </button>
      </div>

      {activeTab === "vouchers" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={vouchersCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Rule"',
              "--col-3": '"Channel / Min"',
              "--col-4": '"Usage"',
              "--col-5": '"Action"',
            } as CSSProperties
          }
        >
          <caption id={vouchersCaptionId}>Order Voucher Registry (PostgreSQL Atomic Usage Guard)</caption>
          <thead>
            <tr>
              <th scope="col">Voucher Code</th>
              <th scope="col">Discount Rule</th>
              <th scope="col">Channel &amp; Min Order</th>
              <th scope="col">Redemptions</th>
              <th scope="col">Status &amp; Action</th>
            </tr>
          </thead>
          <tbody>
            {vouchers.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_VOUCHERS
                </th>
                <td colSpan={4}>No vouchers configured yet.</td>
              </tr>
            ) : (
              vouchers.map((v) => (
                <tr key={v.code}>
                  <th scope="row" className="mono">
                    {v.code}
                  </th>
                  <td className="mono">
                    {v.discountType === "PERCENTAGE"
                      ? `${Number(v.discountValue) / 100}% (${v.discountValue} bps)`
                      : formatMinorUnits(v.discountValue, "USD")}
                  </td>
                  <td className="mono">
                    {v.channelSlug ?? "ALL"} · min {formatMinorUnits(v.minOrderAmount, "USD")}
                  </td>
                  <td className="mono">
                    {v.usedCount} / {v.usageLimit ?? "∞"}
                    {v.perCustomerLimit ? ` (${v.perCustomerLimit}/user)` : ""}
                  </td>
                  <td>
                    <div className="btn-row">
                      <span className={`badge ${v.isActive ? "badge-ok" : "badge-warn"}`}>
                        {v.isActive ? "ACTIVE" : "PAUSED"}
                      </span>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => openEditVoucher(v)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={toggleMutation.isPending}
                        onClick={() => toggleMutation.mutate(v.code)}
                      >
                        {v.isActive ? "Pause" : "Activate"}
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

      {activeTab === "promotions" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={promosCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Scope"',
              "--col-3": '"Rule"',
              "--col-4": '"Channels"',
              "--col-5": '"Status"',
            } as CSSProperties
          }
        >
          <caption id={promosCaptionId}>Catalogue &amp; Order Promotions</caption>
          <thead>
            <tr>
              <th scope="col">Promotion</th>
              <th scope="col">Scope</th>
              <th scope="col">Discount Rule</th>
              <th scope="col">Segments &amp; Exclusivity</th>
              <th scope="col">Channels</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {promotions.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_PROMOTIONS
                </th>
                <td colSpan={5}>No promotions configured yet.</td>
              </tr>
            ) : (
              promotions.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    <div>{p.name}</div>
                    <div className="mono" style={{ fontSize: "0.75rem", opacity: 0.75 }}>
                      {p.id}
                    </div>
                  </th>
                  <td>
                    <span className="badge">{p.type}</span>
                  </td>
                  <td className="mono">
                    {p.discountType === "PERCENTAGE"
                      ? `${Number(p.discountValue) / 100}%`
                      : formatMinorUnits(p.discountValue, "USD")}
                  </td>
                  <td>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "0.25rem" }}>
                      {(p.eligibleGroupSlugs ?? []).length > 0 ? (
                        (p.eligibleGroupSlugs ?? []).map((g) => (
                          <span key={g} className="badge">
                            {g}
                          </span>
                        ))
                      ) : (
                        <span className="kpi-meta">All shoppers</span>
                      )}
                      {p.exclusivityGroup ? (
                        <span className="badge badge-warn">
                          excl:{p.exclusivityGroup} (p{p.priority ?? 0})
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="mono">{p.channelSlugs.join(", ") || "ALL"}</td>
                  <td>
                    <div className="btn-row" style={{ gap: "0.35rem", flexWrap: "wrap" }}>
                      <span className={`badge ${p.isActive ? "badge-ok" : "badge-warn"}`}>
                        {p.isActive ? "ACTIVE" : "PAUSED"}
                      </span>
                      <button
                        type="button"
                        className="btn"
                        style={{ paddingInline: "0.55rem", fontSize: "0.78rem" }}
                        onClick={() => openEditPromotion(p)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ paddingInline: "0.55rem", fontSize: "0.78rem" }}
                        disabled={togglePromoMutation.isPending}
                        onClick={() => togglePromoMutation.mutate(p.id)}
                      >
                        {p.isActive ? "Pause" : "Activate"}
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

      {activeTab === "giftcards" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={giftCardsCaptionId}
      >
        <table className="data-table">
          <caption id={giftCardsCaptionId}>Digital &amp; Physical Gift Cards Registry</caption>
          <thead>
            <tr>
              <th scope="col">Code</th>
              <th scope="col">Remaining / Initial</th>
              <th scope="col">Recipient</th>
              <th scope="col">Status</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {giftCards.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_GIFT_CARDS
                </th>
                <td colSpan={4}>No gift cards issued yet.</td>
              </tr>
            ) : (
              giftCards.map((gc) => (
                <tr key={gc.giftCardId}>
                  <th scope="row" className="mono">
                    {gc.code}
                  </th>
                  <td className="mono">
                    {formatMinorUnits(gc.currentBalanceMinor, gc.currencyCode)} /{" "}
                    {formatMinorUnits(gc.initialBalanceMinor, gc.currencyCode)}
                  </td>
                  <td className="mono">{gc.issuedToEmail ?? "unassigned"}</td>
                  <td>
                    <span className={`badge ${gc.isActive ? "badge-ok" : "badge-warn"}`}>
                      {gc.isActive ? "ACTIVE" : "DISABLED"}
                    </span>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => toggleGiftCardMutation.mutate(gc.giftCardId)}
                    >
                      {gc.isActive ? "Disable" : "Activate"}
                    </button>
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
        open={voucherDialogOpen}
        title="Create or Update Order Voucher"
        onClose={() => setVoucherDialogOpen(false)}
      >
        <form onSubmit={handleVoucherSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="v-code">Voucher Code</label>
            <input
              id="v-code"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              required
              pattern="[A-Z0-9_-]{2,40}"
            />
            <span className="error-msg">2-40 uppercase alphanumeric, _ or - characters.</span>
          </div>
          <div className="field">
            <label htmlFor="v-type">Discount Type</label>
            <select
              id="v-type"
              value={discountType}
              onChange={(e) =>
                setDiscountType(e.target.value === "FIXED" ? "FIXED" : "PERCENTAGE")
              }
            >
              <option value="PERCENTAGE">PERCENTAGE (bps)</option>
              <option value="FIXED">FIXED (major units)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="v-val">
              {discountType === "PERCENTAGE" ? "Basis Points (0-10000)" : "Fixed Amount (Major)"}
            </label>
            <input
              id="v-val"
              value={valueInput}
              onChange={(e) => setValueInput(e.target.value)}
              required
              pattern="\d+(\.\d{1,4})?"
            />
            <span className="error-msg">Enter a valid non-negative number.</span>
          </div>
          <div className="field">
            <label htmlFor="v-channel">Channel Slug (blank = all)</label>
            <input
              id="v-channel"
              value={channelSlug}
              onChange={(e) => setChannelSlug(e.target.value.toLowerCase())}
            />
          </div>
          <div className="field">
            <label htmlFor="v-min">Minimum Order (Major Units)</label>
            <input
              id="v-min"
              value={minOrderMajor}
              onChange={(e) => setMinOrderMajor(e.target.value)}
              required
              pattern="\d+(\.\d{1,4})?"
            />
          </div>
          <div className="field">
            <label htmlFor="v-limit">Usage Limit (blank = unlimited)</label>
            <input
              id="v-limit"
              type="number"
              min={1}
              value={usageLimit}
              onChange={(e) => setUsageLimit(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="v-per-cust">Per-Customer Limit (blank = unlimited)</label>
            <input
              id="v-per-cust"
              type="number"
              min={1}
              value={perCustomerLimit}
              onChange={(e) => setPerCustomerLimit(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="v-starts">Starts At (ISO-8601, optional)</label>
            <input
              id="v-starts"
              value={voucherStartsAt}
              onChange={(e) => setVoucherStartsAt(e.target.value)}
              placeholder="2026-12-01T00:00:00Z"
            />
          </div>
          <div className="field">
            <label htmlFor="v-ends">Ends At (ISO-8601, optional)</label>
            <input
              id="v-ends"
              value={voucherEndsAt}
              onChange={(e) => setVoucherEndsAt(e.target.value)}
              placeholder="2026-12-31T23:59:59Z"
            />
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="v-cats">Applicable Category Slugs (comma-separated, optional)</label>
            <input
              id="v-cats"
              value={applicableCategories}
              onChange={(e) => setApplicableCategories(e.target.value)}
              placeholder="mechanical-keyboards, accessories"
            />
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="v-groups">Eligible Customer Segments (comma-separated, optional)</label>
            <input
              id="v-groups"
              value={voucherGroupSlugs}
              onChange={(e) => setVoucherGroupSlugs(e.target.value)}
              placeholder="loyalty-gold, vip-diamond"
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertVoucherMutation.isPending}
            >
              Save Voucher Rule
            </button>
          </div>
        </form>
      </LightDismissDialog>

      <LightDismissDialog
        open={promoDialogOpen}
        title="Create or Update Promotion"
        onClose={() => setPromoDialogOpen(false)}
      >
        <form onSubmit={handlePromoSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="p-id">Promotion ID</label>
            <input
              id="p-id"
              value={promoId}
              onChange={(e) => setPromoId(e.target.value)}
              required
              minLength={2}
            />
          </div>
          <div className="field">
            <label htmlFor="p-name">Display Name</label>
            <input
              id="p-name"
              value={promoName}
              onChange={(e) => setPromoName(e.target.value)}
              required
              minLength={2}
            />
          </div>
          <div className="field">
            <label htmlFor="p-scope">Scope</label>
            <select
              id="p-scope"
              value={promoType}
              onChange={(e) =>
                setPromoType(e.target.value === "CATALOGUE" ? "CATALOGUE" : "ORDER")
              }
            >
              <option value="ORDER">ORDER</option>
              <option value="CATALOGUE">CATALOGUE</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="p-dtype">Discount Type</label>
            <select
              id="p-dtype"
              value={promoDiscountType}
              onChange={(e) =>
                setPromoDiscountType(e.target.value === "FIXED" ? "FIXED" : "PERCENTAGE")
              }
            >
              <option value="PERCENTAGE">PERCENTAGE (bps)</option>
              <option value="FIXED">FIXED (major units)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="p-val">
              {promoDiscountType === "PERCENTAGE" ? "Basis Points (0-10000)" : "Fixed Amount"}
            </label>
            <input
              id="p-val"
              value={promoValueInput}
              onChange={(e) => setPromoValueInput(e.target.value)}
              required
              pattern="\d+(\.\d{1,4})?"
            />
          </div>
          <div className="field">
            <label htmlFor="p-channels">Channels (comma-separated)</label>
            <input
              id="p-channels"
              value={promoChannels}
              onChange={(e) => setPromoChannels(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="p-groups">Eligible Segment Slugs (comma-separated)</label>
            <input
              id="p-groups"
              value={promoGroupSlugs}
              onChange={(e) => setPromoGroupSlugs(e.target.value)}
              placeholder="loyalty-gold, vip-diamond (blank = all)"
            />
          </div>
          <div className="field">
            <label htmlFor="p-excl">Exclusivity Group (prevents stacking)</label>
            <input
              id="p-excl"
              value={promoExclusivityGroup}
              onChange={(e) => setPromoExclusivityGroup(e.target.value)}
              placeholder="vip-tier-discount"
            />
          </div>
          <div className="field">
            <label htmlFor="p-prio">Priority (higher wins in group)</label>
            <input
              id="p-prio"
              type="number"
              value={promoPriority}
              onChange={(e) => setPromoPriority(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertPromoMutation.isPending}
            >
              Save Promotion
            </button>
          </div>
        </form>
      </LightDismissDialog>

      <LightDismissDialog
        open={gcDialogOpen}
        title="Issue Digital Gift Card"
        onClose={() => setGcDialogOpen(false)}
      >
        <form onSubmit={handleGiftCardSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="gc-cur">Currency (ISO-4217)</label>
            <input
              id="gc-cur"
              value={gcCurrency}
              onChange={(e) => setGcCurrency(e.target.value.toUpperCase())}
              required
              pattern="[A-Z]{3}"
            />
          </div>
          <div className="field">
            <label htmlFor="gc-amt">Initial Balance (Major Units)</label>
            <input
              id="gc-amt"
              value={gcAmountMajor}
              onChange={(e) => setGcAmountMajor(e.target.value)}
              required
              pattern="\d+(\.\d{1,4})?"
            />
          </div>
          <div className="field">
            <label htmlFor="gc-email">Recipient Email (optional, triggers email)</label>
            <input
              id="gc-email"
              type="email"
              value={gcEmail}
              onChange={(e) => setGcEmail(e.target.value)}
              placeholder="vip@example.com"
            />
          </div>
          <div className="field">
            <label htmlFor="gc-note">Gift Note</label>
            <input
              id="gc-note"
              value={gcNote}
              onChange={(e) => setGcNote(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={issueGiftCardMutation.isPending}
            >
              Issue Gift Card
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
