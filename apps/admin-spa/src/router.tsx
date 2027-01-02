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

const NAV_GROUPS = [
  {
    label: "Home",
    items: [{ to: "/", label: "Overview & Ledger", exact: true }],
  },
  {
    label: "Catalog",
    items: [
      { to: "/catalog", label: "Products & Media" },
      { to: "/taxonomy", label: "Categories & Collections" },
    ],
  },
  {
    label: "Orders",
    items: [
      { to: "/orders", label: "Orders & OMS" },
      { to: "/carts-payments", label: "Carts & Payments" },
    ],
  },
  {
    label: "Customers",
    items: [
      { to: "/customers", label: "Customers & RBAC" },
      { to: "/b2b", label: "B2B & PO Approvals" },
      { to: "/growth", label: "Reviews & Loyalty" },
    ],
  },
  {
    label: "Discounts",
    items: [{ to: "/discounts", label: "Vouchers & Gift Cards" }],
  },
  {
    label: "Operations",
    items: [
      { to: "/inventory", label: "Inventory & Outbox" },
      { to: "/pim", label: "PIM Integration" },
      { to: "/mcp", label: "MCP Copilot" },
    ],
  },
  {
    label: "Configuration",
    items: [{ to: "/settings", label: "Sites, Shipping & Tax" }],
  },
] as const;

const THEME_STORAGE_KEY = "super_admin_theme";

function readInitialTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "light";
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

const rootRoute = createRootRouteWithContext<AdminRouterContext>()({
  component: function AdminRootLayout() {
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const [theme, setTheme] = useState<"light" | "dark">(readInitialTheme);
    const pathname = useRouterState({ select: (s) => s.location.pathname });
    const closeMobileNav = () => setMobileNavOpen(false);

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

    const toggleTheme = () => setTheme((prev) => (prev === "light" ? "dark" : "light"));

    const activeItem =
      NAV_GROUPS.flatMap((g) => g.items.map((item) => ({ ...item, group: g.label }))).find(
        (item) => (pathname.replace(/\/+$/, "") || "/") === (item.to === "/" ? "/" : item.to)
      ) ?? { group: "Home", label: "Overview & Ledger" };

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
        <div className="admin-shell">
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
                <span className="brand-subtitle">v0.13.0 Studio</span>
              </div>
            </div>
            <CommandPalette />
            <nav aria-label="Primary sections" onClick={closeMobileNav}>
              {NAV_GROUPS.map((group) => (
                <div className="nav-group" key={group.label}>
                  <div className="nav-group-label">{group.label}</div>
                  <ul className="nav-list">
                    {group.items.map((item) => (
                      <li key={item.to}>
                        <Link
                          to={item.to}
                          className="nav-link"
                          activeOptions={"exact" in item && item.exact ? { exact: true } : undefined}
                          activeProps={{ "aria-current": "page" }}
                        >
                          <span>{item.label}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </nav>
            <div className="sidebar-footer">
              <div className="operator-row">
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span className="operator-avatar" aria-hidden="true">
                    A
                  </span>
                  <div style={{ fontSize: "0.78rem", lineHeight: 1.2 }}>
                    <div style={{ fontWeight: 600 }}>Admin Studio</div>
                    <div style={{ color: "var(--text-muted)", fontSize: "0.7rem" }}>v0.13.0</div>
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
                <span>{activeItem.group}</span>
                <span aria-hidden="true">/</span>
                <strong>{activeItem.label}</strong>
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
  component: function OrdersRouteComponent() {
    const { rpc } = ordersRoute.useRouteContext();
    return <OrdersOmsPage rpc={rpc} />;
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
  component: function CustomersRouteComponent() {
    const { rpc } = customersRoute.useRouteContext();
    return <CustomersRbacPage rpc={rpc} />;
  },
});

const discountsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/discounts",
  component: function DiscountsRouteComponent() {
    const { rpc } = discountsRoute.useRouteContext();
    return <DiscountsPage rpc={rpc} />;
  },
});

const catalogRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/catalog",
  component: function CatalogRouteComponent() {
    const { rpc } = catalogRoute.useRouteContext();
    return <CatalogMediaPage rpc={rpc} />;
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
  component: function SettingsRouteComponent() {
    const { rpc } = settingsRoute.useRouteContext();
    return <SitesShippingTaxPage rpc={rpc} />;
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
