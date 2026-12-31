import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { createAdminRpcClient } from "./api/rpc-client.ts";
import { buildAdminRouter } from "./router.tsx";
import "./styles/app.css";

if (typeof window !== "undefined" && window.location.pathname === "/admin-spa") {
  window.history.replaceState(
    null,
    "",
    `/admin-spa/${window.location.search}${window.location.hash}`
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: 1,
    },
  },
});

let redirectingToLogin = false;
const rpc = createAdminRpcClient({
  onUnauthorized: () => {
    if (typeof window === "undefined" || redirectingToLogin) return;
    if (window.location.pathname === "/api/admin/login") return;
    redirectingToLogin = true;
    window.location.assign("/api/admin/login");
  },
});
const router = buildAdminRouter({
  rpc,
  queryClient,
  basepath: "/admin-spa",
});

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>
  );
}
