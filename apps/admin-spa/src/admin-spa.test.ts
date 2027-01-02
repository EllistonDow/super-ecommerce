import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createServer as createViteServer } from "vite";
import { OfflinePgPool } from "@super-ecommerce/db";
import { createSuperCommerceGateway } from "../../api/src/index.ts";
import {
  currencyExponent,
  formatMinorUnits,
  parseDecimalToMinorUnits,
} from "./lib/money.ts";
import { createAdminRpcClient } from "./api/rpc-client.ts";

const SPA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("@super-ecommerce/admin-spa (React 19 + TanStack Backoffice)", () => {
  it("formats and parses ISO-4217 0/2/3/4-decimal currencies with zero floating-point math", () => {
    assert.equal(currencyExponent("JPY"), 0);
    assert.equal(currencyExponent("USD"), 2);
    assert.equal(currencyExponent("KWD"), 3);
    assert.equal(currencyExponent("CLF"), 4);

    assert.equal(formatMinorUnits("28000", "USD"), "USD 280.00");
    assert.equal(formatMinorUnits("-16500", "USD"), "-USD 165.00");
    assert.equal(formatMinorUnits("15800", "JPY"), "JPY 15800");
    assert.equal(formatMinorUnits("12345", "KWD"), "KWD 12.345");

    assert.equal(parseDecimalToMinorUnits("25.50", "USD"), 2_550n);
    assert.equal(parseDecimalToMinorUnits("1500", "JPY"), 1_500n);
    assert.equal(parseDecimalToMinorUnits("9.875", "KWD"), 9_875n);
    assert.throws(() => parseDecimalToMinorUnits("12.5", "JPY"));
  });

  it("executes typed AdminRpcClient against gateway (/rpc/*, /mcp, /healthz) and serves /admin-spa bundle safely", async () => {
    const pg = new OfflinePgPool();
    const gw = createSuperCommerceGateway({ pgPool: pg });
    await gw.ready();

    await gw.inventoryService.upsertExternalSlots([
      {
        warehouseId: "WH-SPA-1",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-SPA-KB",
        quantityOnHand: 20,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
      {
        warehouseId: "WH-SPA-1",
        priorityRank: 1,
        linkedToChannel: true,
        supportsShippingZone: true,
        variantId: "SKU-SPA-CAP",
        quantityOnHand: 15,
        quantityReserved: 0,
        quantityAllocated: 0,
      },
    ]);

    // Seed a checkout via gateway so Orders, SKU Analytics, and Trial Balance have live data
    await gw.rpcClient.checkout.complete({
      idempotencyKey: "spa-seed-chk-1",
      input: {
        checkoutId: "chk_spa_1",
        channelSlug: "us-retail",
        stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
        allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
        paymentToken: "pm_card_visa",
        cart: {
          currencyCode: "USD",
          taxMode: "TAX_EXCLUSIVE",
          shippingBaseAmount: 1_000n,
          shippingTaxRateBps: 0,
          lines: [
            {
              lineId: "L-KB",
              variantId: "SKU-SPA-KB",
              quantity: 1,
              baseUnitPrice: 20_000n,
              taxRateBps: 1000,
            },
          ],
        },
      },
    });

    const rpc = createAdminRpcClient({
      baseUrl: "http://localhost",
      fetchImpl: (input, init) => gw.fetch(new Request(String(input), init)),
    });

    const health = await rpc.getHealth();
    assert.equal(health.status, "ok");
    assert.equal(health.version, "0.20.0");

    const tbBefore = await rpc.ledger.getTrialBalance("USD");
    assert.equal(tbBefore.isBalanced, true);
    assert.equal(tbBefore.grandTotalDebits, "23000");

    const page = await rpc.orders.list({ limit: 10 });
    assert.equal(page.items.length, 1);
    const orderId = page.items[0]!.orderId;

    // Perform OMS Order Edit through AdminRpcClient
    const editRes = await rpc.orders.edit({
      idempotencyKey: "spa-rpc-edit-1",
      input: {
        editId: "oe_spa_1",
        orderId,
        editedBy: "admin-spa@kronos.io",
        reason: "Add keycap set via Admin SPA",
        paymentTokenForIncrementalCapture: "pm_card_visa_inc",
        lineMutations: [
          {
            lineId: "L-CAP",
            variantId: "SKU-SPA-CAP",
            quantity: 1,
            baseUnitPrice: "4000",
            taxRateBps: 1000,
          },
        ],
      },
    });
    assert.equal(editRes.status, "COMPLETED");
    assert.equal(editRes.output?.deltaGrossAmount, "4400");

    const tbAfter = await rpc.ledger.getTrialBalance("USD");
    assert.equal(tbAfter.isBalanced, true);
    assert.equal(tbAfter.grandTotalDebits, "27400");

    const tools = await rpc.mcp.listToolsJsonRpc();
    assert.ok(tools.some((t) => t.name === "diagnose_price_waterfall"));

    const companies = await rpc.b2b.listCompanies();
    assert.ok(companies.length >= 1);
    const roles = await rpc.rbac.listRoles();
    assert.ok(Array.isArray(roles));
    const upsertedRole = await rpc.rbac.upsertRole({
      roleSlug: "SPA_TEST_AUDITOR",
      displayName: "SPA Test Auditor",
      permissions: ["cockpit:read"],
    });
    assert.equal(upsertedRole.roleSlug, "SPA_TEST_AUDITOR");
    const adjustedSlot = await rpc.inventory.adjustSlot({
      warehouseId: "WH-SPA-1",
      variantId: "SKU-SPA-KB",
      quantityOnHand: 30,
    });
    assert.equal(adjustedSlot.quantityOnHand, 30);

    const fulfilled = await rpc.orders.fulfill({
      idempotencyKey: "spa-fulfill-order-1",
      input: { orderId, carrier: "DHL", trackingNumber: "DHL-SPA-1" },
    });
    assert.equal(fulfilled.status, "COMPLETED");
    assert.ok(fulfilled.output?.fulfillmentId);

    const channel = await rpc.channels.upsert({
      slug: "jp-retail",
      name: "Japan Flagship",
      currencyCode: "JPY",
      defaultCountry: "JP",
      taxInclusionMode: "TAX_INCLUSIVE",
    });
    assert.equal(channel.slug, "jp-retail");
    const listedChannels = await rpc.channels.list(true);
    assert.ok(listedChannels.some((c) => c.slug === "jp-retail" && c.currencyCode === "JPY"));

    const savedVoucher = await rpc.discounts.upsertVoucher({
      code: "SPA10",
      discountType: "PERCENTAGE",
      discountValue: "1000",
      channelSlug: "us-retail",
      minOrderAmount: "0",
      usageLimit: 5,
      perCustomerLimit: 1,
      isActive: true,
    });
    assert.equal(savedVoucher.code, "SPA10");
    assert.equal(savedVoucher.perCustomerLimit, 1);
    const vouchers = await rpc.discounts.listVouchers(10);
    assert.ok(vouchers.some((v) => v.code === "SPA10"));

    // Sprint 4 Admin Catalog, Media Presign, Shipping/Tax & Notification RPCs
    const createdProd = await rpc.catalogAdmin.upsertProduct({
      slug: "spa-pro-mouse",
      name: "SPA Pro Wireless Mouse",
      description: "Magnesium ultralight mouse",
      taxClassSlug: "STANDARD",
      variant: { sku: "SKU-SPA-MOUSE", name: "Stealth Black", weightGrams: 54 },
      channelListing: {
        channelSlug: "jp-retail",
        priceAmount: "14800",
        costAmount: "6500",
        isPublished: true,
      },
    });
    assert.equal(createdProd.slug, "spa-pro-mouse");
    const adminProducts = await rpc.catalogAdmin.listProducts({ q: "spa-pro" });
    assert.equal(adminProducts.length, 1);

    const presigned = await rpc.media.createPresignedUpload({
      filename: "mouse-hero.webp",
      mimeType: "image/webp",
      maxBytes: 1_000_000,
    });
    assert.ok(presigned.uploadUrl && presigned.storageKey);
    const asset1 = await rpc.media.registerAsset({
      storageKey: presigned.storageKey,
      publicUrl: presigned.publicUrl,
      mimeType: "image/webp",
      byteSize: "88000",
      productId: createdProd.productId,
      isPrimary: true,
    });
    assert.equal(asset1.isPrimary, true);
    const reordered = await rpc.media.reorderAssets({
      productId: createdProd.productId,
      orderedAssetIds: [asset1.assetId],
      primaryAssetId: asset1.assetId,
    });
    assert.equal(reordered.length, 1);

    const testEmail = await rpc.notifications.sendTest({
      recipient: "merchant@example.test",
      locale: "zh-CN",
    });
    assert.equal(testEmail.status, "SENT");
    const deliveries = await rpc.notifications.listDeliveries(10);
    assert.equal(deliveries.length, 1);

    const savedFx = await rpc.fx.upsertRate({
      baseCurrency: "USD",
      quoteCurrency: "JPY",
      rateMicros: "155000000",
      source: "ADMIN_SPA",
    });
    assert.equal(savedFx.quoteCurrency, "JPY");
    const fxRates = await rpc.fx.listRates();
    assert.ok(fxRates.some((r) => r.baseCurrency === "USD" && r.quoteCurrency === "JPY"));

    const issuedGc = await rpc.giftCards.issue({
      currencyCode: "USD",
      initialBalanceMinor: "5000",
      issuedToEmail: "spa-vip@example.test",
      note: "SPA Test Gift Card",
    });
    assert.equal(issuedGc.currentBalanceMinor, "5000");
    const gcList = await rpc.giftCards.list(10);
    assert.ok(gcList.some((c) => c.giftCardId === issuedGc.giftCardId));
    const toggledGc = await rpc.giftCards.toggle(issuedGc.giftCardId);
    assert.equal(toggledGc.isActive, false);
    const trackingList = await rpc.fulfillments.listTrackingEvents({ orderId });
    assert.ok(Array.isArray(trackingList));
    const subList = await rpc.subscriptions.listAll(10);
    assert.ok(Array.isArray(subList));

    const metricsText = await rpc.getMetricsText();
    assert.match(metricsText, /super_commerce_http_requests_total/);

    // Verify compiled dist assets & gateway static mounting at /admin-spa
    const distDir = resolve(SPA_ROOT, "dist");
    assert.equal(existsSync(distDir), true, "Expected apps/admin-spa/dist to be built");

    const rootHtmlRes = await gw.fetch(new Request("http://localhost/admin-spa"));
    assert.equal(rootHtmlRes.status, 200);
    const rootHtml = await rootHtmlRes.text();
    assert.match(rootHtml, /<meta name="color-scheme" content="light dark"/);
    assert.match(rootHtml, /\/admin-spa\/assets\//);

    // Client-side TanStack Router deep link (/admin-spa/orders) falls back to index.html
    const deepLinkRes = await gw.fetch(new Request("http://localhost/admin-spa/orders"));
    assert.equal(deepLinkRes.status, 200);
    assert.match(await deepLinkRes.text(), /<div id="root"><\/div>/);

    // Hashed assets are route-split into chunks (< 500 kB each) and served with immutable Cache-Control
    const assetsFiles = readdirSync(resolve(distDir, "assets"));
    const jsAssets = assetsFiles.filter((f) => f.endsWith(".js"));
    const jsAsset = jsAssets[0];
    const cssAsset = assetsFiles.find((f) => f.endsWith(".css"));
    assert.ok(jsAsset && cssAsset);
    assert.ok(jsAssets.length >= 4, `Expected route code-split JS chunks, got ${jsAssets.length}`);
    for (const file of jsAssets) {
      const sizeBytes = readFileSync(resolve(distDir, "assets", file)).byteLength;
      assert.ok(sizeBytes < 500_000, `Chunk ${file} (${sizeBytes} B) exceeded 500 kB budget`);
    }

    const jsRes = await gw.fetch(new Request(`http://localhost/admin-spa/assets/${jsAsset}`));
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("cache-control") ?? "", /immutable/);

    const cssContent = readFileSync(resolve(distDir, "assets", cssAsset), "utf8");
    assert.match(cssContent, /light-dark\(/);
    assert.match(cssContent, /data-theme="?dark"?/);
    assert.match(cssContent, /\.overview-grid/);
    assert.match(cssContent, /\.nav-parent-btn/);
    assert.match(cssContent, /\.list-card/);
    assert.match(cssContent, /\.nav-label-wrap/);
    assert.match(cssContent, /\.detail-grid/);
    assert.match(cssContent, /\.nav-children-list/);
    assert.match(cssContent, /@container/);
    assert.match(cssContent, /:user-invalid/);

    let unauthorizedCount = 0;
    const unauthRpc = createAdminRpcClient({
      baseUrl: "http://localhost",
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), { status: 401 }),
      onUnauthorized: () => { unauthorizedCount++; },
    });
    await assert.rejects(() => unauthRpc.ledger.getTrialBalance("USD"), /Unauthorized/);
    assert.equal(unauthorizedCount, 1);
  });

  it("renders React 19 + TanStack Table/Query modular views with accessible semantic HTML", async () => {
    const vite = await createViteServer({
      root: SPA_ROOT,
      logLevel: "silent",
      server: { middlewareMode: true },
      appType: "custom",
    });

    try {
      const { OverviewPage } = await vite.ssrLoadModule("/src/routes/OverviewPage.tsx");
      const { OrdersOmsPage } = await vite.ssrLoadModule("/src/routes/OrdersOmsPage.tsx");
      const { McpCopilotPage } = await vite.ssrLoadModule("/src/routes/McpCopilotPage.tsx");
    const { GrowthEngagementPage } = await vite.ssrLoadModule("/src/routes/GrowthEngagementPage.tsx");
      const { B2bPage } = await vite.ssrLoadModule("/src/routes/B2bPage.tsx");
      const { CustomersRbacPage } = await vite.ssrLoadModule("/src/routes/CustomersRbacPage.tsx");
      const { DiscountsPage } = await vite.ssrLoadModule("/src/routes/DiscountsPage.tsx");
      const { InventoryOutboxPage } = await vite.ssrLoadModule("/src/routes/InventoryOutboxPage.tsx");
      const { CatalogMediaPage } = await vite.ssrLoadModule("/src/routes/CatalogMediaPage.tsx");
      const { TaxonomyPage } = await vite.ssrLoadModule("/src/routes/TaxonomyPage.tsx");
      const { SitesShippingTaxPage } = await vite.ssrLoadModule("/src/routes/SitesShippingTaxPage.tsx");

      const queryClient = new QueryClient();
      queryClient.setQueryData(["ledger", "trialBalance", "USD"], {
        currencyCode: "USD",
        isBalanced: true,
        grandTotalDebits: "27400",
        grandTotalCredits: "27400",
        accounts: [
          {
            accountCode: "CASH_CLEARING",
            normalBalance: "DEBIT",
            debitTotal: "27400",
            creditTotal: "0",
            netBalance: "27400",
          },
        ],
      });
      queryClient.setQueryData(["channels", "list"], [
        {
          id: "ch_1",
          slug: "us-retail",
          name: "US Flagship",
          currencyCode: "USD",
          defaultCountry: "US",
          taxInclusionMode: "TAX_EXCLUSIVE",
          stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
          allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
          reservationTtlSeconds: 900,
          isActive: true,
        },
      ]);
      queryClient.setQueryData(["orders", "list", "", undefined], {
        items: [
          {
            orderId: "ord_chk_spa_1",
            checkoutId: "chk_spa_1",
            channelSlug: "us-retail",
            currencyCode: "USD",
            paymentStatus: "CAPTURED",
            fulfillmentStatus: "UNFULFILLED",
            totalGrossAmount: "27400",
            createdAt: "2026-11-18T10:00:00.000Z",
          },
        ],
        nextCursor: null,
        prevCursor: null,
        hasMore: false,
      });

      const dummyRpc = createAdminRpcClient({
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: [] })),
      });

      const overviewHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OverviewPage, { rpc: dummyRpc })
        )
      );
      assert.match(overviewHtml, /Operations &amp; Double-Entry Subledger/);
      assert.match(overviewHtml, /Live Telemetry Stream \(SSE\) &amp; Prometheus Metrics/);
      assert.match(overviewHtml, /CASH_CLEARING/);
      assert.match(overviewHtml, /USD 274\.00/);
      assert.match(overviewHtml, /role="region"/);

      const ordersHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OrdersOmsPage, { rpc: dummyRpc })
        )
      );
      assert.match(ordersHtml, /Orders &amp; Pre-Fulfillment OMS Studio/);
      assert.match(ordersHtml, /ord_chk_spa_1/);
      assert.match(ordersHtml, /class="sort-btn"/);
      assert.match(ordersHtml, /closedby="any"/);
      assert.match(ordersHtml, /Orders Ledger \(1\)/);
      assert.match(ordersHtml, /RMA &amp; Cancel Queue \(0\)/);
      assert.match(ordersHtml, /Edit Audit Trail \(0\)/);
      assert.match(ordersHtml, /Invoices \(0\)/);

      const ordersInvoicesHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OrdersOmsPage, { rpc: dummyRpc, initialTab: "invoices" })
        )
      );
      assert.match(ordersInvoicesHtml, /Invoices &amp; Credit Notes Registry/);

      const ordersRmaHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OrdersOmsPage, { rpc: dummyRpc, initialTab: "rma" })
        )
      );
      assert.match(ordersRmaHtml, /Self-Service Cancel &amp; RMA Request Queue/);

      const ordersEditsHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OrdersOmsPage, { rpc: dummyRpc, initialTab: "edits" })
        )
      );
      assert.match(ordersEditsHtml, /OMS Pre-Fulfillment Order Edit Audit Trail/);

      const mcpHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(McpCopilotPage, { rpc: dummyRpc })
        )
      );
      assert.match(mcpHtml, /Model Context Protocol \(MCP\) Copilot Inspector/);

      queryClient.setQueryData(["b2b", "listCompanies"], [
        {
          companyId: "comp_1",
          name: "Apex Robotics Corp",
          taxId: "US-99-1234567",
          taxExemptVerified: true,
          paymentTerms: "NET_30",
          currencyCode: "USD",
          creditLimit: "5000000",
          creditUsed: "125000",
          creditReserved: "0",
          contractDiscountBps: 500,
        },
      ]);
      queryClient.setQueryData(["b2b", "listPurchaseOrders"], [
        {
          poId: "po_spa_1",
          poNumber: "PO-2026-001",
          companyId: "comp_1",
          companyName: "Apex Robotics Corp",
          costCenterName: "Hardware Lab",
          buyerName: "Alice Buyer",
          buyerRole: "BUYER",
          channelSlug: "b2b-wholesale",
          status: "PENDING_APPROVAL",
          approvalReasons: ["Exceeds auto-approve threshold"],
          netTermsDueDays: 30,
          pricing: { currencyCode: "USD", totalGrossAmount: "150000" },
          createdAt: "2026-12-10T00:00:00.000Z",
        },
      ]);

      queryClient.setQueryData(["reviews", "listAll", ""], [
        {
          reviewId: "rev_test_1",
          productId: "prod_1",
          customerId: "cust_1",
          authorName: "Alice Buyer",
          rating: 5,
          title: "Machined perfection",
          body: "Zero deck flex and crisp acoustics.",
          isVerifiedPurchase: true,
          status: "PUBLISHED",
          createdAt: "2027-01-01T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["loyalty", "listAccounts"], [
        {
          customerId: "cust_1",
          pointsBalance: "1200",
          lifetimePointsEarned: "2400",
          tier: "GOLD",
          updatedAt: "2027-01-01T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["wishlist", "topProducts"], [
        { productId: "prod_1", channelSlug: "us-retail", saveCount: 9 },
      ]);
      const growthHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(GrowthEngagementPage, { rpc: dummyRpc })
        )
      );
      assert.match(growthHtml, /Reviews, Loyalty &amp; Wishlist/);
      assert.match(growthHtml, /Machined perfection/);
      assert.match(growthHtml, /Verified Buyer/);

      const b2bHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(B2bPage, { rpc: dummyRpc })
        )
      );
      assert.match(b2bHtml, /B2B Enterprise Credit &amp; PO Approval Studio/);
      assert.match(b2bHtml, /Apex Robotics Corp/);
      assert.match(b2bHtml, /USD 50000\.00/);
      assert.match(b2bHtml, /Approve PO/);

      queryClient.setQueryData(["customers", "list"], [
        {
          customerId: "cust_1",
          email: "buyer@apex.test",
          fullName: "Alice Buyer",
          defaultChannelSlug: "us-retail",
          currencyCode: "USD",
          storeCreditBalance: "4500",
          createdAt: "2026-12-10T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["rbac", "listRoles"], [
        {
          roleSlug: "SUPER_ADMIN",
          displayName: "Super Administrator",
          description: "Full control",
          permissions: ["cockpit:read", "configurator:deploy_dag"],
          isSystem: true,
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["rbac", "listUsers"], []);
      queryClient.setQueryData(["rbac", "listAuditLogs"], []);
      queryClient.setQueryData(["subscriptions", "listAll"], [
        {
          subscriptionId: "sub_spa_1",
          customerId: "cust_1",
          channelSlug: "us-retail",
          currencyCode: "USD",
          sku: "KR-SW-PACK",
          productTitle: "Kronos Monthly Switches",
          quantity: 1,
          cycleGrossMinor: "3600",
          discountBps: 1000,
          intervalUnit: "MONTH",
          intervalCount: 1,
          status: "ACTIVE",
          nextBillingAt: "2027-01-15T00:00:00.000Z",
          failedRenewalAttempts: 0,
          maxDunningAttempts: 3,
        },
      ]);

      const customersHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CustomersRbacPage, { rpc: dummyRpc })
        )
      );
      assert.match(customersHtml, /Customers, Store Credit &amp; Dynamic RBAC/);
      assert.match(customersHtml, /Alice Buyer/);
      assert.match(customersHtml, /USD 45\.00/);

      queryClient.setQueryData(["segments", "list"], [
        {
          groupId: "grp_sys_loyalty_gold",
          slug: "loyalty-gold",
          name: "VIP Gold Tier (Auto)",
          description: "Auto-matches GOLD loyalty tier",
          kind: "DYNAMIC",
          rule: { loyaltyTierIn: ["GOLD"] },
          isActive: true,
          memberCount: 3,
          createdAt: "2027-01-01T00:00:00.000Z",
          updatedAt: "2027-01-01T00:00:00.000Z",
        },
        {
          groupId: "grp_vip_diamond",
          slug: "vip-diamond",
          name: "VIP Diamond",
          description: "Curated manual VIP group",
          kind: "MANUAL",
          rule: {},
          isActive: true,
          memberCount: 1,
          createdAt: "2027-01-01T00:00:00.000Z",
          updatedAt: "2027-01-01T00:00:00.000Z",
        },
      ]);
      const segmentsTabHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CustomersRbacPage, { rpc: dummyRpc, initialTab: "segments" })
        )
      );
      assert.match(segmentsTabHtml, /Unified Customer Segments/);
      assert.match(segmentsTabHtml, /VIP Gold Tier \(Auto\)/);
      assert.match(segmentsTabHtml, /loyalty-gold/);
      assert.match(segmentsTabHtml, /VIP Diamond/);
      assert.match(customersHtml, /Export GDPR/);
      assert.match(customersHtml, /Anonymize/);
      assert.match(customersHtml, /Customers &amp; GDPR \(1\)/);
      assert.match(customersHtml, /Subscriptions \(1\)/);
      assert.match(customersHtml, /RBAC &amp; Audit Logs \(1\)/);

      const subscriptionsTabHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CustomersRbacPage, { rpc: dummyRpc, initialTab: "subscriptions" })
        )
      );
      assert.match(subscriptionsTabHtml, /Recurring Subscriptions &amp; Dunning Queue/);
      assert.match(subscriptionsTabHtml, /Kronos Monthly Switches/);
      assert.match(subscriptionsTabHtml, /Run Due Renewals Now/);

      const rbacTabHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CustomersRbacPage, { rpc: dummyRpc, initialTab: "rbac" })
        )
      );
      assert.match(rbacTabHtml, /SUPER_ADMIN/);
      assert.match(rbacTabHtml, /Immutable Admin Security &amp; RBAC Audit Log/);

      queryClient.setQueryData(["discounts", "listVouchers"], [
        {
          code: "TITANIUM15",
          discountType: "PERCENTAGE",
          discountValue: "1500",
          channelSlug: "us-retail",
          minOrderAmount: "5000",
          usageLimit: 100,
          usedCount: 3,
          isActive: true,
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["discounts", "listPromotions"], []);
      queryClient.setQueryData(["giftCards", "list"], [
        {
          giftCardId: "gc_spa_1",
          code: "GC-TEST-5555-ABCD",
          currencyCode: "USD",
          initialBalanceMinor: "5000",
          currentBalanceMinor: "2500",
          issuedToEmail: "vip@example.test",
          issuedBy: "admin",
          note: "VIP",
          expiresAt: null,
          isActive: true,
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ]);

      const discountsHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiscountsPage, { rpc: dummyRpc })
        )
      );
      assert.match(discountsHtml, /Discounts, Vouchers, Promotions &amp; Gift Cards/);
      assert.match(discountsHtml, /TITANIUM15/);
      assert.match(discountsHtml, /15% \(1500 bps\)/);
      assert.match(discountsHtml, /Create \/ Update Promotion/);
      assert.match(discountsHtml, /Issue Gift Card/);
      assert.match(discountsHtml, /Vouchers \(1\)/);
      assert.match(discountsHtml, /Promotions \(0\)/);
      assert.match(discountsHtml, /Gift Cards \(1\)/);

      const discountsPromosHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiscountsPage, { rpc: dummyRpc, initialTab: "promotions" })
        )
      );
      assert.match(discountsPromosHtml, /Catalogue &amp; Order Promotions/);

      const discountsGcHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiscountsPage, { rpc: dummyRpc, initialTab: "giftcards" })
        )
      );
      assert.match(discountsGcHtml, /GC-TEST-5555-ABCD/);

      queryClient.setQueryData(["inventory", "listSlots"], [
        {
          warehouseId: "WH-US-1",
          variantId: "SKU-KB-75",
          priorityRank: 1,
          quantityOnHand: 20,
          quantityReserved: 2,
          quantityAllocated: 3,
        },
      ]);
      queryClient.setQueryData(["inventory", "listReservations"], [
        {
          reservationId: "rsv_live_1",
          holderId: "po_live_1",
          warehouseId: "WH-US-1",
          variantId: "SKU-KB-75",
          quantity: 2,
          status: "ACTIVE",
          expiresAt: "2026-12-11T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["outbox", "listPending"], []);

      const inventoryHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(InventoryOutboxPage, { rpc: dummyRpc })
        )
      );
      assert.match(inventoryHtml, /MSI Stock Reservations &amp; TTL Holds/);
      assert.match(inventoryHtml, /rsv_live_1/);
      assert.match(inventoryHtml, /15 units/);

      queryClient.setQueryData(["catalogAdmin", "listProducts", ""], [
        {
          productId: "prod_spa_1",
          slug: "kronos-pro-75",
          name: "Kronos Pro 75",
          description: "Aluminum keyboard",
          taxClassSlug: "STANDARD",
          primaryImageUrl: null,
          variants: [
            {
              variantId: "var_spa_1",
              sku: "KR-PRO75-BLK",
              name: "Matte Black",
              weightGrams: 1100,
              availableQuantity: 12,
              listings: [
                {
                  channelSlug: "us-retail",
                  currencyCode: "USD",
                  priceAmount: "19900",
                  costAmount: "8500",
                  isPublished: true,
                },
              ],
            },
          ],
          mediaAssets: [],
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ]);
      queryClient.setQueryData(["media", "listAssets", null], []);

      const catalogHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CatalogMediaPage, { rpc: dummyRpc })
        )
      );
      assert.match(catalogHtml, /Catalog, Multi-Channel Pricing &amp; Media/);
      assert.match(catalogHtml, /KR-PRO75-BLK/);
      assert.match(catalogHtml, /USD 199\.00/);
      assert.match(catalogHtml, /Products \(1\)/);
      assert.match(catalogHtml, /Media Library \(0\)/);

      const catalogMediaHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CatalogMediaPage, { rpc: dummyRpc, initialTab: "media" })
        )
      );
      assert.match(catalogMediaHtml, /Generate SigV4 Presigned URL/);
      assert.match(catalogMediaHtml, /Drag and drop media upload zone/);
      assert.match(catalogMediaHtml, /Choose File/);

      queryClient.setQueryData(["taxonomy", "tree", "en-US"], [
        {
          id: "cat_1",
          parentId: null,
          slug: "keyboards",
          name: "Mechanical Keyboards",
          description: "",
          sortOrder: 1,
          isActive: true,
          children: [],
        },
      ]);
      queryClient.setQueryData(["taxonomy", "collections", "en-US"], [
        {
          id: "col_1",
          slug: "bestsellers",
          name: "Global Bestsellers",
          description: "",
          channelSlugs: ["us-retail"],
          isActive: true,
        },
      ]);

      const taxonomyHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TaxonomyPage, { rpc: dummyRpc })
        )
      );
      assert.match(taxonomyHtml, /Categories &amp; Merchandising Collections/);
      assert.match(taxonomyHtml, /Mechanical Keyboards/);
      assert.match(taxonomyHtml, /Global Bestsellers/);

      queryClient.setQueryData(["channels", "listAll"], [
        {
          id: "ch_1",
          slug: "us-retail",
          name: "US Flagship",
          currencyCode: "USD",
          defaultCountry: "US",
          defaultLocale: "en-US",
          supportedLocales: ["en-US", "zh-CN"],
          primaryHost: "us.brand.test",
          taxInclusionMode: "TAX_EXCLUSIVE",
          stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES",
          allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
          reservationTtlSeconds: 900,
          isActive: true,
        },
      ]);
      queryClient.setQueryData(["shipping", "listMethods"], []);
      queryClient.setQueryData(["tax", "listRates"], []);
      queryClient.setQueryData(["notifications", "listDeliveries"], []);
      queryClient.setQueryData(["fx", "listRates"], [
        {
          baseCurrency: "USD",
          quoteCurrency: "EUR",
          rateMicros: "925000",
          source: "ADMIN",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ]);

      const settingsHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SitesShippingTaxPage, { rpc: dummyRpc })
        )
      );
      assert.match(settingsHtml, /Global Sites, Shipping, Tax &amp; Email Channels/);
      assert.match(settingsHtml, /us\.brand\.test/);
      assert.match(settingsHtml, /Global Sites \(1\)/);
      assert.match(settingsHtml, /FX Rates \(1\)/);
      assert.match(settingsHtml, /Email &amp; Logs \(0\)/);

      const settingsFxHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SitesShippingTaxPage, { rpc: dummyRpc, initialTab: "fx" })
        )
      );
      assert.match(settingsFxHtml, /Multi-Currency FX Exchange Rates/);
      assert.match(settingsFxHtml, /USD \/ EUR/);

      const settingsEmailHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SitesShippingTaxPage, { rpc: dummyRpc, initialTab: "email" })
        )
      );
      assert.match(settingsEmailHtml, /Send Test Email/);
    } finally {
      await vite.close();
    }
  });
});
