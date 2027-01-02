import { lazy, Suspense, useEffect, useState } from "react";
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
  useRouterState,
  type RouterHistory,
} from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "./api/rpc-client.ts";
import { ValidationAriaSync } from "./components/ValidationSync.tsx";
import { ToastProvider } from "./components/Toast.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { OverviewPage } from "./routes/OverviewPage.tsx";

const GrowthEngagementPage = lazy(() =>
  import("./routes/GrowthEngagementPage.tsx").then((m) => ({
    default: m.GrowthEngagementPage,
  }))
);

const OrdersOmsPage = lazy(() =>
  import("./routes/OrdersOmsPage.tsx").then((m) => ({ default: m.OrdersOmsPage }))
);
const CartsPaymentsPage = lazy(() =>
  import("./routes/CartsPaymentsPage.tsx").then((m) => ({ default: m.CartsPaymentsPage }))
);
const InventoryOutboxPage = lazy(() =>
  import("./routes/InventoryOutboxPage.tsx").then((m) => ({ default: m.InventoryOutboxPage }))
);
const McpCopilotPage = lazy(() =>
  import("./routes/McpCopilotPage.tsx").then((m) => ({ default: m.McpCopilotPage }))
);
const PimIntegrationPage = lazy(() =>
  import("./routes/PimIntegrationPage.tsx").then((m) => ({ default: m.PimIntegrationPage }))
);
const B2bPage = lazy(() =>
  import("./routes/B2bPage.tsx").then((m) => ({ default: m.B2bPage }))
);
const CustomersRbacPage = lazy(() =>
  import("./routes/CustomersRbacPage.tsx").then((m) => ({ default: m.CustomersRbacPage }))
);
const DiscountsPage = lazy(() =>
  import("./routes/DiscountsPage.tsx").then((m) => ({ default: m.DiscountsPage }))
);
const CatalogMediaPage = lazy(() =>
  import("./routes/CatalogMediaPage.tsx").then((m) => ({ default: m.CatalogMediaPage }))
);
const TaxonomyPage = lazy(() =>
  import("./routes/TaxonomyPage.tsx").then((m) => ({ default: m.TaxonomyPage }))
);
const SitesShippingTaxPage = lazy(() =>
  import("./routes/SitesShippingTaxPage.tsx").then((m) => ({ default: m.SitesShippingTaxPage }))
);

export interface AdminRouterContext {
  readonly rpc: AdminRpcClient;
  readonly queryClient: QueryClient;
}

type NavTabValue =
  | "orders"
  | "rma"
  | "edits"
  | "invoices"
  | "customers"
  | "segments"
  | "subscriptions"
  | "rbac"
  | "products"
  | "media"
  | "sites"
  | "shipping"
  | "tax"
  | "fx"
  | "email"
  | "vouchers"
  | "promotions"
  | "giftcards";

interface NavChildItem {
  readonly to: string;
  readonly tab?: NavTabValue;
  readonly label: string;
}

interface NavParentGroup {
  readonly id: string;
  readonly label: string;
  readonly defaultExpanded?: boolean;
  readonly items: readonly NavChildItem[];
}

