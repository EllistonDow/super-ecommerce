import { lazy, Suspense, useState } from "react";
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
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

const rootRoute = createRootRouteWithContext<AdminRouterContext>()({
  component: function AdminRootLayout() {
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const closeMobileNav = () => setMobileNavOpen(false);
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
          <span className="mono" style={{ fontSize: "0.75rem" }}>
            v0.11.0
          </span>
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
              <span className="brand-title">Super Ecommerce</span>
              <span className="brand-subtitle">v0.11.0 React 19 + TanStack</span>
            </div>
            <CommandPalette />
            <nav aria-label="Primary sections" onClick={closeMobileNav}>
            <ul className="nav-list">
              <li>
                <Link
                  to="/"
                  className="nav-link"
                  activeOptions={{ exact: true }}
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Overview &amp; Ledger</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/orders"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Orders &amp; OMS Studio</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/carts-payments"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Carts &amp; PaymentIntents</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/inventory"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>MSI &amp; Saga Outbox</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/growth"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Reviews &amp; Loyalty</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/mcp"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>MCP Copilot</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/pim"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>PIM Integration</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/b2b"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>B2B &amp; PO Approvals</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/customers"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Customers &amp; RBAC</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/catalog"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Catalog &amp; Media</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/taxonomy"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Categories &amp; Collections</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/settings"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Sites, Shipping &amp; Tax</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/discounts"
                  className="nav-link"
                  activeProps={{ "aria-current": "page" }}
                >
                  <span>Discounts &amp; Vouchers</span>
                </Link>
              </li>
            </ul>
          </nav>
          <form method="post" action="/api/admin/logout" style={{ marginTop: "auto" }}>
            <button type="submit" className="btn" style={{ inlineSize: "100%" }}>
              Sign Out
            </button>
          </form>
        </aside>
        <main className="admin-main">
          <Suspense fallback={<div className="card">Loading studio module...</div>}>
            <Outlet />
          </Suspense>
        </main>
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
