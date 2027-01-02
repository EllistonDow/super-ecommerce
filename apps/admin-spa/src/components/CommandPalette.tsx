import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { LightDismissDialog } from "./LightDismissDialog.tsx";

export interface CommandRouteItem {
  readonly to: string;
  readonly label: string;
  readonly keywords: string;
}

export const ADMIN_COMMAND_ROUTES: readonly CommandRouteItem[] = [
  { to: "/", label: "Overview & Ledger", keywords: "home dashboard gmv ledger charts kpi" },
  { to: "/orders", label: "Orders & OMS Studio", keywords: "orders oms rma returns cancel fulfill" },
  { to: "/carts-payments", label: "Carts & PaymentIntents", keywords: "carts stripe payments checkout" },
  { to: "/inventory", label: "MSI & Saga Outbox", keywords: "inventory warehouse stock outbox saga" },
  { to: "/growth", label: "Reviews, Loyalty & Wishlist", keywords: "reviews moderation loyalty points vip wishlist growth" },
  { to: "/catalog", label: "Catalog & Media", keywords: "products sku media images upload i18n" },
  { to: "/taxonomy", label: "Categories & Collections", keywords: "categories collections taxonomy nav" },
  { to: "/settings", label: "Sites, Shipping & Tax", keywords: "sites channels shipping tax fx email" },
  { to: "/discounts", label: "Discounts & Vouchers", keywords: "vouchers coupons promotions gift cards" },
  { to: "/customers", label: "Customers & RBAC", keywords: "customers rbac roles subscriptions gdpr" },
  { to: "/b2b", label: "B2B & PO Approvals", keywords: "b2b companies purchase orders credit" },
  { to: "/pim", label: "PIM Integration", keywords: "pim akeneo webhook sync" },
  { to: "/mcp", label: "MCP Copilot", keywords: "mcp ai copilot diagnostics tools" },
];

export function CommandPalette() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ADMIN_COMMAND_ROUTES;
    return ADMIN_COMMAND_ROUTES.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.to.toLowerCase().includes(q)
    );
  }, [query]);

  const selectRoute = (to: string) => {
    setOpen(false);
    setQuery("");
    void navigate({ to });
  };

  return (
    <>
      <button
        type="button"
        className="cmdk-trigger"
        onClick={() => setOpen(true)}
        aria-label="Open command palette"
      >
        <span>Jump to...</span>
        <kbd>⌘K</kbd>
      </button>
      <LightDismissDialog
        open={open}
        title="Command Palette"
        onClose={() => {
          setOpen(false);
          setQuery("");
        }}
      >
        <div className="field">
          <label htmlFor="cmdk-search" className="visually-hidden">
            Search admin routes
          </label>
          <input
            id="cmdk-search"
            type="search"
            placeholder="Jump to route or domain (e.g. Reviews, Orders, FX)..."
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && filtered[0]) {
                e.preventDefault();
                selectRoute(filtered[0].to);
              }
            }}
          />
        </div>
        <ul className="cmdk-list" role="listbox" aria-label="Matching sections">
          {filtered.length === 0 ? (
            <li className="cmdk-empty">No matching admin section.</li>
          ) : (
            filtered.map((item) => (
              <li key={item.to}>
                <button
                  type="button"
                  className="cmdk-item"
                  onClick={() => selectRoute(item.to)}
                >
                  <span>{item.label}</span>
                  <span className="mono cmdk-path">{item.to}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      </LightDismissDialog>
    </>
  );
}