const NAV_TREE: readonly NavParentGroup[] = [
  {
    id: "catalog",
    label: "Catalog",
    defaultExpanded: true,
    items: [
      { to: "/catalog", label: "Products" },
      { to: "/catalog", tab: "media", label: "Media Library" },
      { to: "/taxonomy", label: "Categories & Collections" },
    ],
  },
  {
    id: "orders",
    label: "Orders",
    defaultExpanded: true,
    items: [
      { to: "/orders", label: "Orders" },
      { to: "/orders", tab: "rma", label: "RMA & Cancels" },
      { to: "/orders", tab: "edits", label: "Order Edits" },
      { to: "/orders", tab: "invoices", label: "Invoices" },
      { to: "/carts-payments", label: "Carts & Payments" },
    ],
  },
  {
    id: "customers",
    label: "Customers",
    defaultExpanded: false,
    items: [
      { to: "/customers", label: "Customers & GDPR" },
      { to: "/customers", tab: "segments", label: "Groups & Segments" },
      { to: "/customers", tab: "subscriptions", label: "Subscriptions" },
      { to: "/customers", tab: "rbac", label: "RBAC & Audit Logs" },
      { to: "/b2b", label: "B2B & PO Approvals" },
      { to: "/growth", label: "Reviews & Loyalty" },
    ],
  },
  {
    id: "discounts",
    label: "Discounts",
    defaultExpanded: false,
    items: [
      { to: "/discounts", label: "Vouchers" },
      { to: "/discounts", tab: "promotions", label: "Promotions" },
      { to: "/discounts", tab: "giftcards", label: "Gift Cards" },
    ],
  },
  {
    id: "operations",
    label: "Operations",
    defaultExpanded: false,
    items: [
      { to: "/inventory", label: "Inventory & Outbox" },
      { to: "/pim", label: "PIM Integration" },
      { to: "/mcp", label: "MCP Copilot" },
    ],
  },
  {
    id: "configuration",
    label: "Configuration",
    defaultExpanded: false,
    items: [
      { to: "/settings", label: "Global Sites" },
      { to: "/settings", tab: "shipping", label: "Shipping" },
      { to: "/settings", tab: "tax", label: "Tax Rules" },
      { to: "/settings", tab: "fx", label: "FX Rates" },
      { to: "/settings", tab: "email", label: "Email & Logs" },
    ],
  },
];

const THEME_STORAGE_KEY = "super_admin_theme";
const NAV_EXPANDED_KEY = "super_admin_nav_expanded";
const SIDEBAR_COLLAPSED_KEY = "super_admin_sidebar_collapsed";

function readInitialTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "light";
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function readInitialExpanded(): Record<string, boolean> {
  const defaults: Record<string, boolean> = {};
  for (const g of NAV_TREE) defaults[g.id] = Boolean(g.defaultExpanded);
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(NAV_EXPANDED_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const g of NAV_TREE) {
      if (typeof parsed[g.id] === "boolean") {
        defaults[g.id] = parsed[g.id] as boolean;
      }
    }
  } catch {
    // Ignore invalid JSON
  }
  return defaults;
}

function readSidebarCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function parseTabParam<T extends string>(
  search: Record<string, unknown>,
  allowed: readonly T[],
  fallback: T
): T {
  const raw = search["tab"];
  if (typeof raw === "string" && (allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  return fallback;
}

function NavGroupIcon({ id }: { readonly id: string }) {
  const common = {
    className: "nav-icon",
    width: 15,
    height: 15,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.45,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (id) {
    case "home":
      return (
        <svg {...common}>
          <path d="M2.5 7.2L8 2.5l5.5 4.7V13a1 1 0 0 1-1 1h-3v-3.5h-3V14h-3a1 1 0 0 1-1-1V7.2Z" />
        </svg>
      );
    case "catalog":
      return (
        <svg {...common}>
          <path d="M2.5 4.5 8 2l5.5 2.5v7L8 14l-5.5-2.5v-7Z" />
          <path d="M2.5 4.5 8 7l5.5-2.5M8 7v7" />
        </svg>
      );
    case "orders":
      return (
        <svg {...common}>
          <rect x="3" y="2.2" width="10" height="11.6" rx="1.6" />
          <path d="M5.5 6h5M5.5 8.8h5M5.5 11.4h3" />
        </svg>
      );
    case "customers":
      return (
        <svg {...common}>
          <circle cx="8" cy="5.5" r="2.5" />
          <path d="M3 13.5c.6-2.4 2.5-3.8 5-3.8s4.4 1.4 5 3.8" />
        </svg>
      );
    case "discounts":
      return (
        <svg {...common}>
          <path d="M2.2 8.2L7.8 2.6h4.8a1.2 1.2 0 0 1 1.2 1.2v4.8l-5.6 5.6a1.4 1.4 0 0 1-2 0L2.2 10.2a1.4 1.4 0 0 1 0-2Z" />
          <circle cx="10.8" cy="5.2" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case "operations":
      return (
        <svg {...common}>
          <path d="M2.5 8h2.4l1.5-4 2.2 8 1.5-4h3.4" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1" />
        </svg>
      );
  }
}

function ChevronIcon() {
  return (
    <svg
      className="nav-chevron"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function isChildItemActive(pathname: string, currentTab: string | undefined, item: NavChildItem): boolean {
  const normPath = pathname.replace(/\/+$/, "") || "/";
  if (normPath !== item.to) return false;
  if (item.tab) return currentTab === item.tab;
  return !currentTab;
}

const rootRoute = createRootRouteWithContext<AdminRouterContext>()({
  component: function AdminRootLayout() {
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const [theme, setTheme] = useState<"light" | "dark">(readInitialTheme);
    const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(readInitialExpanded);
    const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed);

    const loc = useRouterState({
      select: (s) => ({
        pathname: s.location.pathname,
        tab: typeof (s.location.search as Record<string, unknown> | undefined)?.["tab"] === "string"
          ? ((s.location.search as Record<string, unknown>)["tab"] as string)
          : undefined,
      }),
    });

    const closeMobileNav = () => setMobileNavOpen(false);
    const normPath = loc.pathname.replace(/\/+$/, "") || "/";

    // Auto-expand the parent group containing the active route
    useEffect(() => {
      const owner = NAV_TREE.find((g) => g.items.some((item) => item.to === normPath));
      if (owner && !expandedGroups[owner.id]) {
        setExpandedGroups((prev) => ({ ...prev, [owner.id]: true }));
      }
    }, [normPath]);

    useEffect(() => {
      if (typeof document !== "undefined") {
        document.documentElement.dataset.theme = theme;
      }
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(THEME_STORAGE_KEY, theme);
        } catch {
          // Ignore storage quota errors
        }
      }
    }, [theme]);

    useEffect(() => {
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(NAV_EXPANDED_KEY, JSON.stringify(expandedGroups));
        } catch {
          // Ignore storage quota errors
        }
      }
    }, [expandedGroups]);

    useEffect(() => {
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? "1" : "0");
        } catch {
          // Ignore storage quota errors
        }
      }
    }, [sidebarCollapsed]);

    const toggleTheme = () => setTheme((prev) => (prev === "light" ? "dark" : "light"));
    const toggleGroup = (id: string) =>
      setExpandedGroups((prev) => ({ ...prev, [id]: !prev[id] }));

    const allMatches = NAV_TREE.flatMap((g) =>
      g.items.map((item) => ({ group: g.label, item }))
    );
    const activeMatch =
      allMatches.find((m) => isChildItemActive(normPath, loc.tab, m.item)) ??
      allMatches.find((m) => m.item.to === normPath);

    const breadcrumbGroup = activeMatch?.group ?? "Home";
    const breadcrumbLabel = activeMatch?.item.label ?? "Overview & Ledger";

    return (
      <ToastProvider>
        <div className="mobile-topbar">
          <button
            type="button"
            className="btn"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((prev) => !prev)}
          >
            ☰ Menu
          </button>
          <span className="brand-title">Super Ecommerce</span>
          <button
            type="button"
            className="btn"
            aria-label={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
            onClick={toggleTheme}
            style={{ paddingInline: "0.55rem" }}
          >
            {theme === "light" ? "Dark" : "Light"}
          </button>
        </div>
        <div
          className={mobileNavOpen ? "mobile-nav-backdrop open" : "mobile-nav-backdrop"}
          aria-hidden="true"
          onClick={closeMobileNav}
        />
        <div className={sidebarCollapsed ? "admin-shell sidebar-collapsed" : "admin-shell"}>
          <ValidationAriaSync />
          <aside
            className={mobileNavOpen ? "admin-sidebar mobile-open" : "admin-sidebar"}
            aria-label="Merchant Backoffice Navigation"
          >
            <div className="brand-lockup">
              <span className="brand-mark" aria-hidden="true">
                SE
              </span>
              <div className="brand-copy">
                <span className="brand-title">Super Ecommerce</span>
                <span className="brand-subtitle">v0.20.0 Studio</span>
              </div>
            </div>
            <CommandPalette />
            <nav aria-label="Primary sections" onClick={(e) => {
              if ((e.target as HTMLElement).closest("a")) closeMobileNav();
            }}>
              <ul className="nav-list" style={{ marginBlockEnd: "0.5rem" }}>
                <li>
                  <Link
                    to="/"
                    className="nav-link nav-home-link"
                    activeOptions={{ exact: true }}
                    activeProps={{ "aria-current": "page" }}
                  >
                    <span className="nav-label-wrap">
                      <NavGroupIcon id="home" />
                      <span>Home</span>
                    </span>
                  </Link>
                </li>
              </ul>

              {NAV_TREE.map((group) => {
                const isExpanded = Boolean(expandedGroups[group.id]);
                const groupHasActive = group.items.some((it) => it.to === normPath);
                const listId = `nav-group-list-${group.id}`;
                return (
                  <div className="nav-tree-group" key={group.id}>
                    <button
                      type="button"
                      className={groupHasActive ? "nav-parent-btn active" : "nav-parent-btn"}
                      aria-expanded={isExpanded}
                      aria-controls={listId}
                      onClick={() => toggleGroup(group.id)}
                    >
                      <span className="nav-label-wrap">
                        <NavGroupIcon id={group.id} />
                        <span>{group.label}</span>
                      </span>
                      <ChevronIcon />
                    </button>
                    {isExpanded ? (
                      <ul id={listId} className="nav-children-list">
                        {group.items.map((item) => {
                          const active = isChildItemActive(normPath, loc.tab, item);
                          return (
                            <li key={`${item.to}:${item.tab ?? "default"}`}>
                              <Link
                                to={item.to}
                                search={item.tab ? { tab: item.tab } : {}}
                                className="nav-child-link"
                                activeOptions={{ exact: true, includeSearch: true }}
                                activeProps={{}}
                                aria-current={active ? "page" : undefined}
                              >
                                {item.label}
                              </Link>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                );
              })}
            </nav>
            <div className="sidebar-footer">
              <div className="operator-row">
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span className="operator-avatar" aria-hidden="true">
                    A
                  </span>
                  <div style={{ fontSize: "0.78rem", lineHeight: 1.2 }}>
                    <div style={{ fontWeight: 600 }}>Admin Studio</div>
                    <div style={{ color: "var(--text-muted)", fontSize: "0.7rem" }}>v0.20.0</div>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn"
                  aria-label={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
                  onClick={toggleTheme}
                  style={{ minBlockSize: "28px", padding: "0.2rem 0.5rem", fontSize: "0.74rem" }}
                >
                  {theme === "light" ? "Dark" : "Light"}
                </button>
              </div>
              <form method="post" action="/api/admin/logout">
                <button type="submit" className="btn" style={{ inlineSize: "100%" }}>
                  Sign Out
                </button>
              </form>
            </div>
          </aside>
          <div className="admin-workspace">
            <header className="studio-topbar" aria-label="Workspace toolbar">
              <div className="studio-breadcrumb">
                <button
                  type="button"
                  className="btn sidebar-toggle-btn"
                  aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                  aria-expanded={!sidebarCollapsed}
                  onClick={() => setSidebarCollapsed((prev) => !prev)}
                >
                  {sidebarCollapsed ? "»" : "«"}
                </button>
                <span>{breadcrumbGroup}</span>
                <span aria-hidden="true">/</span>
                <strong>{breadcrumbLabel}</strong>
              </div>
              <div className="btn-row">
                <a href="/" target="_blank" rel="noreferrer" className="btn">
                  Storefront ↗
                </a>
                <button
                  type="button"
                  className="btn"
                  aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
                  onClick={toggleTheme}
                >
                  {theme === "light" ? "Dark mode" : "Light mode"}
                </button>
              </div>
            </header>
            <main className="admin-main">
              <Suspense fallback={<div className="card">Loading studio module...</div>}>
                <Outlet />
              </Suspense>
            </main>
          </div>
        </div>
      </ToastProvider>
    );
  },
});

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: function OverviewRouteComponent() {
    const { rpc } = overviewRoute.useRouteContext();
    return <OverviewPage rpc={rpc} />;
  },
});

const ordersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/orders",
  validateSearch: (search: Record<string, unknown>) => ({
    tab: parseTabParam(search, ["orders", "rma", "edits", "invoices"] as const, "orders"),
  }),
  component: function OrdersRouteComponent() {
    const { rpc } = ordersRoute.useRouteContext();
    const { tab } = ordersRoute.useSearch();
    return <OrdersOmsPage key={tab} rpc={rpc} initialTab={tab} />;
  },
});

const cartsPaymentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/carts-payments",
  component: function CartsPaymentsRouteComponent() {
    const { rpc } = cartsPaymentsRoute.useRouteContext();
    return <CartsPaymentsPage rpc={rpc} />;
  },
});

const inventoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inventory",
  component: function InventoryRouteComponent() {
    const { rpc } = inventoryRoute.useRouteContext();
    return <InventoryOutboxPage rpc={rpc} />;
  },
});

const mcpRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mcp",
  component: function McpRouteComponent() {
    const { rpc } = mcpRoute.useRouteContext();
    return <McpCopilotPage rpc={rpc} />;
  },
});

const pimRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pim",
  component: function PimRouteComponent() {
    const { rpc } = pimRoute.useRouteContext();
    return <PimIntegrationPage rpc={rpc} />;
  },
});

const b2bRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/b2b",
  component: function B2bRouteComponent() {
    const { rpc } = b2bRoute.useRouteContext();
    return <B2bPage rpc={rpc} />;
  },
});

const customersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/customers",
  validateSearch: (search: Record<string, unknown>) => ({
    tab: parseTabParam(search, ["customers", "segments", "subscriptions", "rbac"] as const, "customers"),
  }),
  component: function CustomersRouteComponent() {
    const { rpc } = customersRoute.useRouteContext();
    const { tab } = customersRoute.useSearch();
    return <CustomersRbacPage key={tab} rpc={rpc} initialTab={tab} />;
  },
});

const discountsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/discounts",
  validateSearch: (search: Record<string, unknown>) => ({
    tab: parseTabParam(search, ["vouchers", "promotions", "giftcards"] as const, "vouchers"),
  }),
  component: function DiscountsRouteComponent() {
    const { rpc } = discountsRoute.useRouteContext();
    const { tab } = discountsRoute.useSearch();
    return <DiscountsPage key={tab} rpc={rpc} initialTab={tab} />;
  },
});

const catalogRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/catalog",
  validateSearch: (search: Record<string, unknown>) => ({
    tab: parseTabParam(search, ["products", "media"] as const, "products"),
  }),
  component: function CatalogRouteComponent() {
    const { rpc } = catalogRoute.useRouteContext();
    const { tab } = catalogRoute.useSearch();
    return <CatalogMediaPage key={tab} rpc={rpc} initialTab={tab} />;
  },
});

const taxonomyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/taxonomy",
  component: function TaxonomyRouteComponent() {
    const { rpc } = taxonomyRoute.useRouteContext();
    return <TaxonomyPage rpc={rpc} />;
  },
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (search: Record<string, unknown>) => ({
    tab: parseTabParam(search, ["sites", "shipping", "tax", "fx", "email"] as const, "sites"),
  }),
  component: function SettingsRouteComponent() {
    const { rpc } = settingsRoute.useRouteContext();
    const { tab } = settingsRoute.useSearch();
    return <SitesShippingTaxPage key={tab} rpc={rpc} initialTab={tab} />;
  },
});

const growthRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/growth",
  component: function GrowthRouteComponent() {
    const { rpc } = growthRoute.useRouteContext();
    return <GrowthEngagementPage rpc={rpc} />;
  },
});

const routeTree = rootRoute.addChildren([
  overviewRoute,
  ordersRoute,
  cartsPaymentsRoute,
  inventoryRoute,
  growthRoute,
  mcpRoute,
  pimRoute,
  b2bRoute,
  customersRoute,
  catalogRoute,
  taxonomyRoute,
  settingsRoute,
  discountsRoute,
]);

export function buildAdminRouter(options: {
  readonly rpc: AdminRpcClient;
  readonly queryClient: QueryClient;
  readonly basepath?: string;
  readonly initialEntries?: string[];
}) {
  const history: RouterHistory = options.initialEntries
    ? createMemoryHistory({ initialEntries: options.initialEntries })
    : createBrowserHistory();

  return createRouter({
    routeTree,
    basepath: options.basepath ?? "/admin-spa",
    history,
    defaultNotFoundComponent: function AdminNotFoundFallback() {
      return <OverviewPage rpc={options.rpc} />;
    },
    context: {
      rpc: options.rpc,
      queryClient: options.queryClient,
    },
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof buildAdminRouter>;
  }
}
