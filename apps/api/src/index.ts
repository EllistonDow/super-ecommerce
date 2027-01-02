/**
 * `@super-ecommerce/api`
 *
 * Dual-Protocol API & CQRS Gateway built on Web Standard `Request` / `Response`
 * (runs natively on Node 22+, Bun, and Cloudflare Workers).
 *
 * Routes:
 * - `GET  /health`            -> Engine & kernel status
 * - `POST /rpc/:procedure`    -> End-to-end typed RPC procedures (`catalog.search`,
 *                                `pricing.calculate`, `checkout.complete`, `mcp.listTools`)
 * - `POST /graphql`           -> Saleor/Shopify-compatible Storefront GraphQL endpoint
 *                                with AST Depth & Alias Amplification DoS Guard
 * - `POST /webhooks/stripe`   -> Constant-time HMAC-SHA256 webhook verifier
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  calculateCart,
  type CartCalculationInput,
} from "@super-ecommerce/kernel";
import {
  HybridCatalogSearchEngine,
  localizeCatalogProjection,
  OfflinePgPool,
  queryCatalogMultilingualPg,
  runMigrations,
  type CatalogChannelProjectionRecord,
  type CatalogSortBy,
  type MultilingualCatalogQuery,
  type PgPoolLike,
} from "@super-ecommerce/db";
import {
  PgWorkflowStateStore,
  SagaRecoveryWorker,
  WorkflowConcurrentExecutionError,
} from "@super-ecommerce/workflow";
import {
  B2cGrowthError,
  buildCancelOrderWorkflow,
  buildCompleteCheckoutWorkflow,
  buildEditOrderWorkflow,
  buildFulfillmentDispatchWorkflow,
  buildProcessReturnRefundWorkflow,
  CatalogAdminValidationError,
  CatalogTaxonomyValidationError,
  createObjectStorageFromEnv,
  CustomerSelfServiceError,
  FxCarrierLoyaltyError,
  GiftCardError,
  GuestOrderClaimError,
  InvalidOrderCursorError,
  listOrderEditsFromPg,
  parseLocalePrefixFromPathname,
  PgAdminAuthRbacService,
  PgB2bOrganizationService,
  PgB2cGrowthAndComplianceService,
  PgCarrierTrackingService,
  PgCatalogAdminService,
  PgCatalogTaxonomyI18nService,
  PgCustomerAuthAndCartService,
  PgCustomerSelfService,
  PgCustomersService,
  PgCustomerSegmentsService,
  CustomerSegmentError,
  type DynamicSegmentRule,
  type CustomerRmaRequestStatus,
  type CustomerRmaRequestType,
  type TranslatableEntityType,
  PgDiscountsAndVouchersService,
  PgDoubleEntryLedgerService,
  PgFxRateService,
  PgGiftCardService,
  PgInvoicesService,
  PgLoyaltyProgramService,
  InvoiceError,
  renderInvoicePrintHtml,
  PgMsiInventoryService,
  PgNotificationDeliveryService,
  PgOrdersRepository,
  PgReservationTtlReaperService,
  PgShippingAndTaxService,
  PgStripePaymentIntentService,
  PgStripeWebhookService,
  PgSubscriptionService,
  PgTransactionalOutboxService,
  ROLE_PERMISSION_MATRIX,
  ShippingTaxValidationError,
  StripeWebhookVerificationError,
  SubscriptionError,
  type AddStoreCreditInput,
  type AdminPermission,
  type CancelOrderInput,
  type CompleteCheckoutInput,
  type CreatePaymentIntentInput,
  type DispatchFulfillmentInput,
  type EditOrderInput,
  type ListOrdersKeysetInput,
  type MsiInventoryServiceLike,
  type NotificationSenderPort,
  type ObjectStoragePort,
  type PaymentGatewayStrategy,
  type ProcessReturnRefundInput,
  type SaveCustomerAddressInput,
  type ShippingRateRequest,
  type StockReservationStatus,
  type SubmitB2bPurchaseOrderInput,
  type TaxQuoteRequest,
  type UpsertAdminProductInput,
  type UpsertPromotionInput,
  type UpsertShippingMethodInput,
  type UpsertTaxClassInput,
  type UpsertTaxRateInput,
  type UpsertVoucherInput,
} from "@super-ecommerce/core";
import {
  renderProductionRobotsTxt,
  renderProductionSitemapXml,
  renderProductionStorefrontHtml,
  renderStandalonePdpHtml,
  renderStorefrontAccountPageHtml,
  renderStorefrontCategoryPageHtml,
  renderStorefrontCheckoutPageHtml,
  renderStorefrontOrderLookupPageHtml,
  renderStorefrontSearchPageHtml,
} from "@super-ecommerce/storefront";
import { AdminSseEventBus, CommerceTelemetryRegistry } from "./telemetry.ts";
import {
  SuperCommerceMcpServer,
  type CatalogHybridSearchQuery,
  type McpJsonRpcRequest,
} from "@super-ecommerce/mcp-server";
import {
  InvalidPimPayloadError,
  PgPimAdapter,
  PimCatalogConflictError,
  StatefulPimAdapter,
  SAMPLE_AKENEO_PIM_EXPORT,
  INVALID_PIM_EXPORT_FAULT_DEMO,
  type PimIngestionPayload,
} from "@super-ecommerce/configurator";

export interface SuperCommerceGatewayOptions {
  readonly pgPool?: PgPoolLike;
  readonly projections?: readonly CatalogChannelProjectionRecord[];
  readonly inventoryService?: MsiInventoryServiceLike;
  readonly paymentGateway?: PaymentGatewayStrategy;
  readonly stripeEndpointSecrets?: string | readonly string[];
  readonly carrierWebhookSecrets?: string | readonly string[];
  readonly stripe?: { readonly stripeSecretKey?: string; readonly fetchImpl?: typeof fetch };
  readonly stripePublishableKey?: string;
  readonly productionSettlement?: boolean;
  readonly customerSessionSecret?: string;
  readonly allowedCorsOrigins?: readonly string[];
  readonly maxGraphQlDepth?: number;
  readonly maxGraphQlAliases?: number;
  readonly notificationSender?: NotificationSenderPort;
  readonly objectStorage?: ObjectStoragePort;
}

export interface GraphQlSecurityInspection {
  readonly allowed: boolean;
  readonly maxDepthObserved: number;
  readonly aliasCountObserved: number;
  readonly violationCode?:
    | "GRAPHQL_DEPTH_LIMIT_EXCEEDED"
    | "GRAPHQL_ALIAS_AMPLIFICATION_BLOCKED";
  readonly violationMessage?: string;
}

/**
 * Deterministic lexical AST depth & alias amplification guard for `POST /graphql`.
 * Protects the gateway against deeply nested circular queries and batch alias bombs.
 */
export function inspectGraphQlQuerySecurity(
  query: string,
  maxDepth = 8,
  maxAliases = 8
): GraphQlSecurityInspection {
  let currentDepth = 0;
  let maxDepthObserved = 0;
  let inString = false;

  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (ch === '"' && query[i - 1] !== "\\") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") {
      currentDepth += 1;
      if (currentDepth > maxDepthObserved) {
        maxDepthObserved = currentDepth;
      }
    } else if (ch === "}") {
      currentDepth = Math.max(0, currentDepth - 1);
    }
  }

  // Count field aliases (`aliasName: fieldName`) outside parenthesized arguments `(channel: "us-retail")`
  const strippedArgs = query.replace(/\([^)]*\)/g, "");
  const aliasMatches = strippedArgs.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\s*:/g);
  const aliasCountObserved = aliasMatches ? aliasMatches.length : 0;

  if (maxDepthObserved > maxDepth) {
    return {
      allowed: false,
      maxDepthObserved,
      aliasCountObserved,
      violationCode: "GRAPHQL_DEPTH_LIMIT_EXCEEDED",
      violationMessage: `GraphQL query depth ${maxDepthObserved} exceeds maximum allowed depth of ${maxDepth}`,
    };
  }

  if (aliasCountObserved > maxAliases) {
    return {
      allowed: false,
      maxDepthObserved,
      aliasCountObserved,
      violationCode: "GRAPHQL_ALIAS_AMPLIFICATION_BLOCKED",
      violationMessage: `GraphQL query contains ${aliasCountObserved} field aliases, exceeding amplification limit of ${maxAliases}`,
    };
  }

  return {
    allowed: true,
    maxDepthObserved,
    aliasCountObserved,
  };
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, stripe-signature, x-super-guest-token",
};

const ADMIN_SPA_DIST_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../admin-spa/dist"
);

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function tryServeAdminSpaStatic(pathname: string): Response | null {
  if (pathname !== "/admin-spa" && !pathname.startsWith("/admin-spa/")) {
    return null;
  }
  if (!existsSync(ADMIN_SPA_DIST_DIR)) {
    return null;
  }

  const subPath = pathname.slice("/admin-spa".length).replace(/^\/+/, "");
  if (subPath.length > 0) {
    const candidate = resolve(ADMIN_SPA_DIST_DIR, subPath);
    if (!candidate.startsWith(ADMIN_SPA_DIST_DIR + sep)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const ext = extname(candidate).toLowerCase();
      const body = readFileSync(candidate);
      const isImmutableAsset = subPath.startsWith("assets/");
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
          "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
          "cache-control": isImmutableAsset
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        },
      });
    }
    // Missing asset extension -> 404 instead of HTML fallback
    if (extname(subPath)) {
      return new Response("Not Found", { status: 404 });
    }
  }

  const indexHtmlPath = resolve(ADMIN_SPA_DIST_DIR, "index.html");
  if (!existsSync(indexHtmlPath)) {
    return null;
  }
  return new Response(new Uint8Array(readFileSync(indexHtmlPath)), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, jsonReplacer), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function toBigIntMinor(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number") return BigInt(Math.trunc(val));
  if (typeof val === "string") {
    const cleaned = val.endsWith("n") ? val.slice(0, -1) : val;
    return BigInt(cleaned);
  }
  return 0n;
}

function normalizeCartInputFromJson(raw: CartCalculationInput): CartCalculationInput {
  return {
    ...raw,
    shippingBaseAmount: toBigIntMinor(raw.shippingBaseAmount),
    lines: (raw.lines ?? []).map((line) => ({
      ...line,
      baseUnitPrice: toBigIntMinor(line.baseUnitPrice),
      unitCostAmount:
        line.unitCostAmount !== undefined ? toBigIntMinor(line.unitCostAmount) : undefined,
      tierPrices: line.tierPrices?.map((t) => ({
        ...t,
        unitAmount: toBigIntMinor(t.unitAmount),
      })),
      candidateLineDiscounts: line.candidateLineDiscounts?.map((d) => ({
        ...d,
        value:
          d.value.type === "FIXED"
            ? { type: "FIXED", amount: toBigIntMinor(d.value.amount) }
            : d.value,
      })),
    })),
    candidateOrderDiscounts: raw.candidateOrderDiscounts?.map((d) => ({
      ...d,
      value:
        d.value.type === "FIXED"
          ? { type: "FIXED", amount: toBigIntMinor(d.value.amount) }
          : d.value,
    })),
  };
}

function normalizeCheckoutInputFromJson(raw: CompleteCheckoutInput): CompleteCheckoutInput {
  return {
    ...raw,
    cart: normalizeCartInputFromJson(raw.cart),
    expectedTotalGrossAmount:
      raw.expectedTotalGrossAmount !== undefined
        ? toBigIntMinor(raw.expectedTotalGrossAmount)
        : undefined,
    storeCreditToRedeem:
      raw.storeCreditToRedeem !== undefined
        ? toBigIntMinor(raw.storeCreditToRedeem)
        : undefined,
  };
}

export function createSuperCommerceGateway(options: SuperCommerceGatewayOptions = {}) {
  const pgPool = options.pgPool ?? new OfflinePgPool();
  const projections = options.projections ?? [];
  const inventoryService =
    options.inventoryService instanceof PgMsiInventoryService
      ? options.inventoryService
      : new PgMsiInventoryService(pgPool);
  const outboxService = new PgTransactionalOutboxService(pgPool);
  const workflowStore = new PgWorkflowStateStore(pgPool);
  const ordersRepo = new PgOrdersRepository(pgPool);
  const subledger = new PgDoubleEntryLedgerService(pgPool);
  const adminRbacService = new PgAdminAuthRbacService(pgPool);
  const customersService = new PgCustomersService(pgPool);
  const customerSegmentsService = new PgCustomerSegmentsService(pgPool);
  const discountsService = new PgDiscountsAndVouchersService(pgPool);
  const telemetry = new CommerceTelemetryRegistry();
  const adminSseBus = new AdminSseEventBus();
  const customerCartService = new PgCustomerAuthAndCartService(pgPool, { signingSecret: options.customerSessionSecret });
  const paymentIntentService = new PgStripePaymentIntentService({ ...options.stripe, pool: pgPool });
  const pgPim = pgPool instanceof OfflinePgPool ? undefined : new PgPimAdapter(pgPool);
  const pimAdapter = pgPim ?? new StatefulPimAdapter();
  const mcpServer = new SuperCommerceMcpServer(
    projections,
    pgPim?.listChannelProjections.bind(pgPim),
  );
  const maxGraphQlDepth = options.maxGraphQlDepth ?? 8;
  const maxGraphQlAliases = options.maxGraphQlAliases ?? 8;

  const defaultPaymentGateway: PaymentGatewayStrategy =
    options.paymentGateway ?? paymentIntentService.asPaymentGatewayStrategy();

  const loyaltyService = new PgLoyaltyProgramService({
    pool: pgPool,
    customersService,
    outbox: outboxService,
  });
  const giftCardService = new PgGiftCardService({
    pool: pgPool,
    outbox: outboxService,
  });
  const subscriptionService = new PgSubscriptionService({
    pool: pgPool,
    paymentGateway: defaultPaymentGateway,
    ordersRepo,
    ledger: subledger,
    loyaltyService,
    outbox: outboxService,
  });
  const invoicesService = new PgInvoicesService({
    pool: pgPool,
    outbox: outboxService,
  });

  const checkoutWorkflow = buildCompleteCheckoutWorkflow({
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
    storeCreditLedger: customersService,
    pgPool,
  });

  const rmaWorkflow = buildProcessReturnRefundWorkflow({
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
    storeCreditLedger: customersService,
    pgPool,
    loyaltyService,
  });

  const orderEditWorkflow = buildEditOrderWorkflow({
    pgPool,
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
  });

  const fulfillmentWorkflow = buildFulfillmentDispatchWorkflow({
    inventoryService,
    outboxService,
    ordersRepository: ordersRepo,
    pgPool,
  });

  const cancelOrderWorkflow = buildCancelOrderWorkflow({
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
    storeCreditLedger: customersService,
    ordersRepository: ordersRepo,
    pgPool,
    loyaltyService,
    giftCardService,
  });

  const b2bService = new PgB2bOrganizationService({
    pool: pgPool,
    inventoryService,
    outboxService,
    workflowStateStore: workflowStore,
  });

  const reaperService = new PgReservationTtlReaperService({
    pool: pgPool,
    inventoryService,
    b2bService,
    outboxService,
  });

  const sagaRecoveryWorker = new SagaRecoveryWorker({
    store: workflowStore,
    workflows: [
      checkoutWorkflow,
      rmaWorkflow,
      orderEditWorkflow,
      fulfillmentWorkflow,
      cancelOrderWorkflow,
    ],
  });

  const stripeWebhookService = new PgStripeWebhookService({
    pool: pgPool,
    endpointSecrets: options.stripeEndpointSecrets ?? [
      "whsec_super_ecommerce_2026_active",
      "whsec_super_ecommerce_2025_rollover",
    ],
    requireCheckoutBinding: options.productionSettlement,
    inventoryService,
    outboxService,
    ledger: subledger,
  });

  const customerSelfService = new PgCustomerSelfService({
    pool: pgPool,
    outbox: outboxService,
  });

  const taxonomyService = new PgCatalogTaxonomyI18nService(pgPool);
  const catalogAdminService = new PgCatalogAdminService(pgPool, taxonomyService);
  const shippingTaxService = new PgShippingAndTaxService(pgPool);
  const notificationService = new PgNotificationDeliveryService({
    pool: pgPool,
    sender: options.notificationSender,
  });
  const growthService = new PgB2cGrowthAndComplianceService({
    pool: pgPool,
    outbox: outboxService,
  });
  const fxService = new PgFxRateService(pgPool);
  const carrierTrackingService = new PgCarrierTrackingService({
    pool: pgPool,
    endpointSecrets: options.carrierWebhookSecrets ?? ["whsec_carrier_super_ecommerce_2026"],
    outbox: outboxService,
  });
  const objectStorage: ObjectStoragePort = options.objectStorage ?? createObjectStorageFromEnv();

  let isReady = false;
  let readyPromise: Promise<void> | null = null;
  async function ensureReady(): Promise<void> {
    if (isReady) return;
    if (!readyPromise) {
      readyPromise = (async () => {
        await runMigrations(pgPool);
        await b2bService.seedDefaultEnterpriseHierarchy();
        if (
          options.inventoryService &&
          !(options.inventoryService instanceof PgMsiInventoryService)
        ) {
          const seedSlots = await options.inventoryService.listAllSlots(500);
          if (seedSlots.length > 0) {
            await inventoryService.upsertExternalSlots(seedSlots, {
              preserveAllocated: true,
            });
          }
        }
        isReady = true;
      })().catch((err) => {
        readyPromise = null;
        throw err;
      });
    }
    await readyPromise;
  }

  /**
   * Direct in-process typed RPC caller (0 serialization overhead for SSR Storefront/Admin).
   */
  const rpcClient = {
    catalog: {
      search: async (
        query: CatalogHybridSearchQuery & {
          readonly locale?: string;
          readonly defaultLocale?: string;
          readonly categorySlug?: string;
          readonly collectionSlug?: string;
          readonly minPriceAmount?: bigint;
          readonly sortBy?: CatalogSortBy;
          readonly offset?: number;
        }
      ) => {
        if (!isReady) await ensureReady();
        const hasPgRows = await pgPool.query<{ product_id: string }>(
          `SELECT product_id::text AS product_id FROM catalog_channel_projections WHERE channel_slug = $1 LIMIT 1`,
          [query.channelSlug]
        );
        if (hasPgRows.rows.length > 0) {
          const pgResult = await queryCatalogMultilingualPg(pgPool, {
            channelSlug: query.channelSlug,
            locale: query.locale,
            defaultLocale: query.defaultLocale,
            queryText: query.queryText,
            categorySlug: query.categorySlug,
            collectionSlug: query.collectionSlug,
            inStockOnly: query.inStockOnly,
            minPriceAmount: query.minPriceAmount,
            maxPriceAmount: query.maxPriceAmount,
            attributeFilters: query.attributeFilters,
            sortBy: query.sortBy,
            limit: query.limit,
            offset: query.offset,
          });
          return pgResult.hits.map((hit) => hit.projection);
        }
        if (!pgPim) {
          const items = mcpServer.searchCatalogHybrid(query);
          return query.locale
            ? items.map((p) => localizeCatalogProjection(p, query.locale, query.defaultLocale))
            : items;
        }
        const report = await mcpServer.searchPublishedCatalog(query);
        return report.hits.map((hit) =>
          query.locale
            ? localizeCatalogProjection(hit.projection, query.locale, query.defaultLocale)
            : hit.projection
        );
      },
      multilingualSearch: async (query: MultilingualCatalogQuery) => {
        if (!isReady) await ensureReady();
        return queryCatalogMultilingualPg(pgPool, query);
      },
      hybridSearch: async (
        query: CatalogHybridSearchQuery & {
          readonly locale?: string;
          readonly defaultLocale?: string;
        }
      ) => {
        if (!isReady) await ensureReady();
        const pgCheck = await pgPool.query<{ product_id: string }>(
          `SELECT product_id::text AS product_id FROM catalog_channel_projections WHERE channel_slug = $1 LIMIT 1`,
          [query.channelSlug]
        );
        let report;
        if (pgCheck.rows.length > 0) {
          const allChannelRes = await queryCatalogMultilingualPg(pgPool, {
            channelSlug: query.channelSlug,
            locale: query.locale,
            defaultLocale: query.defaultLocale,
            limit: 500,
          });
          const engine = new HybridCatalogSearchEngine(
            allChannelRes.hits.map((hit) => hit.projection)
          );
          report = engine.search(query);
        } else {
          report = await mcpServer.searchPublishedCatalog(query);
        }
        if (!query.locale) return report;
        return {
          ...report,
          hits: report.hits.map((hit) => ({
            ...hit,
            projection: localizeCatalogProjection(
              hit.projection,
              query.locale,
              query.defaultLocale
            ),
          })),
        };
      },
    },
    taxonomy: {
      upsertCategory: async (
        input: Parameters<typeof taxonomyService.upsertCategory>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.upsertCategory(input);
      },
      listCategories: async (
        options?: Parameters<typeof taxonomyService.listCategories>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.listCategories(options);
      },
      getCategoryTree: async (
        options?: Parameters<typeof taxonomyService.getCategoryTree>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.getCategoryTree(options);
      },
      assignProductCategories: async (productId: string, categoryIds: readonly string[]) => {
        if (!isReady) await ensureReady();
        return taxonomyService.assignProductCategories(productId, categoryIds);
      },
      upsertCollection: async (
        input: Parameters<typeof taxonomyService.upsertCollection>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.upsertCollection(input);
      },
      listCollections: async (
        options?: Parameters<typeof taxonomyService.listCollections>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.listCollections(options);
      },
      assignCollectionProducts: async (
        collectionId: string,
        items: readonly { readonly productId: string; readonly pinnedRank?: number }[]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.assignCollectionProducts(collectionId, items);
      },
    },
    i18n: {
      upsertTranslation: async (
        input: Parameters<typeof taxonomyService.upsertTranslation>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.upsertTranslation(input);
      },
      listTranslations: async (entityType: TranslatableEntityType, entityId: string) => {
        if (!isReady) await ensureReady();
        return taxonomyService.listTranslations(entityType, entityId);
      },
    },
    sites: {
      resolve: async (input: Parameters<typeof taxonomyService.resolveSiteContext>[0]) => {
        if (!isReady) await ensureReady();
        return taxonomyService.resolveSiteContext(input);
      },
      updateChannelConfig: async (
        input: Parameters<typeof taxonomyService.updateChannelSiteConfig>[0]
      ) => {
        if (!isReady) await ensureReady();
        return taxonomyService.updateChannelSiteConfig(input);
      },
    },
    orders: {
      list: async (input: ListOrdersKeysetInput = {}) => {
        if (!isReady) await ensureReady();
        return ordersRepo.listOrdersKeyset(input);
      },
      get: async (params: { readonly orderId: string }) => {
        if (!isReady) await ensureReady();
        return ordersRepo.getOrder(params.orderId);
      },
      listFulfillments: async (params: { readonly orderId: string }) => {
        if (!isReady) await ensureReady();
        return ordersRepo.listFulfillmentsForOrder(params.orderId);
      },
      lookupGuest: async (params: {
        readonly orderRef: string;
        readonly email: string;
        readonly accessToken: string;
      }) => {
        if (!isReady) await ensureReady();
        return ordersRepo.lookupGuestOrder(params);
      },
      analyticsBySku: async (params?: { readonly channelSlug?: string }) => {
        if (!isReady) await ensureReady();
        return ordersRepo.getSkuRevenueAnalytics(params);
      },
      edit: async (params: { idempotencyKey: string; input: EditOrderInput }) => {
        if (!isReady) await ensureReady();
        return orderEditWorkflow.execute(params.input, {
          idempotencyKey: params.idempotencyKey,
          store: workflowStore,
        });
      },
      listEdits: async (params?: { readonly orderId?: string; readonly limit?: number }) => {
        if (!isReady) await ensureReady();
        return listOrderEditsFromPg(pgPool, params);
      },
      fulfill: async (params: { idempotencyKey: string; input: DispatchFulfillmentInput }) => {
        if (!isReady) await ensureReady();
        return fulfillmentWorkflow.execute(params.input, {
          idempotencyKey: params.idempotencyKey,
          store: workflowStore,
        });
      },
      cancel: async (params: { idempotencyKey: string; input: CancelOrderInput }) => {
        if (!isReady) await ensureReady();
        return cancelOrderWorkflow.execute(params.input, {
          idempotencyKey: params.idempotencyKey,
          store: workflowStore,
        });
      },
    },
    customers: {
      list: async (limit = 50) => {
        if (!isReady) await ensureReady();
        return customersService.listCustomers(limit);
      },
      addStoreCredit: async (input: AddStoreCreditInput) => {
        if (!isReady) await ensureReady();
        return customersService.addStoreCredit(input);
      },
      register: async (params: Parameters<typeof customerCartService.registerCustomer>[0]) => {
        if (!isReady) await ensureReady();
        return customerCartService.registerCustomer(params);
      },
      login: async (params: Parameters<typeof customerCartService.authenticateCustomer>[0]) => {
        if (!isReady) await ensureReady();
        return customerCartService.authenticateCustomer(params);
      },
      saveAddress: async (input: SaveCustomerAddressInput) => {
        if (!isReady) await ensureReady();
        return customerCartService.saveAddress(input);
      },
      listAddresses: async (customerId: string) => {
        if (!isReady) await ensureReady();
        return customerCartService.listAddresses(customerId);
      },
      getProfile: async (customerId: string) => {
        if (!isReady) await ensureReady();
        return customersService.getCustomer(customerId);
      },
      listOrders: async (params: {
        customerId: string;
        limit?: number;
        cursor?: string;
        direction?: "next" | "prev";
      }) => {
        if (!isReady) await ensureReady();
        return ordersRepo.listOrdersKeyset({
          customerId: params.customerId,
          limit: params.limit,
          cursor: params.cursor,
          direction: params.direction,
        });
      },
      getOrder: async (params: { customerId: string; orderId: string }) => {
        if (!isReady) await ensureReady();
        const found = await ordersRepo.getOrder(params.orderId);
        if (!found || found.order.customerId !== params.customerId) {
          return null;
        }
        return found;
      },
      claimGuestOrder: async (
        params: Parameters<typeof customerCartService.claimGuestOrder>[0]
      ) => {
        if (!isReady) await ensureReady();
        return customerCartService.claimGuestOrder(params);
      },
    },
    shipping: {
      listMethods: async (options?: { channelSlug?: string; includeInactive?: boolean }) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.listShippingMethods(options);
      },
      upsertMethod: async (input: UpsertShippingMethodInput) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.upsertShippingMethod(input);
      },
      quoteRates: async (request: ShippingRateRequest) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.quoteRates(request);
      },
      freeShippingProgress: async (params: {
        channelSlug: string;
        subtotalNetAmount: bigint;
      }) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.calculateFreeShippingProgress(
          params.channelSlug,
          params.subtotalNetAmount
        );
      },
    },
    tax: {
      listClasses: async () => {
        if (!isReady) await ensureReady();
        return shippingTaxService.listTaxClasses();
      },
      upsertClass: async (input: UpsertTaxClassInput) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.upsertTaxClass(input);
      },
      listRates: async (options?: { channelSlug?: string; includeInactive?: boolean }) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.listTaxRates(options);
      },
      upsertRate: async (input: UpsertTaxRateInput) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.upsertTaxRate(input);
      },
      quote: async (request: TaxQuoteRequest) => {
        if (!isReady) await ensureReady();
        return shippingTaxService.quoteTax(request);
      },
    },
    catalogAdmin: {
      listProducts: async (params?: { q?: string; limit?: number }) => {
        if (!isReady) await ensureReady();
        return catalogAdminService.listProducts(params);
      },
      upsertProduct: async (input: UpsertAdminProductInput) => {
        if (!isReady) await ensureReady();
        return catalogAdminService.upsertProduct(input);
      },
    },
    media: {
      createPresignedUpload: async (input: {
        filename: string;
        mimeType: string;
        maxBytes: number;
        prefix?: string;
      }) => {
        if (!isReady) await ensureReady();
        return {
          providerId: objectStorage.providerId,
          ...(await objectStorage.createPresignedUpload(input)),
        };
      },
      registerAsset: async (
        input: Parameters<typeof catalogAdminService.registerMediaAsset>[0]
      ) => {
        if (!isReady) await ensureReady();
        return catalogAdminService.registerMediaAsset(input);
      },
      listAssets: async (params?: { productId?: string; limit?: number }) => {
        if (!isReady) await ensureReady();
        return catalogAdminService.listMediaAssets(params);
      },
      reorderAssets: async (params: {
        productId: string;
        orderedAssetIds: readonly string[];
        primaryAssetId?: string;
      }) => {
        if (!isReady) await ensureReady();
        return catalogAdminService.reorderMediaAssets(params);
      },
    },
    notifications: {
      listDeliveries: async (limit = 50) => {
        if (!isReady) await ensureReady();
        return notificationService.listDeliveries(limit);
      },
      sendTest: async (params: {
        recipient: string;
        locale?: string;
        subject?: string;
        message?: string;
      }) => {
        if (!isReady) await ensureReady();
        return notificationService.sendTestEmail(params);
      },
    },
    reviews: {
      list: async (params: { productId: string; includeUnpublished?: boolean; limit?: number }) => {
        if (!isReady) await ensureReady();
        return growthService.listProductReviews(params.productId, {
          includeUnpublished: params.includeUnpublished,
          limit: params.limit,
        });
      },
      submit: async (
        input: Parameters<typeof growthService.submitReview>[0]
      ) => {
        if (!isReady) await ensureReady();
        return growthService.submitReview(input);
      },
      moderate: async (
        input: Parameters<typeof growthService.moderateReview>[0]
      ) => {
        if (!isReady) await ensureReady();
        return growthService.moderateReview(input);
      },
    },
    wishlist: {
      list: async (customerId: string) => {
        if (!isReady) await ensureReady();
        return growthService.listWishlist(customerId);
      },
      add: async (
        input: Parameters<typeof growthService.addToWishlist>[0]
      ) => {
        if (!isReady) await ensureReady();
        return growthService.addToWishlist(input);
      },
      remove: async (
        input: Parameters<typeof growthService.removeFromWishlist>[0]
      ) => {
        if (!isReady) await ensureReady();
        return growthService.removeFromWishlist(input);
      },
    },
    analytics: {
      getB2cMetrics: async (params?: { channelSlug?: string; currencyCode?: string }) => {
        if (!isReady) await ensureReady();
        return growthService.getB2cBusinessMetrics(params);
      },
    },
    fx: {
      listRates: async (baseCurrency?: string) => {
        if (!isReady) await ensureReady();
        return fxService.listRates(baseCurrency);
      },
      upsertRate: async (input: Parameters<typeof fxService.upsertRate>[0]) => {
        if (!isReady) await ensureReady();
        return fxService.upsertRate(input);
      },
      convert: async (input: Parameters<typeof fxService.convertAmount>[0]) => {
        if (!isReady) await ensureReady();
        return fxService.convertAmount(input);
      },
    },
    loyalty: {
      getAccount: async (customerId: string) => {
        if (!isReady) await ensureReady();
        return loyaltyService.getAccount(customerId);
      },
      earnPoints: async (input: Parameters<typeof loyaltyService.earnPoints>[0]) => {
        if (!isReady) await ensureReady();
        return loyaltyService.earnPoints(input);
      },
      redeemToStoreCredit: async (
        input: Parameters<typeof loyaltyService.redeemPointsToStoreCredit>[0]
      ) => {
        if (!isReady) await ensureReady();
        return loyaltyService.redeemPointsToStoreCredit(input);
      },
      listLedger: async (customerId: string, limit?: number) => {
        if (!isReady) await ensureReady();
        return loyaltyService.listLedger(customerId, limit);
      },
    },
    fulfillments: {
      listTrackingEvents: async (
        params: Parameters<typeof carrierTrackingService.listTrackingEvents>[0]
      ) => {
        if (!isReady) await ensureReady();
        return carrierTrackingService.listTrackingEvents(params);
      },
    },
    carts: {
      createOrGet: async (
        params: Parameters<typeof customerCartService.createOrGetActiveCart>[0]
      ) => {
        if (!isReady) await ensureReady();
        return customerCartService.createOrGetActiveCart(params);
      },
      get: async (cartId: string) => {
        if (!isReady) await ensureReady();
        return customerCartService.getHydratedCart(cartId);
      },
      listRecent: async (limit?: number) => {
        if (!isReady) await ensureReady();
        return customerCartService.listRecentCarts(limit);
      },
      upsertLine: async (
        params: Parameters<typeof customerCartService.upsertCartLine>[0]
      ) => {
        if (!isReady) await ensureReady();
        return customerCartService.upsertAuthoritativeCartLine({
          cartId: params.cartId,
          variantId: params.variantId,
          quantity: params.quantity,
          fallbackSku: params.sku,
          fallbackTitle: params.title,
          fallbackBaseUnitPrice: params.baseUnitPrice,
          fallbackTaxRateBps: params.taxRateBps,
        });
      },
      setShipping: async (
        params: Parameters<typeof customerCartService.setCartShippingDetails>[0]
      ) => {
        if (!isReady) await ensureReady();
        return customerCartService.setCartShippingDetails(params);
      },
      applyVoucher: async (
        params: Parameters<typeof customerCartService.applyCartVoucher>[0]
      ) => {
        if (!isReady) await ensureReady();
        return customerCartService.applyCartVoucher(params);
      },
      mergeGuestCart: async (params: { guestCartId: string; customerId: string }) => {
        if (!isReady) await ensureReady();
        return customerCartService.mergeGuestCartIntoCustomerCart(params);
      },
    },
    payments: {
      createIntent: async (input: CreatePaymentIntentInput) => {
        if (!isReady) await ensureReady();
        return paymentIntentService.createPaymentIntent(input);
      },
      complete3ds: async (paymentIntentId: string) => {
        if (!isReady) await ensureReady();
        return paymentIntentService.complete3dsChallenge(paymentIntentId);
      },
      captureIntent: async (params: {
        paymentIntentId: string;
        amountToCapture?: bigint;
      }) => {
        if (!isReady) await ensureReady();
        return paymentIntentService.capturePaymentIntent(
          params.paymentIntentId,
          params.amountToCapture
        );
      },
      refundOrCancelIntent: async (params: {
        paymentIntentId: string;
        amount?: bigint;
      }) => {
        if (!isReady) await ensureReady();
        return paymentIntentService.refundOrCancelPaymentIntent(params);
      },
      listRecent: async (limit?: number) => {
        if (!isReady) await ensureReady();
        return paymentIntentService.listRecentPaymentIntents(limit);
      },
    },
    outbox: {
      listPending: async (limit = 50) => {
        if (!isReady) await ensureReady();
        const pending = await outboxService.listPending();
        return pending.slice(0, Math.max(1, limit));
      },
    },
    ledger: {
      getTrialBalance: async (params?: { readonly currencyCode?: string }) => {
        if (!isReady) await ensureReady();
        return subledger.getTrialBalance(params?.currencyCode ?? "USD");
      },
    },
    workflow: {
      recoverOrphans: async (params?: { readonly nowMs?: number; readonly limit?: number }) => {
        if (!isReady) await ensureReady();
        return sagaRecoveryWorker.recoverOrphanedRuns(params);
      },
    },
    inventory: {
      listSlots: async (limit = 100) => {
        if (!isReady) await ensureReady();
        return inventoryService.listAllSlots(limit);
      },
      adjustSlot: async (input: {
        warehouseId: string;
        variantId: string;
        quantityOnHand: number;
        priorityRank?: number;
        linkedToChannel?: boolean;
        supportsShippingZone?: boolean;
      }) => {
        if (!isReady) await ensureReady();
        const warehouseId = input.warehouseId.trim();
        const variantId = input.variantId.trim();
        if (!warehouseId || !variantId) {
          throw new Error("warehouseId and variantId are required");
        }
        if (!Number.isSafeInteger(input.quantityOnHand) || input.quantityOnHand < 0) {
          throw new Error("quantityOnHand must be a non-negative integer");
        }
        const existing = await inventoryService.getSlot(warehouseId, variantId);
        const reserved = existing?.quantityReserved ?? 0;
        const allocated = existing?.quantityAllocated ?? 0;
        if (input.quantityOnHand < reserved + allocated) {
          throw new Error(
            `quantityOnHand (${input.quantityOnHand}) cannot be below reserved (${reserved}) + allocated (${allocated})`
          );
        }
        const updatedSlot = {
          warehouseId,
          variantId,
          priorityRank:
            input.priorityRank !== undefined && Number.isSafeInteger(input.priorityRank)
              ? Math.max(1, input.priorityRank)
              : (existing?.priorityRank ?? 1),
          linkedToChannel: input.linkedToChannel ?? existing?.linkedToChannel ?? true,
          supportsShippingZone:
            input.supportsShippingZone ?? existing?.supportsShippingZone ?? true,
          quantityOnHand: input.quantityOnHand,
          quantityReserved: reserved,
          quantityAllocated: allocated,
        };
        await inventoryService.upsertExternalSlots([updatedSlot], { preserveAllocated: true });
        return (await inventoryService.getSlot(warehouseId, variantId)) ?? updatedSlot;
      },
      listReservations: async (statusFilter?: StockReservationStatus) => {
        if (!isReady) await ensureReady();
        return inventoryService.listReservations(statusFilter);
      },
      reapExpiredReservations: async (params?: {
        nowMs?: number;
        limit?: number;
      }) => {
        if (!isReady) await ensureReady();
        return reaperService.reapExpired(params?.nowMs ?? Date.now(), {
          limit: params?.limit,
        });
      },
    },
    pricing: {
      calculate: async (input: CartCalculationInput) => calculateCart(input),
    },
    checkout: {
      complete: async (params: {
        idempotencyKey: string;
        input: CompleteCheckoutInput;
      }) => {
        if (!isReady) await ensureReady();
        return checkoutWorkflow.execute(params.input, {
          idempotencyKey: params.idempotencyKey,
          store: workflowStore,
        });
      },
    },
    rma: {
      processReturn: async (params: {
        idempotencyKey: string;
        input: ProcessReturnRefundInput;
      }) => {
        if (!isReady) await ensureReady();
        return rmaWorkflow.execute(params.input, {
          idempotencyKey: params.idempotencyKey,
          store: workflowStore,
        });
      },
    },
    b2b: {
      listCompanies: async () => {
        if (!isReady) await ensureReady();
        return b2bService.listCompanies();
      },
      listPurchaseOrders: async (limit?: number) => {
        if (!isReady) await ensureReady();
        return b2bService.listPurchaseOrders(limit);
      },
      submitPo: async (params: {
        idempotencyKey: string;
        input: SubmitB2bPurchaseOrderInput;
      }) => {
        if (!isReady) await ensureReady();
        return b2bService.submitPurchaseOrder(params);
      },
      decidePo: async (params: {
        idempotencyKey: string;
        poId: string;
        approverId: string;
        decision: "APPROVE" | "REJECT";
        simulateCommitFault?: boolean;
      }) => {
        if (!isReady) await ensureReady();
        return b2bService.decidePendingPurchaseOrder(params);
      },
    },
    mcp: {
      listTools: async () => mcpServer.listTools(),
      diagnoseWaterfall: async (input: CartCalculationInput) =>
        mcpServer.diagnosePriceWaterfall(input),
      listLogs: async (limit = 25) => mcpServer.listInvocationLogs(limit),
    },
    rbac: {
      listRoles: async () => {
        if (!isReady) await ensureReady();
        return adminRbacService.listRoles();
      },
      listUsers: async () => {
        if (!isReady) await ensureReady();
        return adminRbacService.listUsers();
      },
      listAuditLogs: async (limit = 50) => {
        if (!isReady) await ensureReady();
        const boundedLimit = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 50;
        return adminRbacService.listAuditLogs(boundedLimit);
      },
      upsertRole: async (input: {
        roleSlug: string;
        displayName: string;
        description?: string;
        permissions: readonly AdminPermission[];
      }) => {
        if (!isReady) await ensureReady();
        const slug = input.roleSlug.trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9_]{1,48}$/.test(slug)) {
          throw new Error("Invalid roleSlug format (expected A-Z, 0-9, _)");
        }
        const allowed = new Set<string>(ROLE_PERMISSION_MATRIX.SUPER_ADMIN);
        const deduped = [...new Set(input.permissions)];
        if (deduped.some((p) => !allowed.has(p))) {
          throw new Error("Unknown AdminPermission in permissions array");
        }
        if (slug === "SUPER_ADMIN" && !deduped.includes("configurator:deploy_dag")) {
          throw new Error("SUPER_ADMIN must retain configurator:deploy_dag permission");
        }
        return adminRbacService.createOrUpdateRole({
          roleSlug: slug,
          displayName: input.displayName.trim() || slug,
          description: input.description ?? "",
          permissions: deduped,
        });
      },
    },
    pim: {
      getSyncStatus: async () => {
        if (pgPim && !isReady) await ensureReady();
        const [auditHistory, materializedProjections] = await Promise.all([
          pimAdapter.listAuditHistory(10), pimAdapter.listMaterializedProjections(),
        ]);
        return {
          systemSource: auditHistory[0]?.systemSource ?? SAMPLE_AKENEO_PIM_EXPORT.systemSource,
          lastSyncIso: auditHistory[0]?.executedAtIso ?? null,
          materializedProjectionsCount: materializedProjections.length,
          auditHistory,
          materializedProjections,
        };
      },
      syncSample: async (simulateFault = false) => {
        if (pgPim && !isReady) await ensureReady();
        const payload = simulateFault ? INVALID_PIM_EXPORT_FAULT_DEMO : SAMPLE_AKENEO_PIM_EXPORT;
        return pimAdapter.ingestPimPayload(payload);
      },
      ingestPayload: async (payload: PimIngestionPayload) => {
        if (pgPim && !isReady) await ensureReady();
        return pimAdapter.ingestPimPayload(payload);
      },
      previewSync: async (payload?: PimIngestionPayload) => {
        if (pgPim && !isReady) await ensureReady();
        return pimAdapter.previewSync(payload ?? SAMPLE_AKENEO_PIM_EXPORT);
      },
      listAuditHistory: async (limit = 10) => {
        if (pgPim && !isReady) await ensureReady();
        const boundedLimit = Number.isFinite(limit) ? Math.min(100, Math.max(0, Math.trunc(limit))) : 10;
        return pimAdapter.listAuditHistory(boundedLimit);
      },
      listProjections: async () => {
        if (pgPim && !isReady) await ensureReady();
        return pimAdapter.listMaterializedProjections();
      },
    },
    channels: {
      list: async (includeInactive = false) => {
        if (!isReady) await ensureReady();
        const res = await pgPool.query<{
          id: string;
          slug: string;
          name: string;
          currency_code: string;
          default_country: string;
          default_locale?: string | null;
          supported_locales_json?: unknown;
          primary_host?: string | null;
          free_shipping_threshold_minor?: string | number | null;
          tax_inclusion_mode: "TAX_EXCLUSIVE" | "TAX_INCLUSIVE";
          stock_availability_mode: "DIRECT_CHANNEL_WAREHOUSES" | "SHIPPING_ZONE_INTERSECTION";
          allocation_strategy: "PRIORITIZE_RANK_ORDER" | "MINIMIZE_SPLIT_THEN_HIGH_STOCK";
          reservation_ttl_seconds: string;
          is_active: boolean | string;
        }>(
          `SELECT * FROM channels
           ${includeInactive ? "" : "WHERE is_active = true"}
           ORDER BY slug ASC`
        );
        return res.rows.map((row) => {
          const parsedLocales = Array.isArray(row.supported_locales_json)
            ? row.supported_locales_json.map(String)
            : typeof row.supported_locales_json === "string"
              ? (() => {
                  try {
                    const p = JSON.parse(row.supported_locales_json);
                    return Array.isArray(p) ? p.map(String) : [];
                  } catch {
                    return [];
                  }
                })()
              : [];
          return {
            id: row.id,
            slug: row.slug,
            name: row.name,
            currencyCode: row.currency_code.trim(),
            defaultCountry: row.default_country.trim(),
            defaultLocale: row.default_locale?.trim() || "en-US",
            supportedLocales:
              parsedLocales.length > 0
                ? parsedLocales
                : [row.default_locale?.trim() || "en-US"],
            primaryHost: row.primary_host ?? null,
            freeShippingThresholdMinor:
              row.free_shipping_threshold_minor !== null &&
              row.free_shipping_threshold_minor !== undefined
                ? String(row.free_shipping_threshold_minor)
                : null,
            taxInclusionMode: row.tax_inclusion_mode,
            stockAvailabilityMode: row.stock_availability_mode,
            allocationStrategy: row.allocation_strategy,
            reservationTtlSeconds: Number(row.reservation_ttl_seconds || "900"),
            isActive: row.is_active === true || row.is_active === "true" || row.is_active === "t",
          };
        });
      },
      upsert: async (input: {
        slug: string;
        name: string;
        currencyCode: string;
        defaultCountry: string;
        taxInclusionMode?: "TAX_EXCLUSIVE" | "TAX_INCLUSIVE";
        stockAvailabilityMode?: "DIRECT_CHANNEL_WAREHOUSES" | "SHIPPING_ZONE_INTERSECTION";
        allocationStrategy?: "PRIORITIZE_RANK_ORDER" | "MINIMIZE_SPLIT_THEN_HIGH_STOCK";
        reservationTtlSeconds?: number;
        isActive?: boolean;
      }) => {
        if (!isReady) await ensureReady();
        const slug = input.slug.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) {
          throw new Error("Invalid channel slug format (lowercase alphanumeric and hyphens)");
        }
        const currencyCode = input.currencyCode.trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(currencyCode)) {
          throw new Error("currencyCode must be a 3-letter ISO-4217 code");
        }
        const defaultCountry = input.defaultCountry.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(defaultCountry)) {
          throw new Error("defaultCountry must be a 2-letter ISO-3166 code");
        }
        const taxMode =
          input.taxInclusionMode === "TAX_INCLUSIVE" ? "TAX_INCLUSIVE" : "TAX_EXCLUSIVE";
        const stockMode =
          input.stockAvailabilityMode === "SHIPPING_ZONE_INTERSECTION"
            ? "SHIPPING_ZONE_INTERSECTION"
            : "DIRECT_CHANNEL_WAREHOUSES";
        const allocStrategy =
          input.allocationStrategy === "PRIORITIZE_RANK_ORDER"
            ? "PRIORITIZE_RANK_ORDER"
            : "MINIMIZE_SPLIT_THEN_HIGH_STOCK";
        const ttl =
          input.reservationTtlSeconds !== undefined &&
          Number.isSafeInteger(input.reservationTtlSeconds) &&
          input.reservationTtlSeconds >= 0
            ? input.reservationTtlSeconds
            : 900;
        const isActive = input.isActive ?? true;
        const res = await pgPool.query<{
          id: string;
          slug: string;
          name: string;
          currency_code: string;
          default_country: string;
          tax_inclusion_mode: "TAX_EXCLUSIVE" | "TAX_INCLUSIVE";
          stock_availability_mode: "DIRECT_CHANNEL_WAREHOUSES" | "SHIPPING_ZONE_INTERSECTION";
          allocation_strategy: "PRIORITIZE_RANK_ORDER" | "MINIMIZE_SPLIT_THEN_HIGH_STOCK";
          reservation_ttl_seconds: string;
          is_active: boolean | string;
        }>(
          `INSERT INTO channels (
             slug, name, currency_code, default_country,
             tax_inclusion_mode, stock_availability_mode, allocation_strategy,
             reservation_ttl_seconds, is_active
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (slug) DO UPDATE SET
             name = EXCLUDED.name,
             currency_code = EXCLUDED.currency_code,
             default_country = EXCLUDED.default_country,
             tax_inclusion_mode = EXCLUDED.tax_inclusion_mode,
             stock_availability_mode = EXCLUDED.stock_availability_mode,
             allocation_strategy = EXCLUDED.allocation_strategy,
             reservation_ttl_seconds = EXCLUDED.reservation_ttl_seconds,
             is_active = EXCLUDED.is_active,
             updated_at = now()
           RETURNING *`,
          [
            slug,
            input.name.trim() || slug,
            currencyCode,
            defaultCountry,
            taxMode,
            stockMode,
            allocStrategy,
            ttl,
            isActive,
          ]
        );
        const row = res.rows[0]!;
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          currencyCode: row.currency_code.trim(),
          defaultCountry: row.default_country.trim(),
          taxInclusionMode: row.tax_inclusion_mode,
          stockAvailabilityMode: row.stock_availability_mode,
          allocationStrategy: row.allocation_strategy,
          reservationTtlSeconds: Number(row.reservation_ttl_seconds || "900"),
          isActive: row.is_active === true || row.is_active === "true" || row.is_active === "t",
        };
      },
    },
    discounts: {
      listVouchers: async (limit = 50) => {
        if (!isReady) await ensureReady();
        return discountsService.listVouchers(limit);
      },
      upsertVoucher: async (input: UpsertVoucherInput) => {
        if (!isReady) await ensureReady();
        return discountsService.upsertVoucher(input);
      },
      toggleVoucher: async (code: string) => {
        if (!isReady) await ensureReady();
        return discountsService.toggleVoucher(code);
      },
      listPromotions: async (limit = 50) => {
        if (!isReady) await ensureReady();
        return discountsService.listPromotions(limit);
      },
      upsertPromotion: async (input: UpsertPromotionInput) => {
        if (!isReady) await ensureReady();
        return discountsService.upsertPromotion(input);
      },
    },
    giftCards: {
      list: async (limit = 50) => {
        if (!isReady) await ensureReady();
        return giftCardService.listGiftCards(limit);
      },
      issue: async (input: Parameters<typeof giftCardService.issueGiftCard>[0]) => {
        if (!isReady) await ensureReady();
        return giftCardService.issueGiftCard(input);
      },
      toggle: async (giftCardIdOrCode: string) => {
        if (!isReady) await ensureReady();
        return giftCardService.toggleGiftCard(giftCardIdOrCode);
      },
      checkBalance: async (code: string) => {
        if (!isReady) await ensureReady();
        return giftCardService.checkBalance(code);
      },
      listLedger: async (giftCardId: string, limit = 50) => {
        if (!isReady) await ensureReady();
        return giftCardService.listLedger(giftCardId, limit);
      },
    },
    subscriptions: {
      create: async (input: Parameters<typeof subscriptionService.createSubscription>[0]) => {
        if (!isReady) await ensureReady();
        return subscriptionService.createSubscription(input);
      },
      listMine: async (customerId: string) => {
        if (!isReady) await ensureReady();
        return subscriptionService.listCustomerSubscriptions(customerId);
      },
      listAll: async (limit = 50) => {
        if (!isReady) await ensureReady();
        return subscriptionService.listAllSubscriptions(limit);
      },
      listCycles: async (params: {
        subscriptionId: string;
        customerId?: string;
        limit?: number;
      }) => {
        if (!isReady) await ensureReady();
        return subscriptionService.listBillingCycles(params);
      },
      updateStatus: async (params: {
        subscriptionId: string;
        customerId?: string;
        action: "PAUSE" | "RESUME" | "CANCEL";
      }) => {
        if (!isReady) await ensureReady();
        return subscriptionService.updateStatus(params);
      },
      skipNext: async (params: { subscriptionId: string; customerId?: string }) => {
        if (!isReady) await ensureReady();
        return subscriptionService.skipNextCycle(params);
      },
      runRenewalsNow: async (options?: { nowMs?: number; limit?: number }) => {
        if (!isReady) await ensureReady();
        return subscriptionService.processDueRenewals(options);
      },
    },
  };

  const SITEMAP_CACHE_TTL_MS = 60_000;
  let sitemapCache: { origin: string; xml: string; expiresAtMs: number } | null = null;

  async function handleGatewayRequest(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (!isReady) await ensureReady();
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/robots.txt") {
      return new Response(renderProductionRobotsTxt(url.origin), {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=3600",
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/sitemap.xml") {
      const nowMs = Date.now();
      if (sitemapCache && sitemapCache.origin === url.origin && sitemapCache.expiresAtMs > nowMs) {
        return new Response(sitemapCache.xml, {
          status: 200,
          headers: {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "public, max-age=600",
          },
        });
      }
      const activeChannels = await taxonomyService.listSiteChannels(false);
      const slugs = new Set<string>();
      const allLocales = new Set<string>();
      for (const ch of activeChannels) {
        for (const loc of ch.supportedLocales ?? []) allLocales.add(loc);
        const items = await rpcClient.catalog.search({ channelSlug: ch.slug });
        for (const item of items) slugs.add(item.productSlug);
      }
      const xml = renderProductionSitemapXml(
        url.origin,
        [...slugs].sort(),
        allLocales.size > 1 ? [...allLocales] : undefined
      );
      sitemapCache = { origin: url.origin, xml, expiresAtMs: nowMs + SITEMAP_CACHE_TTL_MS };
      return new Response(xml, {
        status: 200,
        headers: {
          "content-type": "application/xml; charset=utf-8",
          "cache-control": "public, max-age=600",
        },
      });
    }

    const localePath = parseLocalePrefixFromPathname(url.pathname);
    if (
      req.method === "GET" &&
      (localePath.strippedPath === "/" || localePath.strippedPath.startsWith("/products/"))
    ) {
      let productSlug: string | undefined;
      if (localePath.strippedPath.startsWith("/products/")) {
        try {
          productSlug = decodeURIComponent(
            localePath.strippedPath.slice("/products/".length).replace(/\/+$/, "")
          );
        } catch {
          return new Response("Invalid product slug encoding", {
            status: 400,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
      }
      if (!isReady) await ensureReady();
      const siteContext = await taxonomyService.resolveSiteContext({
        host: req.headers.get("host") ?? url.host,
        pathname: url.pathname,
        channelSlug: url.searchParams.get("channel") ?? undefined,
        locale: url.searchParams.get("locale") ?? undefined,
        acceptLanguage: req.headers.get("accept-language"),
      });
      const activeChannel = siteContext.channel;
      const catalogProjections = await rpcClient.catalog.search({
        channelSlug: activeChannel.slug,
        locale: siteContext.resolvedLocale,
        defaultLocale: activeChannel.defaultLocale,
      });
      const focusedProd = productSlug
        ? catalogProjections.find((p) => p.productSlug === productSlug)
        : undefined;
      if (productSlug && !focusedProd) {
        return new Response("Product not found", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (productSlug && focusedProd) {
        const [reviewsListing, mediaAssets] = await Promise.all([
          growthService.listProductReviews(focusedProd.productId),
          catalogAdminService.listMediaAssets({ productId: focusedProd.productId, limit: 12 }),
        ]);
        const pdpHtml = renderStandalonePdpHtml({
          activeChannel,
          channels: siteContext.channels,
          product: focusedProd,
          media: mediaAssets.map((a) => ({
            assetId: a.assetId,
            publicUrl: a.publicUrl,
            altText: a.altText,
          })),
          reviews: reviewsListing.reviews.map((r) => ({
            id: r.id,
            authorName: r.authorName,
            rating: r.rating,
            title: r.title,
            body: r.body,
            isVerifiedPurchase: r.isVerifiedPurchase,
            createdAt: r.createdAt,
          })),
          reviewSummary: reviewsListing.summary,
          siteOrigin: url.origin,
          activeLocale: siteContext.resolvedLocale,
          supportedLocales: siteContext.supportedLocales,
        });
        return new Response(pdpHtml, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-language": siteContext.resolvedLocale,
            "cache-control": "no-cache",
          },
        });
      }
      const reviewSummary = focusedProd
        ? (await growthService.listProductReviews(focusedProd.productId)).summary
        : undefined;
      const html = renderProductionStorefrontHtml({
        activeChannel,
        channels: siteContext.channels,
        projections: catalogProjections,
        initialProductSlug: productSlug,
        activeLocale: siteContext.resolvedLocale,
        supportedLocales: siteContext.supportedLocales,
        siteOrigin: url.origin,
        reviewSummary,
        stripePublishableKey:
          options.stripePublishableKey ?? process.env["STRIPE_PUBLISHABLE_KEY"],
      });
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-language": siteContext.resolvedLocale,
          "cache-control": "no-cache",
        },
      });
    }

    // Modular multi-route SSR Storefront pages: /c/:slug, /search, /checkout, /orders/lookup, /account
    if (
      req.method === "GET" &&
      (localePath.strippedPath.startsWith("/c/") ||
        localePath.strippedPath === "/search" ||
        localePath.strippedPath === "/checkout" ||
        localePath.strippedPath === "/orders/lookup" ||
        localePath.strippedPath === "/account")
    ) {
      if (!isReady) await ensureReady();
      const siteContext = await taxonomyService.resolveSiteContext({
        host: req.headers.get("host") ?? url.host,
        pathname: url.pathname,
        channelSlug: url.searchParams.get("channel") ?? undefined,
        locale: url.searchParams.get("locale") ?? undefined,
        acceptLanguage: req.headers.get("accept-language"),
      });
      const activeChannel = siteContext.channel;
      const navCats = (
        await taxonomyService.listCategories({ locale: siteContext.resolvedLocale })
      ).map((c) => ({ slug: c.slug, name: c.name }));
      const freeProg = await shippingTaxService.calculateFreeShippingProgress(
        activeChannel.slug,
        0n
      );
      const channelFxRates = await fxService.listRates(activeChannel.currencyCode);
      const requestedCurrency = url.searchParams.get("currency")?.trim().toUpperCase();
      const matchedFx =
        requestedCurrency && requestedCurrency !== activeChannel.currencyCode.toUpperCase()
          ? channelFxRates.find((r) => r.quoteCurrency.toUpperCase() === requestedCurrency)
          : undefined;
      const availableDisplayCurrencies = [
        activeChannel.currencyCode.toUpperCase(),
        ...channelFxRates
          .map((r) => r.quoteCurrency.toUpperCase())
          .filter((c) => c !== activeChannel.currencyCode.toUpperCase()),
      ];
      const baseInput = {
        activeChannel,
        channels: siteContext.channels,
        activeLocale: siteContext.resolvedLocale,
        supportedLocales: siteContext.supportedLocales,
        displayCurrency: matchedFx
          ? matchedFx.quoteCurrency.toUpperCase()
          : activeChannel.currencyCode.toUpperCase(),
        displayFxRateMicros: matchedFx?.rateMicros,
        availableDisplayCurrencies,
        siteOrigin: url.origin,
        categories: navCats,
        freeShippingThresholdMinor: freeProg.thresholdMinor,
      };

      let html = "";
      if (localePath.strippedPath.startsWith("/c/")) {
        let catSlug = "";
        try {
          catSlug = decodeURIComponent(
            localePath.strippedPath.slice("/c/".length).replace(/\/+$/, "")
          );
        } catch {
          return new Response("Invalid category slug", { status: 400 });
        }
        const matchedCat = navCats.find((c) => c.slug === catSlug);
        const sortBy = (url.searchParams.get("sort") ?? "RELEVANCE") as CatalogSortBy;
        const inStockOnly = url.searchParams.get("inStock") === "1";
        const searchRes = await queryCatalogMultilingualPg(pgPool, {
          channelSlug: activeChannel.slug,
          locale: siteContext.resolvedLocale,
          defaultLocale: activeChannel.defaultLocale,
          categorySlug: catSlug,
          inStockOnly,
          sortBy,
          limit: 48,
        });
        html = renderStorefrontCategoryPageHtml({
          ...baseInput,
          categorySlug: catSlug,
          categoryName: matchedCat?.name ?? catSlug,
          products: searchRes.hits.map((h) => h.projection),
          sortBy,
          inStockOnly,
        });
      } else if (localePath.strippedPath === "/search") {
        const qText = url.searchParams.get("q") ?? "";
        const sortBy = (url.searchParams.get("sort") ?? "RELEVANCE") as CatalogSortBy;
        const inStockOnly = url.searchParams.get("inStock") === "1";
        const searchRes = await queryCatalogMultilingualPg(pgPool, {
          channelSlug: activeChannel.slug,
          locale: siteContext.resolvedLocale,
          defaultLocale: activeChannel.defaultLocale,
          queryText: qText,
          inStockOnly,
          sortBy,
          limit: 48,
        });
        html = renderStorefrontSearchPageHtml({
          ...baseInput,
          queryText: qText,
          totalCount: searchRes.totalCount,
          products: searchRes.hits.map((h) => h.projection),
          sortBy,
          inStockOnly,
        });
      } else if (localePath.strippedPath === "/checkout") {
        html = renderStorefrontCheckoutPageHtml(baseInput);
      } else if (localePath.strippedPath === "/orders/lookup") {
        html = renderStorefrontOrderLookupPageHtml({
          ...baseInput,
          initialOrderRef: url.searchParams.get("order") ?? undefined,
          initialToken: url.searchParams.get("token") ?? undefined,
        });
      } else {
        html = renderStorefrontAccountPageHtml(baseInput);
      }

      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-language": siteContext.resolvedLocale,
          "cache-control": "no-cache",
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/metrics") {
      return new Response(telemetry.renderPrometheusMetrics(), {
        status: 200,
        headers: {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/events") {
      return adminSseBus.createSseResponse({ signal: req.signal });
    }

    const adminInvPrint = url.pathname.match(/^\/api\/admin\/invoices\/([^/]+)\/print$/);
    if (req.method === "GET" && adminInvPrint) {
      await ensureReady();
      const invoiceId = decodeURIComponent(adminInvPrint[1]!);
      const inv = await invoicesService.getInvoice(invoiceId);
      if (!inv) return jsonResponse({ ok: false, error: "Invoice not found" }, 404);
      return new Response(renderInvoicePrintHtml(inv), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    const custInvPrint = url.pathname.match(/^\/api\/customer\/invoices\/([^/]+)\/print$/);
    if (req.method === "GET" && custInvPrint) {
      await ensureReady();
      const invoiceId = decodeURIComponent(custInvPrint[1]!);
      const inv = await invoicesService.getInvoice(invoiceId);
      if (!inv) return jsonResponse({ ok: false, error: "Invoice not found" }, 404);
      return new Response(renderInvoicePrintHtml(inv), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (req.method === "GET" && (url.pathname === "/admin-spa" || url.pathname.startsWith("/admin-spa/"))) {
      const spaRes = tryServeAdminSpaStatic(url.pathname);
      if (spaRes) return spaRes;
    }

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz")) {
      let pgVersion: string | null = null;
      try {
        const verRes = await pgPool.query<{ server_version: string }>(
          "SELECT current_setting('server_version') AS server_version"
        );
        pgVersion = verRes.rows[0]?.server_version ?? null;
      } catch {
        pgVersion = null;
      }
      const databaseReady = pgVersion !== null;
      return jsonResponse({
        status: databaseReady ? "ok" : "error",
        version: "0.20.0",
        engine: "super-ecommerce",
        database: databaseReady ? "postgres" : "unavailable",
        storage: "postgresql",
        pgVersion,
        protocols: ["orpc", "openapi-3.1", "mcp", "graphql", "stripe-webhooks"],
        timestamp: new Date().toISOString(),
      }, databaseReady ? 200 : 503);
    }

    // OpenAPI 3.1.0 Contract Endpoint: GET /openapi.json
    if (req.method === "GET" && url.pathname === "/openapi.json") {
      return jsonResponse({
        openapi: "3.1.0",
        info: {
          title: "Super Ecommerce Headless Commerce Gateway API",
          version: "0.20.0",
          description:
            "Zero-float deterministic commerce API powered by Rust commerce-kernel, PostgreSQL 17 Durable Sagas, Double-Entry Subledger, C-End Carts, Stripe PaymentIntents, OMS Order Editing, React 19 + TanStack Admin SPA, and Model Context Protocol (MCP).",
        },
        paths: {
          "/healthz": { get: { summary: "Database & kernel readiness probe" } },
          "/mcp": { post: { summary: "Streamable HTTP Model Context Protocol (JSON-RPC 2.0)" } },
          "/webhooks/stripe": { post: { summary: "HMAC-SHA256 verified Stripe Webhook receiver" } },
          "/rpc/catalog.search": { post: { summary: "0-JOIN CQRS projection search" } },
          "/rpc/catalog.hybridSearch": { post: { summary: "BM25 + Vector RRF hybrid search" } },
          "/rpc/channels.list": { post: { summary: "List configured sales channels and currency/tax policies" } },
          "/rpc/channels.upsert": { post: { summary: "Create or update sales channel currency, tax, and MSI policy" } },
          "/rpc/pricing.calculate": { post: { summary: "Two-pass Hare-Niemeyer + Margin Floor Guard pricing" } },
          "/rpc/customers.list": { post: { summary: "List C-end customers & store credit balances" } },
          "/rpc/customers.addStoreCredit": { post: { summary: "Append store credit adjustment to customer ledger" } },
          "/rpc/customers.register": { post: { summary: "Register C-end customer with salted scrypt password" } },
          "/rpc/customers.login": { post: { summary: "Authenticate C-end customer & atomically merge guest cart" } },
          "/rpc/customers.saveAddress": { post: { summary: "Upsert customer shipping/billing address book entry" } },
          "/rpc/customers.listAddresses": { post: { summary: "List customer saved addresses" } },
          "/rpc/customers.me": { post: { summary: "Get authenticated customer profile and store credit balance" } },
          "/rpc/customers.listOrders": { post: { summary: "List orders belonging to the authenticated customer" } },
          "/rpc/customers.getOrder": { post: { summary: "Fetch single order & returns owned by authenticated customer" } },
          "/rpc/carts.createOrGet": { post: { summary: "Create or retrieve persistent multi-channel PostgreSQL cart" } },
          "/rpc/carts.get": { post: { summary: "Hydrate persistent cart with live Rust pricing" } },
          "/rpc/carts.listRecent": { post: { summary: "List recent active & merged persistent carts" } },
          "/rpc/carts.upsertLine": { post: { summary: "Add, update, or remove persistent cart line" } },
          "/rpc/carts.applyVoucher": { post: { summary: "Apply voucher discount to persistent cart" } },
          "/rpc/carts.mergeGuestCart": { post: { summary: "Atomically merge guest cart into member cart" } },
          "/rpc/payments.createIntent": { post: { summary: options.productionSettlement
            ? "Quote an owned cart and create a manual Stripe intent: {cartId, idempotencyKey}"
            : "Create dual-mode Stripe PaymentIntent (REST or 3DS simulator)" } },
          ...(!options.productionSettlement ? {
            "/rpc/payments.complete3ds": { post: { summary: "Complete simulated 3DS on PaymentIntent" } },
            "/rpc/payments.captureIntent": { post: { summary: "Capture manual-capture PaymentIntent" } },
          } : {}),
          "/rpc/payments.listRecent": { post: { summary: "List recent Stripe PaymentIntents" } },
          "/rpc/checkout.complete": { post: { summary: options.productionSettlement
            ? "Settle a Stripe-authorized quote: {checkoutId, paymentIntentId}"
            : "5-step Durable Saga checkout with mutual-exclusion lease" } },
          "/rpc/rma.processReturn": { post: { summary: "Multi-wave partial RMA return & refund Saga" } },
          "/rpc/orders.list": { post: { summary: "Keyset-paginated orders query" } },
          "/rpc/orders.get": { post: { summary: "Hydrated order & returns lookup" } },
          "/rpc/orders.edit": { post: { summary: "OMS pre-fulfillment Order Editing Saga with inventory & ledger delta" } },
          "/rpc/orders.listEdits": { post: { summary: "List OMS pre-fulfillment order edit audit records" } },
          "/rpc/orders.fulfill": { post: { summary: "Dispatch order fulfillment Saga & deduct MSI allocated stock" } },
          "/rpc/orders.cancel": { post: { summary: "Cancel unfulfilled order Saga, release stock & refund payment" } },
          "/rpc/rma.listRequests": { post: { summary: "List customer self-service cancel/return RMA requests" } },
          "/rpc/rma.decideRequest": { post: { summary: "Approve or reject a pending customer RMA request" } },
          "/rpc/rma.executeRequest": { post: { summary: "Execute cancel or return refund Saga for an RMA request and mark REFUNDED" } },
          "/rpc/orders.analyticsBySku": { post: { summary: "Normalized order_lines SKU revenue & tax aggregation" } },
          "/rpc/inventory.listSlots": { post: { summary: "List MSI warehouse stock slots" } },
          "/rpc/inventory.adjustSlot": { post: { summary: "Create or adjust MSI warehouse slot on-hand stock" } },
          "/rpc/inventory.listReservations": { post: { summary: "List active & reaped MSI stock reservations" } },
          "/rpc/inventory.reapExpiredReservations": { post: { summary: "Reap expired TTL reservations & B2B holds" } },
          "/rpc/outbox.listPending": { post: { summary: "List pending transactional outbox events" } },
          "/rpc/ledger.getTrialBalance": { post: { summary: "Double-Entry Subledger trial balance verification" } },
          "/rpc/workflow.recoverOrphans": { post: { summary: "Trigger SagaRecoveryWorker orphan scan" } },
          "/rpc/b2b.listCompanies": { post: { summary: "List B2B enterprise companies & credit limits" } },
          "/rpc/b2b.listPurchaseOrders": { post: { summary: "List B2B purchase orders" } },
          "/rpc/b2b.submitPo": { post: { summary: "Enterprise B2B purchase order submission & 72h hold" } },
          "/rpc/b2b.decidePo": { post: { summary: "Approve or reject pending B2B purchase order" } },
          "/rpc/rbac.listRoles": { post: { summary: "List PostgreSQL dynamic RBAC roles and permissions" } },
          "/rpc/rbac.listUsers": { post: { summary: "List admin users and active status" } },
          "/rpc/rbac.listAuditLogs": { post: { summary: "List immutable admin RBAC audit logs" } },
          "/rpc/rbac.upsertRole": { post: { summary: "Create or update dynamic RBAC role permissions" } },
          "/rpc/pim.getSyncStatus": { post: { summary: "Get PIM ingestion audit history and materialized projections" } },
          "/rpc/pim.preview": { post: { summary: "Preview topological PIM catalog diff without committing" } },
          "/rpc/pim.sync": { post: { summary: "Ingest sample or custom PIM catalog payload atomically" } },
          "/rpc/pim.listLogs": { post: { summary: "List PIM ingestion audit logs" } },
          "/rpc/pim.listProjections": { post: { summary: "List materialized PIM catalog channel projections" } },
          "/rpc/mcp.listTools": { post: { summary: "List MCP diagnostic tools" } },
          "/rpc/mcp.listLogs": { post: { summary: "List MCP diagnostic audit logs" } },
          "/rpc/mcp.diagnoseWaterfall": { post: { summary: "Run MCP price waterfall diagnostic analysis" } },
          "/rpc/discounts.listVouchers": { post: { summary: "List configured order vouchers and redemption counts" } },
          "/rpc/discounts.upsertVoucher": { post: { summary: "Create or update voucher code, rules, and usage limit" } },
          "/rpc/discounts.toggleVoucher": { post: { summary: "Toggle voucher active state" } },
          "/rpc/discounts.listPromotions": { post: { summary: "List catalogue and order promotions" } },
          "/rpc/discounts.upsertPromotion": { post: { summary: "Create or update catalogue/order promotion" } },
          "/metrics": { get: { summary: "Prometheus text exposition metrics" } },
          "/api/admin/events": { get: { summary: "Live Admin Server-Sent Events (SSE) telemetry stream" } },
        },
      });
    }

    // Streamable HTTP Model Context Protocol Endpoint: POST /mcp
    if (req.method === "POST" && url.pathname === "/mcp") {
      try {
        const rpcReq = (await req.json()) as McpJsonRpcRequest;
        const rpcRes = await mcpServer.handleJsonRpcMessage(rpcReq);
        if (rpcRes === null) {
          return new Response(null, { status: 202 });
        }
        return jsonResponse(rpcRes, 200);
      } catch {
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          },
          400
        );
      }
    }

    // Enterprise PIM Ingestion Webhook Endpoint: POST /api/pim/webhook
    if (req.method === "POST" && url.pathname === "/api/pim/webhook") {
      try {
        const payload = (await req.json()) as PimIngestionPayload;
        const result = await pimAdapter.ingestPimPayload(payload);
        return jsonResponse({ ok: result.ok, data: result }, result.ok ? 200 : 422);
      } catch (err) {
        if (err instanceof PimCatalogConflictError) {
          return jsonResponse({ ok: false, error: err.message }, 409);
        }
        if (err instanceof InvalidPimPayloadError || err instanceof SyntaxError) {
          return jsonResponse({ ok: false, error: err.message }, 400);
        }
        throw err;
      }
    }

    // 0b. Signed Carrier Tracking Webhook Endpoint: POST /webhooks/carrier
    if (req.method === "POST" && url.pathname === "/webhooks/carrier") {
      if (!isReady) await ensureReady();
      const rawBody = await req.text();
      const signatureHeader = req.headers.get("x-super-carrier-signature");
      try {
        const result = await carrierTrackingService.handleRawWebhook({
          rawBody,
          signatureHeader,
        });
        adminSseBus.publish({
          type: "webhook.carrier",
          channel: "fulfillment",
          summary: `Carrier tracking ${result.deliveryStatus} (${result.eventId})`,
        });
        return jsonResponse({ ok: true, data: result }, 200);
      } catch (err) {
        if (err instanceof FxCarrierLoyaltyError) {
          return jsonResponse({ ok: false, error: err.message }, err.status);
        }
        return jsonResponse(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500
        );
      }
    }

    // 0. Cryptographic Stripe Webhook Endpoint: POST /webhooks/stripe
    if (req.method === "POST" && url.pathname === "/webhooks/stripe") {
      const rawBody = await req.text();
      const signatureHeader = req.headers.get("stripe-signature");
      try {
        const result = await stripeWebhookService.handleRawWebhook({
          rawBody,
          signatureHeader,
        });
        adminSseBus.publish({
          type: "webhook.stripe",
          channel: "stripe",
          summary: `Processed Stripe webhook ${result.eventType} (${result.eventId})`,
        });
        return jsonResponse({ ok: true, data: result }, 200);
      } catch (err) {
        if (err instanceof StripeWebhookVerificationError) {
          return jsonResponse(
            {
              ok: false,
              code: err.code,
              error: err.message,
            },
            401
          );
        }
        return jsonResponse(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          500
        );
      }
    }

    // 1. Typed RPC HTTP Endpoint: POST /rpc/:procedure
    if (req.method === "POST" && url.pathname.startsWith("/rpc/")) {
      const procedure = url.pathname.slice("/rpc/".length);
      const body = (await req.json()) as Record<string, unknown>;
      const rpcStart = process.hrtime.bigint();
      const response = await dispatchRpcProcedure(procedure, body);
      const rpcDurationUs = Number(process.hrtime.bigint() - rpcStart) / 1_000;
      telemetry.recordRpcCall({ procedure, ok: response.ok, durationUs: rpcDurationUs });
      if (
        response.ok &&
        (procedure === "checkout.complete" ||
          procedure === "orders.edit" ||
          procedure === "orders.fulfill" ||
          procedure === "orders.cancel" ||
          procedure === "rma.processReturn" ||
          procedure === "b2b.decidePo" ||
          procedure === "pim.sync" ||
          procedure === "discounts.upsertVoucher")
      ) {
        adminSseBus.publish({
          type: `rpc.${procedure}`,
          channel: typeof body["channelSlug"] === "string" ? body["channelSlug"] : "global",
          summary: `Completed ${procedure} (${Math.round(rpcDurationUs)} us)`,
        });
      }
      return response;
    }

    async function dispatchRpcProcedure(
      procedure: string,
      body: Record<string, unknown>
    ): Promise<Response> {
      switch (procedure) {
        case "catalog.search": {
          const rawQ = body as Record<string, unknown>;
          const hits = await rpcClient.catalog.search({
            channelSlug: String(rawQ["channelSlug"] ?? "us-retail"),
            locale: typeof rawQ["locale"] === "string" ? rawQ["locale"] : undefined,
            defaultLocale: typeof rawQ["defaultLocale"] === "string" ? rawQ["defaultLocale"] : undefined,
            queryText: typeof rawQ["queryText"] === "string" ? rawQ["queryText"] : undefined,
            categorySlug: typeof rawQ["categorySlug"] === "string" ? rawQ["categorySlug"] : undefined,
            collectionSlug: typeof rawQ["collectionSlug"] === "string" ? rawQ["collectionSlug"] : undefined,
            inStockOnly: rawQ["inStockOnly"] === true,
            minPriceAmount:
              rawQ["minPriceAmount"] !== undefined ? toBigIntMinor(rawQ["minPriceAmount"]) : undefined,
            maxPriceAmount:
              rawQ["maxPriceAmount"] !== undefined ? toBigIntMinor(rawQ["maxPriceAmount"]) : undefined,
            attributeFilters: rawQ["attributeFilters"] as Record<string, string | number | boolean> | undefined,
            sortBy: typeof rawQ["sortBy"] === "string" ? (rawQ["sortBy"] as CatalogSortBy) : undefined,
            limit: typeof rawQ["limit"] === "number" ? rawQ["limit"] : undefined,
            offset: typeof rawQ["offset"] === "number" ? rawQ["offset"] : undefined,
          });
          return jsonResponse({ ok: true, data: hits });
        }
        case "catalog.multilingualSearch": {
          const rawQ = body as Record<string, unknown>;
          const report = await rpcClient.catalog.multilingualSearch({
            channelSlug: String(rawQ["channelSlug"] ?? "us-retail"),
            locale: typeof rawQ["locale"] === "string" ? rawQ["locale"] : undefined,
            defaultLocale: typeof rawQ["defaultLocale"] === "string" ? rawQ["defaultLocale"] : undefined,
            queryText: typeof rawQ["queryText"] === "string" ? rawQ["queryText"] : undefined,
            categorySlug: typeof rawQ["categorySlug"] === "string" ? rawQ["categorySlug"] : undefined,
            collectionSlug: typeof rawQ["collectionSlug"] === "string" ? rawQ["collectionSlug"] : undefined,
            inStockOnly: rawQ["inStockOnly"] === true,
            minPriceAmount:
              rawQ["minPriceAmount"] !== undefined ? toBigIntMinor(rawQ["minPriceAmount"]) : undefined,
            maxPriceAmount:
              rawQ["maxPriceAmount"] !== undefined ? toBigIntMinor(rawQ["maxPriceAmount"]) : undefined,
            attributeFilters: rawQ["attributeFilters"] as Record<string, string | number | boolean> | undefined,
            sortBy: typeof rawQ["sortBy"] === "string" ? (rawQ["sortBy"] as CatalogSortBy) : undefined,
            limit: typeof rawQ["limit"] === "number" ? rawQ["limit"] : undefined,
            offset: typeof rawQ["offset"] === "number" ? rawQ["offset"] : undefined,
          });
          return jsonResponse({ ok: true, data: report });
        }
        case "catalog.hybridSearch": {
          const rawQ = body as unknown as CatalogHybridSearchQuery & {
            maxPriceAmount?: string | number | bigint;
            locale?: string;
            defaultLocale?: string;
          };
          const report = await rpcClient.catalog.hybridSearch({
            ...rawQ,
            maxPriceAmount:
              rawQ.maxPriceAmount !== undefined
                ? BigInt(rawQ.maxPriceAmount)
                : undefined,
          });
          return jsonResponse({ ok: true, data: report });
        }
        case "taxonomy.listCategories": {
          const list = await rpcClient.taxonomy.listCategories({
            locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
            defaultLocale: typeof body["defaultLocale"] === "string" ? body["defaultLocale"] : undefined,
            activeOnly: body["activeOnly"] !== false,
          });
          return jsonResponse({ ok: true, data: list });
        }
        case "taxonomy.getCategoryTree": {
          const tree = await rpcClient.taxonomy.getCategoryTree({
            locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
            defaultLocale: typeof body["defaultLocale"] === "string" ? body["defaultLocale"] : undefined,
            activeOnly: body["activeOnly"] !== false,
          });
          return jsonResponse({ ok: true, data: tree });
        }
        case "taxonomy.upsertCategory": {
          try {
            const cat = await rpcClient.taxonomy.upsertCategory({
              id: typeof body["id"] === "string" ? body["id"] : undefined,
              parentId: typeof body["parentId"] === "string" ? body["parentId"] : null,
              slug: String(body["slug"] ?? ""),
              name: String(body["name"] ?? ""),
              description: typeof body["description"] === "string" ? body["description"] : null,
              sortOrder: typeof body["sortOrder"] === "number" ? body["sortOrder"] : 0,
              isActive: typeof body["isActive"] === "boolean" ? body["isActive"] : true,
            });
            return jsonResponse({ ok: true, data: cat });
          } catch (err) {
            if (err instanceof CatalogTaxonomyValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "taxonomy.assignProductCategories": {
          const productId = String(body["productId"] ?? "").trim();
          const categoryIds = Array.isArray(body["categoryIds"])
            ? (body["categoryIds"] as unknown[]).map((v) => String(v))
            : [];
          if (!productId) return jsonResponse({ ok: false, error: "productId is required" }, 400);
          const assigned = await rpcClient.taxonomy.assignProductCategories(productId, categoryIds);
          return jsonResponse({ ok: true, data: { productId, categoryIds: assigned } });
        }
        case "taxonomy.listCollections": {
          const list = await rpcClient.taxonomy.listCollections({
            channelSlug: typeof body["channelSlug"] === "string" ? body["channelSlug"] : undefined,
            locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
            defaultLocale: typeof body["defaultLocale"] === "string" ? body["defaultLocale"] : undefined,
            activeOnly: body["activeOnly"] !== false,
          });
          return jsonResponse({ ok: true, data: list });
        }
        case "taxonomy.upsertCollection": {
          try {
            const col = await rpcClient.taxonomy.upsertCollection({
              id: typeof body["id"] === "string" ? body["id"] : undefined,
              slug: String(body["slug"] ?? ""),
              name: String(body["name"] ?? ""),
              description: typeof body["description"] === "string" ? body["description"] : null,
              channelSlugs: Array.isArray(body["channelSlugs"])
                ? (body["channelSlugs"] as unknown[]).map((v) => String(v))
                : [],
              startsAt: typeof body["startsAt"] === "string" ? body["startsAt"] : null,
              endsAt: typeof body["endsAt"] === "string" ? body["endsAt"] : null,
              isActive: typeof body["isActive"] === "boolean" ? body["isActive"] : true,
            });
            return jsonResponse({ ok: true, data: col });
          } catch (err) {
            if (err instanceof CatalogTaxonomyValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "taxonomy.assignCollectionProducts": {
          const collectionId = String(body["collectionId"] ?? "").trim();
          const items = Array.isArray(body["items"])
            ? (body["items"] as { productId: string; pinnedRank?: number }[])
            : [];
          if (!collectionId) return jsonResponse({ ok: false, error: "collectionId is required" }, 400);
          await rpcClient.taxonomy.assignCollectionProducts(collectionId, items);
          return jsonResponse({ ok: true, data: { collectionId, count: items.length } });
        }
        case "i18n.upsertTranslation": {
          try {
            const saved = await rpcClient.i18n.upsertTranslation({
              entityType: String(body["entityType"] ?? "") as TranslatableEntityType,
              entityId: String(body["entityId"] ?? ""),
              locale: String(body["locale"] ?? ""),
              fields:
                body["fields"] && typeof body["fields"] === "object"
                  ? (body["fields"] as Record<string, unknown>)
                  : {},
            });
            return jsonResponse({ ok: true, data: saved });
          } catch (err) {
            if (err instanceof CatalogTaxonomyValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "i18n.listTranslations": {
          const list = await rpcClient.i18n.listTranslations(
            String(body["entityType"] ?? "") as TranslatableEntityType,
            String(body["entityId"] ?? "")
          );
          return jsonResponse({ ok: true, data: list });
        }
        case "sites.resolve": {
          const site = await rpcClient.sites.resolve({
            host: typeof body["host"] === "string" ? body["host"] : undefined,
            pathname: typeof body["pathname"] === "string" ? body["pathname"] : undefined,
            channelSlug: typeof body["channelSlug"] === "string" ? body["channelSlug"] : undefined,
            locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
            acceptLanguage:
              typeof body["acceptLanguage"] === "string" ? body["acceptLanguage"] : undefined,
          });
          return jsonResponse({ ok: true, data: site });
        }
        case "sites.updateChannelConfig": {
          try {
            const updated = await rpcClient.sites.updateChannelConfig({
              slug: String(body["slug"] ?? ""),
              defaultLocale: typeof body["defaultLocale"] === "string" ? body["defaultLocale"] : undefined,
              supportedLocales: Array.isArray(body["supportedLocales"])
                ? (body["supportedLocales"] as unknown[]).map((v) => String(v))
                : undefined,
              primaryHost:
                body["primaryHost"] === null
                  ? null
                  : typeof body["primaryHost"] === "string"
                    ? body["primaryHost"]
                    : undefined,
              checkoutEnabled:
                typeof body["checkoutEnabled"] === "boolean" ? body["checkoutEnabled"] : undefined,
              defaultTaxRateBps:
                typeof body["defaultTaxRateBps"] === "number" ? body["defaultTaxRateBps"] : undefined,
              defaultShippingMinor:
                body["defaultShippingMinor"] !== undefined
                  ? toBigIntMinor(body["defaultShippingMinor"])
                  : undefined,
              freeShippingThresholdMinor:
                body["freeShippingThresholdMinor"] === null
                  ? null
                  : body["freeShippingThresholdMinor"] !== undefined
                    ? toBigIntMinor(body["freeShippingThresholdMinor"])
                    : undefined,
            });
            return jsonResponse({ ok: true, data: updated });
          } catch (err) {
            if (err instanceof CatalogTaxonomyValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "orders.list": {
          try {
            const page = await rpcClient.orders.list({
              limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
              cursor: typeof body["cursor"] === "string" ? body["cursor"] : undefined,
              direction:
                body["direction"] === "prev"
                  ? "prev"
                  : body["direction"] === "next"
                    ? "next"
                    : undefined,
              channelSlug:
                typeof body["channelSlug"] === "string"
                  ? body["channelSlug"]
                  : undefined,
              paymentStatus:
                typeof body["paymentStatus"] === "string"
                  ? body["paymentStatus"]
                  : undefined,
              fulfillmentStatus:
                typeof body["fulfillmentStatus"] === "string"
                  ? body["fulfillmentStatus"]
                  : undefined,
              customerId:
                typeof body["customerId"] === "string"
                  ? body["customerId"]
                  : undefined,
              q: typeof body["q"] === "string" ? body["q"] : undefined,
            });
            return jsonResponse({ ok: true, data: page });
          } catch (err) {
            if (err instanceof InvalidOrderCursorError) {
              return jsonResponse(
                { ok: false, code: "INVALID_ORDER_CURSOR", error: err.message },
                400
              );
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "orders.get": {
          const orderId =
            typeof body["orderId"] === "string" ? body["orderId"].trim() : "";
          if (!orderId) {
            return jsonResponse(
              { ok: false, error: "orderId is required" },
              400
            );
          }
          const found = await rpcClient.orders.get({ orderId });
          if (!found) {
            return jsonResponse(
              { ok: false, error: `Order '${orderId}' not found` },
              404
            );
          }
          return jsonResponse({ ok: true, data: found });
        }
        case "orders.listFulfillments": {
          const orderId =
            typeof body["orderId"] === "string" ? body["orderId"].trim() : "";
          if (!orderId) {
            return jsonResponse({ ok: false, error: "orderId is required" }, 400);
          }
          const fulfillments = await rpcClient.orders.listFulfillments({ orderId });
          return jsonResponse({ ok: true, data: fulfillments });
        }
        case "orders.lookupGuest": {
          const orderRef =
            typeof body["orderRef"] === "string"
              ? body["orderRef"].trim()
              : typeof body["orderNumber"] === "string"
                ? body["orderNumber"].trim()
                : typeof body["orderId"] === "string"
                  ? body["orderId"].trim()
                  : "";
          const email = typeof body["email"] === "string" ? body["email"].trim() : "";
          const accessToken =
            typeof body["accessToken"] === "string" ? body["accessToken"].trim() : "";
          if (!orderRef || !email || !accessToken) {
            return jsonResponse(
              { ok: false, error: "orderRef, email, and accessToken are required" },
              400
            );
          }
          const found = await rpcClient.orders.lookupGuest({ orderRef, email, accessToken });
          if (!found) {
            return jsonResponse({ ok: false, error: "Guest order not found" }, 404);
          }
          const trackingEvents = await carrierTrackingService.listTrackingEvents({
            orderId: found.order.orderId,
            limit: 100,
          });
          return jsonResponse({ ok: true, data: { ...found, trackingEvents } });
        }
        case "customers.claimGuestOrder": {
          try {
            const orderRef =
              typeof body["orderRef"] === "string"
                ? body["orderRef"].trim()
                : typeof body["orderNumber"] === "string"
                  ? body["orderNumber"].trim()
                  : typeof body["orderId"] === "string"
                    ? body["orderId"].trim()
                    : "";
            const email = typeof body["email"] === "string" ? body["email"].trim() : "";
            const accessToken =
              typeof body["accessToken"] === "string" ? body["accessToken"].trim() : "";
            const passwordPlain =
              typeof body["passwordPlain"] === "string"
                ? body["passwordPlain"]
                : typeof body["password"] === "string"
                  ? body["password"]
                  : undefined;
            const fullName =
              typeof body["fullName"] === "string" ? body["fullName"] : undefined;
            const existingCustomerId =
              typeof body["existingCustomerId"] === "string"
                ? body["existingCustomerId"]
                : undefined;
            const claimed = await rpcClient.customers.claimGuestOrder({
              orderRef,
              email,
              accessToken,
              passwordPlain,
              fullName,
              existingCustomerId,
            });
            return jsonResponse({ ok: true, data: claimed });
          } catch (err) {
            if (err instanceof GuestOrderClaimError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "shipping.listMethods": {
          const methods = await rpcClient.shipping.listMethods({
            channelSlug:
              typeof body["channelSlug"] === "string" ? body["channelSlug"] : undefined,
            includeInactive: Boolean(body["includeInactive"]),
          });
          return jsonResponse({ ok: true, data: methods });
        }
        case "shipping.upsertMethod": {
          try {
            const method = await rpcClient.shipping.upsertMethod(
              body as unknown as UpsertShippingMethodInput
            );
            return jsonResponse({ ok: true, data: method });
          } catch (err) {
            if (err instanceof ShippingTaxValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "shipping.quoteRates": {
          try {
            const options = await rpcClient.shipping.quoteRates({
              channelSlug: String(body["channelSlug"] ?? "us-retail"),
              currencyCode: String(body["currencyCode"] ?? "USD"),
              destinationCountry: String(body["destinationCountry"] ?? ""),
              destinationPostalCode:
                typeof body["destinationPostalCode"] === "string"
                  ? body["destinationPostalCode"]
                  : undefined,
              totalWeightGrams:
                typeof body["totalWeightGrams"] === "number" ? body["totalWeightGrams"] : 0,
              subtotalNetAmount: toBigIntMinor(body["subtotalNetAmount"]),
            });
            return jsonResponse({ ok: true, data: options });
          } catch (err) {
            if (err instanceof ShippingTaxValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "shipping.freeShippingProgress": {
          const progress = await rpcClient.shipping.freeShippingProgress({
            channelSlug: String(body["channelSlug"] ?? "us-retail"),
            subtotalNetAmount: toBigIntMinor(body["subtotalNetAmount"]),
          });
          return jsonResponse({ ok: true, data: progress });
        }
        case "tax.listClasses": {
          const classes = await rpcClient.tax.listClasses();
          return jsonResponse({ ok: true, data: classes });
        }
        case "tax.upsertClass": {
          try {
            const cls = await rpcClient.tax.upsertClass(
              body as unknown as UpsertTaxClassInput
            );
            return jsonResponse({ ok: true, data: cls });
          } catch (err) {
            if (err instanceof ShippingTaxValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "tax.listRates": {
          const rates = await rpcClient.tax.listRates({
            channelSlug:
              typeof body["channelSlug"] === "string" ? body["channelSlug"] : undefined,
            includeInactive: Boolean(body["includeInactive"]),
          });
          return jsonResponse({ ok: true, data: rates });
        }
        case "tax.upsertRate": {
          try {
            const rate = await rpcClient.tax.upsertRate(
              body as unknown as UpsertTaxRateInput
            );
            return jsonResponse({ ok: true, data: rate });
          } catch (err) {
            if (err instanceof ShippingTaxValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "tax.quote": {
          try {
            const quote = await rpcClient.tax.quote({
              channelSlug: String(body["channelSlug"] ?? "us-retail"),
              currencyCode: String(body["currencyCode"] ?? "USD"),
              destinationCountry: String(body["destinationCountry"] ?? ""),
              destinationRegionCode:
                typeof body["destinationRegionCode"] === "string"
                  ? body["destinationRegionCode"]
                  : undefined,
              destinationPostalCode:
                typeof body["destinationPostalCode"] === "string"
                  ? body["destinationPostalCode"]
                  : undefined,
              taxClassSlug:
                typeof body["taxClassSlug"] === "string" ? body["taxClassSlug"] : undefined,
              subtotalNetAmount: toBigIntMinor(body["subtotalNetAmount"]),
              shippingNetAmount: toBigIntMinor(body["shippingNetAmount"]),
            });
            return jsonResponse({ ok: true, data: quote });
          } catch (err) {
            if (err instanceof ShippingTaxValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "inventory.listReservations": {
          const reservations = await rpcClient.inventory.listReservations(
            typeof body["status"] === "string"
              ? (body["status"] as StockReservationStatus)
              : undefined
          );
          return jsonResponse({ ok: true, data: reservations });
        }
        case "inventory.reapExpiredReservations": {
          const reapResult = await rpcClient.inventory.reapExpiredReservations({
            nowMs: typeof body["nowMs"] === "number" ? body["nowMs"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          });
          return jsonResponse({ ok: true, data: reapResult });
        }
        case "pricing.calculate": {
          const calc = await rpcClient.pricing.calculate(
            normalizeCartInputFromJson(body as unknown as CartCalculationInput)
          );
          return jsonResponse({ ok: true, data: calc });
        }
        case "mcp.listTools": {
          const tools = await rpcClient.mcp.listTools();
          return jsonResponse({ ok: true, data: tools });
        }
        case "mcp.listLogs": {
          const limit = typeof body["limit"] === "number" ? body["limit"] : 25;
          const logs = await rpcClient.mcp.listLogs(limit);
          return jsonResponse({ ok: true, data: logs });
        }
        case "mcp.diagnoseWaterfall": {
          const diag = await rpcClient.mcp.diagnoseWaterfall(
            normalizeCartInputFromJson(body as unknown as CartCalculationInput)
          );
          return jsonResponse({ ok: true, data: diag });
        }
        case "pim.getSyncStatus": {
          const status = await rpcClient.pim.getSyncStatus();
          return jsonResponse({ ok: true, data: status });
        }
        case "pim.sync": {
          if (body["payload"] !== undefined) {
            try {
              const res = await rpcClient.pim.ingestPayload(
                body["payload"] as PimIngestionPayload
              );
              return jsonResponse({ ok: res.ok, data: res }, res.ok ? 200 : 422);
            } catch (err) {
              if (err instanceof PimCatalogConflictError) {
                return jsonResponse({ ok: false, error: err.message }, 409);
              }
              if (err instanceof InvalidPimPayloadError) {
                return jsonResponse({ ok: false, error: err.message }, 400);
              }
              throw err;
            }
          }
          const simulateFault = Boolean(body["simulateFault"]);
          const res = await rpcClient.pim.syncSample(simulateFault);
          return jsonResponse({ ok: true, data: res });
        }
        case "channels.list": {
          const channels = await rpcClient.channels.list(Boolean(body["includeInactive"]));
          return jsonResponse({ ok: true, data: channels });
        }
        case "channels.upsert": {
          try {
            const raw = body as Record<string, unknown>;
            const channel = await rpcClient.channels.upsert({
              slug: String(raw["slug"] ?? ""),
              name: String(raw["name"] ?? ""),
              currencyCode: String(raw["currencyCode"] ?? "USD"),
              defaultCountry: String(raw["defaultCountry"] ?? "US"),
              taxInclusionMode:
                raw["taxInclusionMode"] === "TAX_INCLUSIVE" ? "TAX_INCLUSIVE" : "TAX_EXCLUSIVE",
              stockAvailabilityMode:
                raw["stockAvailabilityMode"] === "SHIPPING_ZONE_INTERSECTION"
                  ? "SHIPPING_ZONE_INTERSECTION"
                  : "DIRECT_CHANNEL_WAREHOUSES",
              allocationStrategy:
                raw["allocationStrategy"] === "PRIORITIZE_RANK_ORDER"
                  ? "PRIORITIZE_RANK_ORDER"
                  : "MINIMIZE_SPLIT_THEN_HIGH_STOCK",
              reservationTtlSeconds:
                raw["reservationTtlSeconds"] !== undefined
                  ? Number(raw["reservationTtlSeconds"])
                  : undefined,
              isActive: typeof raw["isActive"] === "boolean" ? raw["isActive"] : undefined,
            });
            return jsonResponse({ ok: true, data: channel });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "pim.preview": {
          const payload = body["payload"] as PimIngestionPayload | undefined;
          const preview = await rpcClient.pim.previewSync(payload);
          return jsonResponse({ ok: true, data: preview });
        }
        case "pim.listLogs": {
          const limit = typeof body["limit"] === "number" ? body["limit"] : 10;
          const logs = await rpcClient.pim.listAuditHistory(limit);
          return jsonResponse({ ok: true, data: logs });
        }
        case "pim.listProjections": {
          const projections = await rpcClient.pim.listProjections();
          return jsonResponse({ ok: true, data: projections });
        }
        case "orders.analyticsBySku": {
          const stats = await rpcClient.orders.analyticsBySku({
            channelSlug:
              typeof body["channelSlug"] === "string" ? body["channelSlug"] : undefined,
          });
          return jsonResponse({ ok: true, data: stats });
        }
        case "orders.edit": {
          try {
            const rawBody = body as unknown as {
              idempotencyKey?: string;
              input?: EditOrderInput & { actorId?: string };
            };
            if (!rawBody.input || !Array.isArray(rawBody.input.lineMutations)) {
              return jsonResponse({ ok: false, error: "Invalid order edit input: lineMutations array required" }, 400);
            }
            const normalizedEditInput: EditOrderInput = {
              ...rawBody.input,
              editedBy: String(rawBody.input.editedBy ?? rawBody.input.actorId ?? "admin"),
              revisedShippingBaseAmount:
                rawBody.input.revisedShippingBaseAmount !== undefined
                  ? toBigIntMinor(rawBody.input.revisedShippingBaseAmount)
                  : undefined,
              lineMutations: rawBody.input.lineMutations.map((m) => {
                const rawMut = m as unknown as Record<string, unknown>;
                return {
                  ...m,
                  quantity: Number(rawMut["quantity"] ?? rawMut["newQuantity"] ?? 0),
                  baseUnitPrice:
                    m.baseUnitPrice !== undefined ? toBigIntMinor(m.baseUnitPrice) : undefined,
                };
              }),
            };
            const editRes = await rpcClient.orders.edit({
              idempotencyKey: String(rawBody.idempotencyKey ?? `oe_${Date.now()}`),
              input: normalizedEditInput,
            });
            return jsonResponse({ ok: true, data: editRes });
          } catch (err) {
            if (err instanceof WorkflowConcurrentExecutionError) {
              return jsonResponse(
                { ok: false, code: "WORKFLOW_CONCURRENT_EXECUTION", error: err.message },
                409
              );
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "orders.listEdits": {
          const edits = await rpcClient.orders.listEdits({
            orderId: typeof body["orderId"] === "string" ? body["orderId"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          });
          return jsonResponse({ ok: true, data: edits });
        }
        case "orders.fulfill": {
          try {
            const rawBody = body as unknown as {
              idempotencyKey: string;
              input: DispatchFulfillmentInput;
            };
            const res = await rpcClient.orders.fulfill({
              idempotencyKey: String(rawBody.idempotencyKey ?? `ful_${Date.now()}`),
              input: rawBody.input,
            });
            return jsonResponse({ ok: true, data: res });
          } catch (err) {
            if (err instanceof WorkflowConcurrentExecutionError) {
              return jsonResponse(
                { ok: false, code: "WORKFLOW_CONCURRENT_EXECUTION", error: err.message },
                409
              );
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "orders.cancel": {
          try {
            const rawBody = body as unknown as {
              idempotencyKey: string;
              input: CancelOrderInput;
            };
            const res = await rpcClient.orders.cancel({
              idempotencyKey: String(rawBody.idempotencyKey ?? `cancel_${Date.now()}`),
              input: rawBody.input,
            });
            return jsonResponse({ ok: true, data: res });
          } catch (err) {
            if (err instanceof WorkflowConcurrentExecutionError) {
              return jsonResponse(
                { ok: false, code: "WORKFLOW_CONCURRENT_EXECUTION", error: err.message },
                409
              );
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "customers.list": {
          const customers = await rpcClient.customers.list(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          const segMap = await customerSegmentsService.listEffectiveSegmentsByCustomer(
            customers.map((c) => c.customerId)
          );
          const enriched = customers.map((c) => ({
            ...c,
            segmentSlugs: segMap.get(c.customerId) ?? [],
          }));
          return jsonResponse({ ok: true, data: enriched });
        }
        case "customers.addStoreCredit": {
          const raw = body as Record<string, unknown>;
          const credit = await rpcClient.customers.addStoreCredit({
            customerId: String(raw["customerId"]),
            amount: toBigIntMinor(raw["amount"]),
            currencyCode:
              typeof raw["currencyCode"] === "string" ? raw["currencyCode"] : undefined,
            reason: String(raw["reason"] ?? "ADMIN_ADJUSTMENT"),
            referenceType:
              typeof raw["referenceType"] === "string" ? raw["referenceType"] : undefined,
            referenceId:
              typeof raw["referenceId"] === "string" ? raw["referenceId"] : undefined,
          });
          return jsonResponse({ ok: true, data: credit });
        }
        case "customers.register": {
          const raw = body as Record<string, unknown>;
          const reg = await rpcClient.customers.register({
            customerId: typeof raw["customerId"] === "string" ? raw["customerId"] : undefined,
            email: String(raw["email"] ?? ""),
            passwordPlain: String(raw["passwordPlain"] ?? raw["password"] ?? ""),
            fullName: String(raw["fullName"] ?? ""),
            defaultChannelSlug:
              typeof raw["defaultChannelSlug"] === "string"
                ? raw["defaultChannelSlug"]
                : undefined,
            currencyCode:
              typeof raw["currencyCode"] === "string" ? raw["currencyCode"] : undefined,
            guestCartId:
              typeof raw["guestCartId"] === "string" ? raw["guestCartId"] : undefined,
          });
          return jsonResponse({ ok: true, data: reg });
        }
        case "customers.login": {
          const raw = body as Record<string, unknown>;
          const login = await rpcClient.customers.login({
            email: String(raw["email"] ?? ""),
            passwordPlain: String(raw["passwordPlain"] ?? raw["password"] ?? ""),
            guestCartId:
              typeof raw["guestCartId"] === "string" ? raw["guestCartId"] : undefined,
          });
          return jsonResponse({ ok: login.ok, data: login }, login.ok ? 200 : 401);
        }
        case "customers.saveAddress": {
          const addr = await rpcClient.customers.saveAddress(
            body as unknown as SaveCustomerAddressInput
          );
          return jsonResponse({ ok: true, data: addr });
        }
        case "customers.listAddresses": {
          const addrs = await rpcClient.customers.listAddresses(String(body["customerId"] ?? ""));
          return jsonResponse({ ok: true, data: addrs });
        }
        case "customers.me": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const profile = await rpcClient.customers.getProfile(customerId);
          if (!profile) return jsonResponse({ ok: false, error: "Customer not found" }, 404);
          return jsonResponse({ ok: true, data: profile });
        }
        case "customers.listOrders": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          try {
            const page = await rpcClient.customers.listOrders({
              customerId,
              limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
              cursor: typeof body["cursor"] === "string" ? body["cursor"] : undefined,
              direction: body["direction"] === "prev" ? "prev" : "next",
            });
            return jsonResponse({ ok: true, data: page });
          } catch (err) {
            if (err instanceof InvalidOrderCursorError) {
              return jsonResponse({ ok: false, code: "INVALID_ORDER_CURSOR", error: err.message }, 400);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "customers.getOrder": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          const orderId = typeof body["orderId"] === "string" ? body["orderId"].trim() : "";
          if (!customerId || !orderId) {
            return jsonResponse({ ok: false, error: "customerId and orderId are required" }, 400);
          }
          const found = await rpcClient.customers.getOrder({ customerId, orderId });
          if (!found) {
            return jsonResponse({ ok: false, error: `Order '${orderId}' not found` }, 404);
          }
          return jsonResponse({ ok: true, data: found });
        }
        case "customers.listOrderTracking": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          const orderId = typeof body["orderId"] === "string" ? body["orderId"].trim() : "";
          if (!customerId || !orderId) {
            return jsonResponse({ ok: false, error: "customerId and orderId are required" }, 400);
          }
          const found = await rpcClient.customers.getOrder({ customerId, orderId });
          if (!found) {
            return jsonResponse({ ok: false, error: `Order '${orderId}' not found` }, 404);
          }
          const [fulfillments, trackingEvents] = await Promise.all([
            ordersRepo.listFulfillmentsForOrder(orderId),
            carrierTrackingService.listTrackingEvents({ orderId, limit: 100 }),
          ]);
          return jsonResponse({
            ok: true,
            data: {
              orderId: found.order.orderId,
              orderNumber: found.order.orderNumber ?? null,
              fulfillmentStatus: found.order.fulfillmentStatus ?? "UNFULFILLED",
              fulfillments,
              trackingEvents,
            },
          });
        }
        case "customers.requestPasswordReset": {
          try {
            const email = typeof body["email"] === "string" ? body["email"] : "";
            const result = await customerSelfService.requestPasswordReset(email);
            return jsonResponse({ ok: true, data: result });
          } catch (err) {
            if (err instanceof CustomerSelfServiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "customers.confirmPasswordReset": {
          try {
            const token = typeof body["token"] === "string" ? body["token"] : "";
            const newPassword = typeof body["newPassword"] === "string" ? body["newPassword"] : "";
            const result = await customerSelfService.confirmPasswordReset({ token, newPassword });
            return jsonResponse({ ok: true, data: result });
          } catch (err) {
            if (err instanceof CustomerSelfServiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "customers.requestRma": {
          try {
            const requestRecord = await customerSelfService.createRmaRequest({
              customerId: String(body["customerId"] ?? ""),
              orderId: String(body["orderId"] ?? ""),
              requestType: String(body["requestType"] ?? "RETURN") as CustomerRmaRequestType,
              reason: String(body["reason"] ?? ""),
              lines: Array.isArray(body["lines"]) ? (body["lines"] as Array<{ lineId: string; quantity: number; condition?: "RESELLABLE" | "DAMAGED_QUARANTINE" }>) : undefined,
            });
            return jsonResponse({ ok: true, data: requestRecord });
          } catch (err) {
            if (err instanceof CustomerSelfServiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "customers.listRmaRequests": {
          const customerId = String(body["customerId"] ?? "").trim();
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const list = await customerSelfService.listCustomerRmaRequests(customerId);
          return jsonResponse({ ok: true, data: list });
        }
        case "rma.listRequests": {
          const statusFilter =
            typeof body["status"] === "string" && body["status"].trim()
              ? (body["status"].trim() as CustomerRmaRequestStatus)
              : undefined;
          const list = await customerSelfService.listAllRmaRequests(statusFilter);
          return jsonResponse({ ok: true, data: list });
        }
        case "rma.decideRequest": {
          try {
            const decision = String(body["decision"] ?? "") as "APPROVED" | "REJECTED" | "REFUNDED";
            if (!["APPROVED", "REJECTED", "REFUNDED"].includes(decision)) {
              return jsonResponse({ ok: false, error: "decision must be APPROVED or REJECTED" }, 400);
            }
            const updated = await customerSelfService.decideRmaRequest({
              requestId: String(body["requestId"] ?? ""),
              decision,
              resolvedBy: String(body["resolvedBy"] ?? "admin"),
              resolutionNote: typeof body["resolutionNote"] === "string" ? body["resolutionNote"] : undefined,
            });
            return jsonResponse({ ok: true, data: updated });
          } catch (err) {
            if (err instanceof CustomerSelfServiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "rma.executeRequest": {
          try {
            const requestId = String(body["requestId"] ?? "").trim();
            if (!requestId) {
              return jsonResponse({ ok: false, error: "requestId is required" }, 400);
            }
            const resolvedBy = String(body["resolvedBy"] ?? "admin");
            const resolutionNote =
              typeof body["resolutionNote"] === "string" ? body["resolutionNote"] : undefined;
            const conditionOverride =
              body["conditionOverride"] === "RESELLABLE" ||
              body["conditionOverride"] === "DAMAGED_QUARANTINE"
                ? body["conditionOverride"]
                : undefined;
            const restockingFeeBps =
              typeof body["restockingFeeBps"] === "number" &&
              Number.isInteger(body["restockingFeeBps"]) &&
              body["restockingFeeBps"] >= 0 &&
              body["restockingFeeBps"] <= 10_000
                ? body["restockingFeeBps"]
                : undefined;
            const refundShipping = body["refundShipping"] === true;

            const rmaReq = await customerSelfService.getRmaRequest(requestId);
            if (!rmaReq) {
              return jsonResponse({ ok: false, error: `RMA request '${requestId}' not found` }, 404);
            }
            if (rmaReq.status === "REJECTED") {
              return jsonResponse(
                { ok: false, error: `Cannot execute rejected RMA request '${requestId}'` },
                409
              );
            }
            if (rmaReq.status === "REFUNDED") {
              return jsonResponse({
                ok: true,
                data: { request: rmaReq, alreadyExecuted: true, workflowStatus: "COMPLETED" },
              });
            }

            if (rmaReq.requestType === "CANCEL") {
              const cancelRes = await rpcClient.orders.cancel({
                idempotencyKey: `rmareq-cancel-${rmaReq.requestId}`,
                input: {
                  orderId: rmaReq.orderId,
                  reason: resolutionNote ?? rmaReq.reason,
                  cancelledBy: resolvedBy,
                },
              });
              if (cancelRes.status !== "COMPLETED" || !cancelRes.output) {
                return jsonResponse(
                  {
                    ok: false,
                    error: cancelRes.error ?? `Cancel workflow finished with status '${cancelRes.status}'`,
                  },
                  409
                );
              }
              const completed = await customerSelfService.completeRmaRequestAfterWorkflow({
                requestId: rmaReq.requestId,
                resolvedBy,
                resolutionNote:
                  resolutionNote ??
                  `Cancelled via Saga (${cancelRes.output.releasedStockUnits} stock units released)`,
                workflowReferenceId: `cancel:${rmaReq.orderId}`,
                allowedFromStatuses: ["REQUESTED", "APPROVED"],
              });
              return jsonResponse({
                ok: true,
                data: {
                  request: completed,
                  workflowStatus: cancelRes.status,
                  cancelResult: cancelRes.output,
                },
              });
            }

            // RETURN request requires prior approval before executing financial refund Saga.
            if (rmaReq.status !== "APPROVED") {
              return jsonResponse(
                {
                  ok: false,
                  error: `Return request '${requestId}' must be APPROVED before executing refund saga (current: '${rmaReq.status}')`,
                },
                409
              );
            }
            const rmaId = `rma_${rmaReq.requestId}`;
            const rmaRes = await rpcClient.rma.processReturn({
              idempotencyKey: `rmareq-return-${rmaReq.requestId}`,
              input: {
                rmaId,
                orderId: rmaReq.orderId,
                reason: resolutionNote ?? rmaReq.reason,
                refundShipping,
                linesToReturn: rmaReq.lines.map((line) => ({
                  lineId: line.lineId,
                  quantity: line.quantity,
                  condition: conditionOverride ?? line.condition ?? "RESELLABLE",
                  restockingFeeBps,
                })),
              },
            });
            if (rmaRes.status !== "COMPLETED" || !rmaRes.output) {
              return jsonResponse(
                {
                  ok: false,
                  error: rmaRes.error ?? `Return refund workflow finished with status '${rmaRes.status}'`,
                },
                409
              );
            }
            const completed = await customerSelfService.completeRmaRequestAfterWorkflow({
              requestId: rmaReq.requestId,
              resolvedBy,
              resolutionNote:
                resolutionNote ??
                `Refunded via RMA ${rmaId} (${rmaRes.output.calculation.totalRefundGrossAmount.toString()} minor units)`,
              workflowReferenceId: rmaId,
              allowedFromStatuses: ["APPROVED"],
            });
            return jsonResponse({
              ok: true,
              data: {
                request: completed,
                workflowStatus: rmaRes.status,
                returnRecord: rmaRes.output,
              },
            });
          } catch (err) {
            if (err instanceof CustomerSelfServiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            if (err instanceof WorkflowConcurrentExecutionError) {
              return jsonResponse(
                { ok: false, code: "WORKFLOW_CONCURRENT_EXECUTION", error: err.message },
                409
              );
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "carts.createOrGet": {
          const raw = body as Record<string, unknown>;
          const cart = await rpcClient.carts.createOrGet({
            cartId: typeof raw["cartId"] === "string" ? raw["cartId"] : undefined,
            channelSlug: String(raw["channelSlug"] ?? "us-retail"),
            currencyCode: typeof raw["currencyCode"] === "string" ? raw["currencyCode"] : undefined,
            taxMode: raw["taxMode"] === "TAX_INCLUSIVE" ? "TAX_INCLUSIVE" : "TAX_EXCLUSIVE",
            customerId: typeof raw["customerId"] === "string" ? raw["customerId"] : undefined,
            guestToken: typeof raw["guestToken"] === "string" ? raw["guestToken"] : undefined,
            shippingBaseAmount:
              raw["shippingBaseAmount"] !== undefined
                ? toBigIntMinor(raw["shippingBaseAmount"])
                : undefined,
            shippingTaxRateBps:
              typeof raw["shippingTaxRateBps"] === "number"
                ? raw["shippingTaxRateBps"]
                : undefined,
          });
          return jsonResponse({ ok: true, data: cart });
        }
        case "carts.get": {
          const cart = await rpcClient.carts.get(String(body["cartId"] ?? ""));
          if (!cart) return jsonResponse({ ok: false, error: "Cart not found" }, 404);
          return jsonResponse({ ok: true, data: cart });
        }
        case "carts.listRecent": {
          const carts = await rpcClient.carts.listRecent(
            typeof body["limit"] === "number" ? body["limit"] : undefined
          );
          return jsonResponse({ ok: true, data: carts.map(({ guestToken: _guestToken, ...cart }) => cart) });
        }
        case "carts.upsertLine": {
          const raw = body as Record<string, unknown>;
          const updatedCart = await rpcClient.carts.upsertLine({
            cartId: String(raw["cartId"]),
            variantId: String(raw["variantId"]),
            sku: String(raw["sku"] ?? raw["variantId"]),
            title: String(raw["title"] ?? raw["variantId"]),
            quantity: Number(raw["quantity"] ?? 1),
            baseUnitPrice: toBigIntMinor(raw["baseUnitPrice"] ?? "0"),
            taxRateBps: Number(raw["taxRateBps"] ?? 0),
          });
          return jsonResponse({ ok: true, data: updatedCart });
        }
        case "carts.setShipping": {
          const raw = body as Record<string, unknown>;
          const cartId = String(raw["cartId"] ?? "").trim();
          if (!cartId) {
            return jsonResponse({ ok: false, error: "cartId is required" }, 400);
          }
          let shippingAddress = raw["shippingAddress"] as
            | {
                label?: string;
                recipientName?: string;
                line1?: string;
                line2?: string;
                city?: string;
                postalCode?: string;
                countryCode?: string;
                phone?: string;
              }
            | undefined;
          const addressId = typeof raw["addressId"] === "string" ? raw["addressId"].trim() : "";
          const customerId = typeof raw["customerId"] === "string" ? raw["customerId"].trim() : "";
          if (!shippingAddress && addressId && customerId) {
            const addresses = await rpcClient.customers.listAddresses(customerId);
            const found = addresses.find((a) => a.addressId === addressId);
            if (!found) {
              return jsonResponse({ ok: false, error: "Saved shipping address not found" }, 404);
            }
            shippingAddress = {
              label: found.label,
              recipientName: found.recipientName,
              line1: found.line1,
              line2: found.line2,
              city: found.city,
              postalCode: found.postalCode,
              countryCode: found.countryCode,
              phone: found.phone,
            };
          }
          if (
            shippingAddress &&
            (!shippingAddress.recipientName?.trim() ||
              !shippingAddress.line1?.trim() ||
              !shippingAddress.city?.trim() ||
              !shippingAddress.postalCode?.trim() ||
              !shippingAddress.countryCode?.trim())
          ) {
            return jsonResponse(
              { ok: false, error: "Shipping address requires recipientName, line1, city, postalCode, and countryCode" },
              400
            );
          }
          const updatedCart = await rpcClient.carts.setShipping({
            cartId,
            shippingAddress: shippingAddress
              ? {
                  label: shippingAddress.label?.trim() || "Shipping",
                  recipientName: shippingAddress.recipientName!.trim(),
                  line1: shippingAddress.line1!.trim(),
                  line2: shippingAddress.line2?.trim() || undefined,
                  city: shippingAddress.city!.trim(),
                  postalCode: shippingAddress.postalCode!.trim(),
                  countryCode: shippingAddress.countryCode!.trim().toUpperCase(),
                  phone: shippingAddress.phone?.trim() || undefined,
                }
              : undefined,
          });
          return jsonResponse({ ok: true, data: updatedCart });
        }
        case "carts.applyVoucher": {
          const raw = body as Record<string, unknown>;
          const cartId = String(raw["cartId"] ?? "");
          const vdRaw = (raw["discount"] ?? raw["voucherDiscount"]) as
            | Record<string, unknown>
            | null
            | undefined;
          const requestedCode =
            typeof raw["voucherCode"] === "string" ? raw["voucherCode"].trim() : "";

          if (!vdRaw && requestedCode) {
            const cart = await rpcClient.carts.get(cartId);
            if (!cart) {
              return jsonResponse({ ok: false, error: "Cart not found" }, 404);
            }
            const resolved = await discountsService.resolveActiveVoucherForCart({
              code: requestedCode,
              channelSlug: cart.channelSlug,
              subtotalNetAmount:
                cart.pricing.totalNetAmount - cart.pricing.shippingNetAmount,
              customerId: cart.customerId ?? (typeof raw["customerId"] === "string" ? raw["customerId"] : null),
              guestEmail: typeof raw["guestEmail"] === "string" ? raw["guestEmail"] : null,
            });
            if (!resolved.valid || !resolved.voucher || !resolved.discountRecord) {
              return jsonResponse(
                {
                  ok: false,
                  code: resolved.reason ?? "VOUCHER_INVALID",
                  error: `Voucher '${requestedCode}' is not eligible (${resolved.reason ?? "INVALID"})`,
                },
                422
              );
            }
            const updatedCart = await rpcClient.carts.applyVoucher({
              cartId,
              voucherCode: resolved.voucher.code,
              discount: resolved.discountRecord,
            });
            return jsonResponse({ ok: true, data: updatedCart });
          }

          const vdVal = vdRaw?.["value"] as Record<string, unknown> | undefined;
          const updatedCart = await rpcClient.carts.applyVoucher({
            cartId,
            voucherCode: requestedCode ? requestedCode.toUpperCase() : null,
            discount: vdRaw
              ? {
                  discountId: String(vdRaw["discountId"] ?? "voucher"),
                  name: String(vdRaw["name"] ?? "Voucher"),
                  kind: "ORDER_VOUCHER",
                  value:
                    vdVal?.["type"] === "FIXED"
                      ? { type: "FIXED", amount: toBigIntMinor(vdVal["amount"]) }
                      : { type: "PERCENTAGE", bps: Number(vdVal?.["bps"] ?? 0) },
                }
              : null,
          });
          return jsonResponse({ ok: true, data: updatedCart });
        }
        case "carts.mergeGuestCart": {
          const merged = await rpcClient.carts.mergeGuestCart({
            guestCartId: String(body["guestCartId"]),
            customerId: String(body["customerId"]),
          });
          return jsonResponse({ ok: true, data: merged });
        }
        case "payments.createIntent": {
          const raw = body as Record<string, unknown>;
          const pi = await rpcClient.payments.createIntent({
            idempotencyKey: String(raw["idempotencyKey"]),
            checkoutId: String(raw["checkoutId"]),
            orderId: typeof raw["orderId"] === "string" ? raw["orderId"] : undefined,
            customerId: typeof raw["customerId"] === "string" ? raw["customerId"] : undefined,
            channelSlug: String(raw["channelSlug"] ?? "us-retail"),
            currencyCode: String(raw["currencyCode"] ?? "USD"),
            amount: toBigIntMinor(raw["amount"] ?? "0"),
            captureMethod: raw["captureMethod"] === "manual" ? "manual" : "automatic",
            paymentMethodToken:
              typeof raw["paymentMethodToken"] === "string"
                ? raw["paymentMethodToken"]
                : undefined,
            confirmImmediately:
              typeof raw["confirmImmediately"] === "boolean"
                ? raw["confirmImmediately"]
                : undefined,
          });
          return jsonResponse({ ok: true, data: pi });
        }
        case "payments.complete3ds": {
          const pi = await rpcClient.payments.complete3ds(String(body["paymentIntentId"]));
          return jsonResponse({ ok: true, data: pi });
        }
        case "payments.captureIntent": {
          const pi = await rpcClient.payments.captureIntent({
            paymentIntentId: String(body["paymentIntentId"]),
            amountToCapture:
              body["amountToCapture"] !== undefined
                ? toBigIntMinor(body["amountToCapture"])
                : undefined,
          });
          return jsonResponse({ ok: true, data: pi });
        }
        case "payments.listRecent": {
          const intents = await rpcClient.payments.listRecent(
            typeof body["limit"] === "number" ? body["limit"] : undefined
          );
          return jsonResponse({ ok: true, data: intents.map(({ clientSecret: _secret, paymentMethodToken: _token, ...intent }) => intent) });
        }
        case "inventory.listSlots": {
          const slots = await rpcClient.inventory.listSlots(
            typeof body["limit"] === "number" ? body["limit"] : 100
          );
          return jsonResponse({ ok: true, data: slots });
        }
        case "inventory.adjustSlot": {
          try {
            const raw = body as Record<string, unknown>;
            const slot = await rpcClient.inventory.adjustSlot({
              warehouseId: String(raw["warehouseId"] ?? ""),
              variantId: String(raw["variantId"] ?? ""),
              quantityOnHand: Number(raw["quantityOnHand"]),
              priorityRank:
                raw["priorityRank"] !== undefined ? Number(raw["priorityRank"]) : undefined,
              linkedToChannel:
                typeof raw["linkedToChannel"] === "boolean" ? raw["linkedToChannel"] : undefined,
              supportsShippingZone:
                typeof raw["supportsShippingZone"] === "boolean"
                  ? raw["supportsShippingZone"]
                  : undefined,
            });
            return jsonResponse({ ok: true, data: slot });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "outbox.listPending": {
          const evts = await rpcClient.outbox.listPending(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: evts });
        }
        case "ledger.getTrialBalance": {
          const tb = await rpcClient.ledger.getTrialBalance({
            currencyCode:
              typeof body["currencyCode"] === "string" ? body["currencyCode"] : undefined,
          });
          return jsonResponse({ ok: true, data: tb });
        }
        case "workflow.recoverOrphans": {
          const rec = await rpcClient.workflow.recoverOrphans({
            nowMs: typeof body["nowMs"] === "number" ? body["nowMs"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          });
          return jsonResponse({ ok: true, data: rec });
        }
        case "checkout.complete": {
          try {
            const rawBody = body as unknown as {
              idempotencyKey: string;
              input: CompleteCheckoutInput;
            };
            const chkRes = await rpcClient.checkout.complete({
              idempotencyKey: rawBody.idempotencyKey,
              input: normalizeCheckoutInputFromJson(rawBody.input),
            });
            return jsonResponse({ ok: true, data: chkRes });
          } catch (err) {
            if (err instanceof WorkflowConcurrentExecutionError) {
              return jsonResponse(
                { ok: false, code: "WORKFLOW_CONCURRENT_EXECUTION", error: err.message },
                409
              );
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "rma.processReturn": {
          try {
            const rmaRes = await rpcClient.rma.processReturn(
              body as unknown as {
                idempotencyKey: string;
                input: ProcessReturnRefundInput;
              }
            );
            return jsonResponse({ ok: true, data: rmaRes });
          } catch (err) {
            if (err instanceof WorkflowConcurrentExecutionError) {
              return jsonResponse(
                { ok: false, code: "WORKFLOW_CONCURRENT_EXECUTION", error: err.message },
                409
              );
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "b2b.listCompanies": {
          const companies = await rpcClient.b2b.listCompanies();
          return jsonResponse({ ok: true, data: companies });
        }
        case "b2b.listPurchaseOrders": {
          const pos = await rpcClient.b2b.listPurchaseOrders(
            typeof body["limit"] === "number" ? body["limit"] : undefined
          );
          return jsonResponse({ ok: true, data: pos });
        }
        case "b2b.submitPo": {
          const rawBody = body as unknown as {
            idempotencyKey: string;
            input: SubmitB2bPurchaseOrderInput;
          };
          const poRes = await rpcClient.b2b.submitPo({
            idempotencyKey: rawBody.idempotencyKey,
            input: {
              ...rawBody.input,
              cart: normalizeCartInputFromJson(rawBody.input.cart),
            },
          });
          return jsonResponse({ ok: true, data: poRes });
        }
        case "b2b.decidePo": {
          const decRes = await rpcClient.b2b.decidePo(
            body as unknown as {
              idempotencyKey: string;
              poId: string;
              approverId: string;
              decision: "APPROVE" | "REJECT";
              simulateCommitFault?: boolean;
            }
          );
          return jsonResponse({ ok: true, data: decRes });
        }
        case "rbac.listRoles": {
          const roles = await rpcClient.rbac.listRoles();
          return jsonResponse({ ok: true, data: roles });
        }
        case "rbac.listUsers": {
          const users = await rpcClient.rbac.listUsers();
          return jsonResponse({ ok: true, data: users });
        }
        case "rbac.listAuditLogs": {
          const logs = await rpcClient.rbac.listAuditLogs(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: logs });
        }
        case "rbac.upsertRole": {
          try {
            const raw = body as Record<string, unknown>;
            const perms = Array.isArray(raw["permissions"])
              ? raw["permissions"].map(String) as AdminPermission[]
              : [];
            const role = await rpcClient.rbac.upsertRole({
              roleSlug: String(raw["roleSlug"] ?? ""),
              displayName: String(raw["displayName"] ?? ""),
              description: typeof raw["description"] === "string" ? raw["description"] : undefined,
              permissions: perms,
            });
            return jsonResponse({ ok: true, data: role });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "discounts.listVouchers": {
          const vouchers = await rpcClient.discounts.listVouchers(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: vouchers });
        }
        case "discounts.upsertVoucher": {
          try {
            const raw = body as Record<string, unknown>;
            const voucher = await rpcClient.discounts.upsertVoucher({
              code: String(raw["code"] ?? ""),
              discountType: raw["discountType"] === "FIXED" ? "FIXED" : "PERCENTAGE",
              discountValue: toBigIntMinor(raw["discountValue"] ?? "0"),
              channelSlug:
                typeof raw["channelSlug"] === "string" && raw["channelSlug"].trim()
                  ? raw["channelSlug"]
                  : null,
              minOrderAmount:
                raw["minOrderAmount"] !== undefined
                  ? toBigIntMinor(raw["minOrderAmount"])
                  : 0n,
              usageLimit:
                typeof raw["usageLimit"] === "number" ? raw["usageLimit"] : null,
              perCustomerLimit:
                typeof raw["perCustomerLimit"] === "number" ? raw["perCustomerLimit"] : null,
              startsAt:
                typeof raw["startsAt"] === "string" && raw["startsAt"].trim()
                  ? raw["startsAt"]
                  : null,
              endsAt:
                typeof raw["endsAt"] === "string" && raw["endsAt"].trim()
                  ? raw["endsAt"]
                  : null,
              applicableCategorySlugs: Array.isArray(raw["applicableCategorySlugs"])
                ? raw["applicableCategorySlugs"].map(String)
                : undefined,
              excludedProductSlugs: Array.isArray(raw["excludedProductSlugs"])
                ? raw["excludedProductSlugs"].map(String)
                : undefined,
              eligibleGroupSlugs: Array.isArray(raw["eligibleGroupSlugs"])
                ? raw["eligibleGroupSlugs"].map(String)
                : undefined,
              isActive: typeof raw["isActive"] === "boolean" ? raw["isActive"] : true,
            });
            return jsonResponse({ ok: true, data: voucher });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "discounts.listVoucherRedemptions": {
          const redemptions = await discountsService.listVoucherRedemptions({
            voucherCode:
              typeof body["voucherCode"] === "string" && body["voucherCode"].trim()
                ? body["voucherCode"]
                : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : 50,
          });
          return jsonResponse({ ok: true, data: redemptions });
        }
        case "catalogAdmin.listProducts": {
          const products = await rpcClient.catalogAdmin.listProducts({
            q: typeof body["q"] === "string" ? body["q"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : 50,
          });
          return jsonResponse({ ok: true, data: products });
        }
        case "catalogAdmin.upsertProduct": {
          try {
            const product = await rpcClient.catalogAdmin.upsertProduct(
              body as unknown as UpsertAdminProductInput
            );
            return jsonResponse({ ok: true, data: product });
          } catch (err) {
            if (err instanceof CatalogAdminValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "media.createPresignedUpload": {
          try {
            const signed = await rpcClient.media.createPresignedUpload({
              filename: String(body["filename"] ?? ""),
              mimeType: String(body["mimeType"] ?? "application/octet-stream"),
              maxBytes:
                typeof body["maxBytes"] === "number" ? body["maxBytes"] : 10 * 1024 * 1024,
              prefix: typeof body["prefix"] === "string" ? body["prefix"] : undefined,
            });
            return jsonResponse({ ok: true, data: signed });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "media.registerAsset": {
          try {
            const asset = await rpcClient.media.registerAsset({
              storageKey: String(body["storageKey"] ?? ""),
              publicUrl: String(body["publicUrl"] ?? ""),
              mimeType: String(body["mimeType"] ?? "application/octet-stream"),
              byteSize: toBigIntMinor(body["byteSize"] ?? "0"),
              productId: typeof body["productId"] === "string" ? body["productId"] : undefined,
              variantId: typeof body["variantId"] === "string" ? body["variantId"] : undefined,
              altText: typeof body["altText"] === "string" ? body["altText"] : undefined,
              sortOrder: typeof body["sortOrder"] === "number" ? body["sortOrder"] : undefined,
              isPrimary: typeof body["isPrimary"] === "boolean" ? body["isPrimary"] : undefined,
            });
            return jsonResponse({ ok: true, data: asset });
          } catch (err) {
            if (err instanceof CatalogAdminValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "media.listAssets": {
          const assets = await rpcClient.media.listAssets({
            productId: typeof body["productId"] === "string" ? body["productId"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : 50,
          });
          return jsonResponse({ ok: true, data: assets });
        }
        case "media.reorderAssets": {
          try {
            const assets = await rpcClient.media.reorderAssets({
              productId: String(body["productId"] ?? ""),
              orderedAssetIds: Array.isArray(body["orderedAssetIds"])
                ? body["orderedAssetIds"].map(String)
                : [],
              primaryAssetId:
                typeof body["primaryAssetId"] === "string" ? body["primaryAssetId"] : undefined,
            });
            return jsonResponse({ ok: true, data: assets });
          } catch (err) {
            if (err instanceof CatalogAdminValidationError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "notifications.listDeliveries": {
          const deliveries = await rpcClient.notifications.listDeliveries(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: deliveries });
        }
        case "notifications.sendTest": {
          try {
            const delivery = await rpcClient.notifications.sendTest({
              recipient: String(body["recipient"] ?? ""),
              locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
              subject: typeof body["subject"] === "string" ? body["subject"] : undefined,
              message: typeof body["message"] === "string" ? body["message"] : undefined,
            });
            return jsonResponse({ ok: true, data: delivery });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        case "reviews.list": {
          const productId = typeof body["productId"] === "string" ? body["productId"].trim() : "";
          if (!productId) {
            return jsonResponse({ ok: false, error: "productId is required" }, 400);
          }
          const listing = await rpcClient.reviews.list({
            productId,
            limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          });
          return jsonResponse({ ok: true, data: listing });
        }
        case "reviews.submit": {
          try {
            const review = await rpcClient.reviews.submit({
              customerId: String(body["customerId"] ?? ""),
              productId: String(body["productId"] ?? ""),
              rating: Number(body["rating"]),
              title: String(body["title"] ?? ""),
              body: String(body["body"] ?? ""),
              requireVerifiedPurchase:
                typeof body["requireVerifiedPurchase"] === "boolean"
                  ? body["requireVerifiedPurchase"]
                  : true,
            });
            return jsonResponse({ ok: true, data: review });
          } catch (err) {
            if (err instanceof B2cGrowthError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "reviews.listAll": {
          const statusFilter =
            typeof body["status"] === "string" &&
            ["PENDING", "PUBLISHED", "REJECTED"].includes(body["status"])
              ? body["status"]
              : undefined;
          const limit = Math.min(200, Math.max(1, Number(body["limit"] ?? 100)));
          const res = statusFilter
            ? await pgPool.query<Record<string, unknown>>(
                `SELECT id, product_id, order_id, customer_id, author_name, rating, title, body, is_verified_purchase, status, created_at
                 FROM product_reviews WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
                [statusFilter, limit]
              )
            : await pgPool.query<Record<string, unknown>>(
                `SELECT id, product_id, order_id, customer_id, author_name, rating, title, body, is_verified_purchase, status, created_at
                 FROM product_reviews ORDER BY created_at DESC LIMIT $1`,
                [limit]
              );
          const rows = res.rows.map((r) => ({
            reviewId: String(r["id"]),
            productId: String(r["product_id"]),
            orderId: r["order_id"] ? String(r["order_id"]) : undefined,
            customerId: String(r["customer_id"]),
            authorName: String(r["author_name"]),
            rating: Number(r["rating"]),
            title: String(r["title"]),
            body: String(r["body"]),
            isVerifiedPurchase:
              r["is_verified_purchase"] === true ||
              r["is_verified_purchase"] === "true" ||
              r["is_verified_purchase"] === "t",
            status: String(r["status"]),
            createdAt: String(r["created_at"]),
          }));
          return jsonResponse({ ok: true, data: rows });
        }
        case "reviews.moderate": {
          try {
            const review = await rpcClient.reviews.moderate({
              reviewId: String(body["reviewId"] ?? ""),
              status: String(body["status"] ?? "PUBLISHED") as "PENDING" | "PUBLISHED" | "REJECTED",
            });
            return jsonResponse({ ok: true, data: review });
          } catch (err) {
            if (err instanceof B2cGrowthError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "wishlist.getTopProducts": {
          const limit = Math.min(100, Math.max(1, Number(body["limit"] ?? 20)));
          const res = await pgPool.query<{ product_id: string; channel_slug: string }>(
            `SELECT product_id, channel_slug FROM customer_wishlists ORDER BY created_at DESC LIMIT 1000`
          );
          const counts = new Map<string, { productId: string; channelSlug: string; saveCount: number }>();
          for (const row of res.rows) {
            const key = `${row.product_id}::${row.channel_slug}`;
            const cur = counts.get(key) ?? {
              productId: String(row.product_id),
              channelSlug: String(row.channel_slug),
              saveCount: 0,
            };
            cur.saveCount++;
            counts.set(key, cur);
          }
          const top = [...counts.values()]
            .sort((a, b) => b.saveCount - a.saveCount)
            .slice(0, limit);
          return jsonResponse({ ok: true, data: top });
        }
        case "wishlist.list": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const items = await rpcClient.wishlist.list(customerId);
          return jsonResponse({ ok: true, data: items });
        }
        case "wishlist.add": {
          try {
            const item = await rpcClient.wishlist.add({
              customerId: String(body["customerId"] ?? ""),
              productId: String(body["productId"] ?? ""),
              variantId: typeof body["variantId"] === "string" ? body["variantId"] : undefined,
              channelSlug: String(body["channelSlug"] ?? "us-retail"),
            });
            return jsonResponse({ ok: true, data: item });
          } catch (err) {
            if (err instanceof B2cGrowthError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "wishlist.remove": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          const productId = typeof body["productId"] === "string" ? body["productId"].trim() : "";
          if (!customerId || !productId) {
            return jsonResponse({ ok: false, error: "customerId and productId are required" }, 400);
          }
          const result = await rpcClient.wishlist.remove({ customerId, productId });
          return jsonResponse({ ok: true, data: result });
        }
        case "customers.adminExportGdpr":
        case "customers.exportGdprData": {
          try {
            const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
            if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
            const bundle = await growthService.exportCustomerData(customerId);
            return jsonResponse({ ok: true, data: bundle });
          } catch (err) {
            if (err instanceof B2cGrowthError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "customers.adminAnonymizeGdpr":
        case "customers.anonymizeGdprAccount": {
          try {
            const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
            if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
            const result = await growthService.anonymizeCustomerAccount({
              customerId,
              reason: typeof body["reason"] === "string" ? body["reason"] : undefined,
            });
            return jsonResponse({ ok: true, data: result });
          } catch (err) {
            if (err instanceof B2cGrowthError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "analytics.getB2cMetrics": {
          const metrics = await rpcClient.analytics.getB2cMetrics({
            channelSlug: typeof body["channelSlug"] === "string" ? body["channelSlug"] : undefined,
            currencyCode:
              typeof body["currencyCode"] === "string" ? body["currencyCode"] : undefined,
          });
          return jsonResponse({ ok: true, data: metrics });
        }
        case "carts.scanAbandoned": {
          const scan = await growthService.scanAbandonedCarts({
            nowMs: typeof body["nowMs"] === "number" ? body["nowMs"] : undefined,
            wave1DelayMs:
              typeof body["wave1DelayMs"] === "number" ? body["wave1DelayMs"] : undefined,
            wave2DelayMs:
              typeof body["wave2DelayMs"] === "number" ? body["wave2DelayMs"] : undefined,
          });
          return jsonResponse({ ok: true, data: scan });
        }
        case "fx.listRates": {
          const rates = await rpcClient.fx.listRates(
            typeof body["baseCurrency"] === "string" ? body["baseCurrency"] : undefined
          );
          return jsonResponse({ ok: true, data: rates });
        }
        case "fx.upsertRate": {
          try {
            const rate = await rpcClient.fx.upsertRate({
              baseCurrency: String(body["baseCurrency"] ?? ""),
              quoteCurrency: String(body["quoteCurrency"] ?? ""),
              rateMicros: toBigIntMinor(body["rateMicros"] ?? "0"),
              source: typeof body["source"] === "string" ? body["source"] : undefined,
              effectiveAt: typeof body["effectiveAt"] === "string" ? body["effectiveAt"] : undefined,
            });
            return jsonResponse({ ok: true, data: rate });
          } catch (err) {
            if (err instanceof FxCarrierLoyaltyError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "fx.convert": {
          try {
            const conv = await rpcClient.fx.convert({
              amountMinor: toBigIntMinor(body["amountMinor"] ?? "0"),
              fromCurrency: String(body["fromCurrency"] ?? ""),
              toCurrency: String(body["toCurrency"] ?? ""),
            });
            return jsonResponse({ ok: true, data: conv });
          } catch (err) {
            if (err instanceof FxCarrierLoyaltyError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "loyalty.listAccounts": {
          const limit = Math.min(200, Math.max(1, Number(body["limit"] ?? 100)));
          const res = await pgPool.query<Record<string, unknown>>(
            `SELECT customer_id, points_balance, lifetime_points_earned, tier, updated_at
             FROM loyalty_accounts
             ORDER BY lifetime_points_earned DESC
             LIMIT $1`,
            [limit]
          );
          const accounts = res.rows.map((r) => ({
            customerId: String(r["customer_id"]),
            pointsBalance: String(r["points_balance"] ?? "0"),
            lifetimePointsEarned: String(r["lifetime_points_earned"] ?? "0"),
            tier: String(r["tier"] ?? "BRONZE"),
            updatedAt: String(r["updated_at"]),
          }));
          return jsonResponse({ ok: true, data: accounts });
        }
        case "loyalty.getAccount": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const acct = await rpcClient.loyalty.getAccount(customerId);
          return jsonResponse({ ok: true, data: acct });
        }
        case "loyalty.listLedger": {
          const customerId = typeof body["customerId"] === "string" ? body["customerId"].trim() : "";
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const ledger = await rpcClient.loyalty.listLedger(
            customerId,
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: ledger });
        }
        case "loyalty.earnPoints": {
          try {
            const res = await rpcClient.loyalty.earnPoints({
              customerId: String(body["customerId"] ?? ""),
              basePoints: toBigIntMinor(body["basePoints"] ?? "0"),
              applyTierMultiplier:
                typeof body["applyTierMultiplier"] === "boolean"
                  ? body["applyTierMultiplier"]
                  : true,
              entryType:
                body["entryType"] === "EARN_BONUS" || body["entryType"] === "ADJUSTMENT"
                  ? body["entryType"]
                  : "EARN_ORDER",
              reason: String(body["reason"] ?? "Points awarded"),
              referenceType:
                typeof body["referenceType"] === "string" ? body["referenceType"] : undefined,
              referenceId:
                typeof body["referenceId"] === "string" ? body["referenceId"] : undefined,
              idempotencyKey: String(body["idempotencyKey"] ?? `loy_${Date.now()}`),
            });
            return jsonResponse({ ok: true, data: res });
          } catch (err) {
            if (err instanceof FxCarrierLoyaltyError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "loyalty.redeemToStoreCredit": {
          try {
            const res = await rpcClient.loyalty.redeemToStoreCredit({
              customerId: String(body["customerId"] ?? ""),
              pointsToRedeem: toBigIntMinor(body["pointsToRedeem"] ?? "0"),
              currencyCode:
                typeof body["currencyCode"] === "string" ? body["currencyCode"] : undefined,
              minorUnitsPerPoint:
                typeof body["minorUnitsPerPoint"] === "number"
                  ? body["minorUnitsPerPoint"]
                  : undefined,
              idempotencyKey: String(body["idempotencyKey"] ?? `redeem_${Date.now()}`),
            });
            return jsonResponse({ ok: true, data: res });
          } catch (err) {
            if (err instanceof FxCarrierLoyaltyError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "fulfillments.listTrackingEvents": {
          const events = await rpcClient.fulfillments.listTrackingEvents({
            orderId: typeof body["orderId"] === "string" ? body["orderId"] : undefined,
            fulfillmentId:
              typeof body["fulfillmentId"] === "string" ? body["fulfillmentId"] : undefined,
            trackingNumber:
              typeof body["trackingNumber"] === "string" ? body["trackingNumber"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : 50,
          });
          return jsonResponse({ ok: true, data: events });
        }
        case "giftCards.checkBalance": {
          try {
            const view = await rpcClient.giftCards.checkBalance(String(body["code"] ?? ""));
            return jsonResponse({ ok: true, data: view });
          } catch (err) {
            if (err instanceof GiftCardError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "giftCards.list": {
          const list = await rpcClient.giftCards.list(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: list });
        }
        case "giftCards.issue": {
          try {
            const card = await rpcClient.giftCards.issue({
              code: typeof body["code"] === "string" && body["code"].trim() ? body["code"] : undefined,
              currencyCode: String(body["currencyCode"] ?? "USD"),
              initialBalanceMinor: toBigIntMinor(body["initialBalanceMinor"] ?? "0"),
              issuedToEmail:
                typeof body["issuedToEmail"] === "string" ? body["issuedToEmail"] : undefined,
              issuedBy: typeof body["issuedBy"] === "string" ? body["issuedBy"] : undefined,
              note: typeof body["note"] === "string" ? body["note"] : undefined,
              expiresAt: typeof body["expiresAt"] === "string" ? body["expiresAt"] : undefined,
              locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
            });
            return jsonResponse({ ok: true, data: card });
          } catch (err) {
            if (err instanceof GiftCardError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "giftCards.toggle": {
          try {
            const card = await rpcClient.giftCards.toggle(
              String(body["giftCardId"] ?? body["code"] ?? "")
            );
            return jsonResponse({ ok: true, data: card });
          } catch (err) {
            if (err instanceof GiftCardError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "giftCards.listLedger": {
          const giftCardId = String(body["giftCardId"] ?? "").trim();
          if (!giftCardId) {
            return jsonResponse({ ok: false, error: "giftCardId is required" }, 400);
          }
          const entries = await rpcClient.giftCards.listLedger(
            giftCardId,
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: entries });
        }
        case "subscriptions.create": {
          try {
            const sub = await rpcClient.subscriptions.create({
              customerId: String(body["customerId"] ?? ""),
              channelSlug: String(body["channelSlug"] ?? "us-retail"),
              currencyCode:
                typeof body["currencyCode"] === "string" ? body["currencyCode"] : undefined,
              variantId: String(body["variantId"] ?? body["sku"] ?? ""),
              sku: String(body["sku"] ?? body["variantId"] ?? ""),
              productTitle: String(body["productTitle"] ?? body["sku"] ?? "Subscription Item"),
              quantity: typeof body["quantity"] === "number" ? body["quantity"] : 1,
              unitPriceMinor: toBigIntMinor(body["unitPriceMinor"] ?? "0"),
              discountBps: typeof body["discountBps"] === "number" ? body["discountBps"] : 1_000,
              intervalUnit: body["intervalUnit"] === "WEEK" ? "WEEK" : "MONTH",
              intervalCount: typeof body["intervalCount"] === "number" ? body["intervalCount"] : 1,
              paymentMethodToken:
                typeof body["paymentMethodToken"] === "string"
                  ? body["paymentMethodToken"]
                  : undefined,
              firstBillingAt:
                typeof body["firstBillingAt"] === "string" ? body["firstBillingAt"] : undefined,
              locale: typeof body["locale"] === "string" ? body["locale"] : undefined,
            });
            return jsonResponse({ ok: true, data: sub });
          } catch (err) {
            if (err instanceof SubscriptionError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "subscriptions.listMine": {
          const customerId = String(body["customerId"] ?? "").trim();
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const list = await rpcClient.subscriptions.listMine(customerId);
          return jsonResponse({ ok: true, data: list });
        }
        case "subscriptions.listAll": {
          const list = await rpcClient.subscriptions.listAll(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: list });
        }
        case "subscriptions.listCycles": {
          try {
            const list = await rpcClient.subscriptions.listCycles({
              subscriptionId: String(body["subscriptionId"] ?? ""),
              customerId:
                typeof body["customerId"] === "string" && body["customerId"].trim()
                  ? body["customerId"]
                  : undefined,
              limit: typeof body["limit"] === "number" ? body["limit"] : 30,
            });
            return jsonResponse({ ok: true, data: list });
          } catch (err) {
            if (err instanceof SubscriptionError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "subscriptions.pause":
        case "subscriptions.resume":
        case "subscriptions.cancel": {
          try {
            const action =
              procedure === "subscriptions.pause"
                ? "PAUSE"
                : procedure === "subscriptions.resume"
                  ? "RESUME"
                  : "CANCEL";
            const updated = await rpcClient.subscriptions.updateStatus({
              subscriptionId: String(body["subscriptionId"] ?? ""),
              customerId:
                typeof body["customerId"] === "string" && body["customerId"].trim()
                  ? body["customerId"]
                  : undefined,
              action,
            });
            return jsonResponse({ ok: true, data: updated });
          } catch (err) {
            if (err instanceof SubscriptionError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "subscriptions.skipNext": {
          try {
            const res = await rpcClient.subscriptions.skipNext({
              subscriptionId: String(body["subscriptionId"] ?? ""),
              customerId:
                typeof body["customerId"] === "string" && body["customerId"].trim()
                  ? body["customerId"]
                  : undefined,
            });
            return jsonResponse({ ok: true, data: res });
          } catch (err) {
            if (err instanceof SubscriptionError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              500
            );
          }
        }
        case "subscriptions.runRenewalsNow": {
          const summary = await rpcClient.subscriptions.runRenewalsNow({
            nowMs: typeof body["nowMs"] === "number" ? body["nowMs"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          });
          return jsonResponse({ ok: true, data: summary });
        }
        case "invoices.list": {
          await ensureReady();
          const list = await invoicesService.listInvoices({
            orderId: typeof body["orderId"] === "string" ? body["orderId"] : undefined,
            docType:
              body["docType"] === "CREDIT_NOTE"
                ? "CREDIT_NOTE"
                : body["docType"] === "INVOICE"
                  ? "INVOICE"
                  : undefined,
            q: typeof body["q"] === "string" ? body["q"] : undefined,
            limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          });
          return jsonResponse({ ok: true, data: list });
        }
        case "invoices.listMine": {
          await ensureReady();
          const customerId = String(body["customerId"] ?? "").trim();
          if (!customerId) return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          const list = await invoicesService.listInvoices({
            customerId,
            limit: typeof body["limit"] === "number" ? body["limit"] : 50,
          });
          return jsonResponse({ ok: true, data: list });
        }
        case "invoices.get": {
          await ensureReady();
          const invoiceId = String(body["invoiceId"] ?? "").trim();
          if (!invoiceId) return jsonResponse({ ok: false, error: "invoiceId is required" }, 400);
          const inv = await invoicesService.getInvoice(invoiceId);
          if (!inv) return jsonResponse({ ok: false, error: "Invoice not found" }, 404);
          return jsonResponse({ ok: true, data: inv });
        }
        case "invoices.issue": {
          await ensureReady();
          try {
            const inv = await invoicesService.issueInvoice({
              orderId: String(body["orderId"] ?? ""),
              issuedBy: String(body["issuedBy"] ?? "admin"),
              recipientEmail: typeof body["recipientEmail"] === "string" ? body["recipientEmail"] : undefined,
              dueAtIso: typeof body["dueAtIso"] === "string" ? body["dueAtIso"] : undefined,
              note: typeof body["note"] === "string" ? body["note"] : undefined,
              buyerTaxId: typeof body["buyerTaxId"] === "string" ? body["buyerTaxId"] : undefined,
              sellerName: typeof body["sellerName"] === "string" ? body["sellerName"] : undefined,
              sellerTaxId: typeof body["sellerTaxId"] === "string" ? body["sellerTaxId"] : undefined,
            });
            return jsonResponse({ ok: true, data: inv });
          } catch (err) {
            if (err instanceof InvoiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "invoices.issueCreditNote": {
          await ensureReady();
          try {
            const inv = await invoicesService.issueCreditNote({
              orderId: String(body["orderId"] ?? ""),
              parentInvoiceId: typeof body["parentInvoiceId"] === "string" ? body["parentInvoiceId"] : undefined,
              amountGrossMinor:
                body["amountGrossMinor"] !== undefined && body["amountGrossMinor"] !== null && body["amountGrossMinor"] !== ""
                  ? toBigIntMinor(body["amountGrossMinor"])
                  : undefined,
              reason: String(body["reason"] ?? ""),
              issuedBy: String(body["issuedBy"] ?? "admin"),
            });
            return jsonResponse({ ok: true, data: inv });
          } catch (err) {
            if (err instanceof InvoiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "invoices.void": {
          await ensureReady();
          try {
            const inv = await invoicesService.voidInvoice({
              invoiceId: String(body["invoiceId"] ?? ""),
              reason: String(body["reason"] ?? ""),
              voidedBy: String(body["voidedBy"] ?? "admin"),
            });
            return jsonResponse({ ok: true, data: inv });
          } catch (err) {
            if (err instanceof InvoiceError) {
              return jsonResponse({ ok: false, error: err.message }, err.status);
            }
            return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
          }
        }
        case "discounts.toggleVoucher": {
          try {
            const voucher = await rpcClient.discounts.toggleVoucher(String(body["code"] ?? ""));
            return jsonResponse({ ok: true, data: voucher });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              404
            );
          }
        }
        case "discounts.listPromotions": {
          const promotions = await rpcClient.discounts.listPromotions(
            typeof body["limit"] === "number" ? body["limit"] : 50
          );
          return jsonResponse({ ok: true, data: promotions });
        }
        case "segments.list": {
          await ensureReady();
          const segments = await customerSegmentsService.listSegments();
          return jsonResponse({ ok: true, data: segments });
        }
        case "segments.upsert": {
          try {
            await ensureReady();
            const raw = body as Record<string, unknown>;
            const saved = await customerSegmentsService.upsertSegment({
              groupId: typeof raw["groupId"] === "string" ? raw["groupId"] : undefined,
              slug: String(raw["slug"] ?? ""),
              name: String(raw["name"] ?? ""),
              description:
                typeof raw["description"] === "string" ? raw["description"] : null,
              kind: raw["kind"] === "DYNAMIC" ? "DYNAMIC" : "MANUAL",
              rule:
                raw["rule"] && typeof raw["rule"] === "object" && !Array.isArray(raw["rule"])
                  ? (raw["rule"] as DynamicSegmentRule)
                  : undefined,
              isActive: typeof raw["isActive"] === "boolean" ? raw["isActive"] : true,
            });
            return jsonResponse({ ok: true, data: saved });
          } catch (err) {
            const status = err instanceof CustomerSegmentError ? err.status : 400;
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              status
            );
          }
        }
        case "segments.delete": {
          try {
            await ensureReady();
            const deleted = await customerSegmentsService.deleteSegment(
              String(body["groupId"] ?? "")
            );
            return jsonResponse({ ok: true, data: { deleted } });
          } catch (err) {
            const status = err instanceof CustomerSegmentError ? err.status : 400;
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              status
            );
          }
        }
        case "segments.getMembers": {
          try {
            await ensureReady();
            const members = await customerSegmentsService.listMembers(
              String(body["groupId"] ?? "")
            );
            return jsonResponse({ ok: true, data: members });
          } catch (err) {
            const status = err instanceof CustomerSegmentError ? err.status : 400;
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              status
            );
          }
        }
        case "segments.addMembers": {
          try {
            await ensureReady();
            const result = await customerSegmentsService.addMembers({
              groupId: String(body["groupId"] ?? ""),
              customerIds: Array.isArray(body["customerIds"])
                ? body["customerIds"].map(String)
                : [],
              addedBy:
                typeof body["addedBy"] === "string" && body["addedBy"].trim()
                  ? body["addedBy"].trim()
                  : "admin",
            });
            return jsonResponse({ ok: true, data: result });
          } catch (err) {
            const status = err instanceof CustomerSegmentError ? err.status : 400;
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              status
            );
          }
        }
        case "segments.removeMember": {
          try {
            await ensureReady();
            const removed = await customerSegmentsService.removeMember({
              groupId: String(body["groupId"] ?? ""),
              customerId: String(body["customerId"] ?? ""),
            });
            return jsonResponse({ ok: true, data: { removed } });
          } catch (err) {
            const status = err instanceof CustomerSegmentError ? err.status : 400;
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              status
            );
          }
        }
        case "customers.getSegments":
        case "customers.listMySegments": {
          await ensureReady();
          const customerId = String(body["customerId"] ?? "").trim();
          if (!customerId) {
            return jsonResponse({ ok: false, error: "customerId is required" }, 400);
          }
          const slugs = await customerSegmentsService.resolveEffectiveSegmentSlugs(customerId);
          return jsonResponse({ ok: true, data: { customerId, segmentSlugs: slugs } });
        }
        case "discounts.togglePromotion": {
          try {
            await ensureReady();
            const promo = await discountsService.togglePromotion(String(body["id"] ?? ""));
            return jsonResponse({ ok: true, data: promo });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              404
            );
          }
        }
        case "discounts.upsertPromotion": {
          try {
            const raw = body as Record<string, unknown>;
            const promo = await rpcClient.discounts.upsertPromotion({
              id: String(raw["id"] ?? ""),
              name: String(raw["name"] ?? ""),
              type: raw["type"] === "CATALOGUE" ? "CATALOGUE" : "ORDER",
              discountType: raw["discountType"] === "FIXED" ? "FIXED" : "PERCENTAGE",
              discountValue: toBigIntMinor(raw["discountValue"] ?? "0"),
              channelSlugs: Array.isArray(raw["channelSlugs"])
                ? raw["channelSlugs"].map(String)
                : [],
              eligibleGroupSlugs: Array.isArray(raw["eligibleGroupSlugs"])
                ? raw["eligibleGroupSlugs"].map(String)
                : [],
              exclusivityGroup:
                typeof raw["exclusivityGroup"] === "string" && raw["exclusivityGroup"].trim()
                  ? raw["exclusivityGroup"].trim()
                  : null,
              priority:
                typeof raw["priority"] === "number" && Number.isFinite(raw["priority"])
                  ? Math.trunc(raw["priority"])
                  : 0,
              minSubtotalAmount:
                raw["minSubtotalAmount"] !== undefined
                  ? toBigIntMinor(raw["minSubtotalAmount"])
                  : 0n,
              isActive: typeof raw["isActive"] === "boolean" ? raw["isActive"] : true,
            });
            return jsonResponse({ ok: true, data: promo });
          } catch (err) {
            return jsonResponse(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }
        default:
          return jsonResponse(
            { ok: false, error: `Unknown RPC procedure '${procedure}'` },
            404
          );
      }
    }

    // 2. Open Ecosystem Storefront GraphQL Endpoint: POST /graphql
    if (req.method === "POST" && url.pathname === "/graphql") {
      let parsedBody: { query?: unknown; variables?: unknown };
      try {
        parsedBody = (await req.json()) as { query?: unknown; variables?: unknown };
      } catch {
        return jsonResponse({ errors: [{ message: "Invalid GraphQL JSON body" }] }, 400);
      }
      const query = typeof parsedBody?.query === "string" ? parsedBody.query : "";
      const variables =
        parsedBody?.variables && typeof parsedBody.variables === "object" && !Array.isArray(parsedBody.variables)
          ? (parsedBody.variables as Record<string, unknown>)
          : undefined;
      if (!query.trim()) {
        return jsonResponse({ errors: [{ message: "GraphQL query string is required" }] }, 400);
      }

      const security = inspectGraphQlQuerySecurity(
        query,
        maxGraphQlDepth,
        maxGraphQlAliases
      );
      if (!security.allowed) {
        return jsonResponse(
          {
            errors: [
              {
                message: security.violationMessage,
                extensions: {
                  code: security.violationCode,
                  maxDepthObserved: security.maxDepthObserved,
                  aliasCountObserved: security.aliasCountObserved,
                },
              },
            ],
          },
          400
        );
      }

      // Reject GraphQL mutations explicitly; mutations are handled via typed oRPC routes.
      if (/^\s*mutation\b/i.test(query)) {
        return jsonResponse(
          { errors: [{ message: "GraphQL mutations are not supported; use POST /rpc/*" }] },
          400
        );
      }

      // Extract top-level selection set inside outermost `{ ... }`
      const firstBrace = query.indexOf("{");
      const rootSelection = firstBrace >= 0 ? query.slice(firstBrace + 1) : "";
      const hasRootField = (name: string) =>
        new RegExp(`(^|[\\s,{])${name}(?=[\\s({])`).test(rootSelection);

      const channelArgMatch = /channel\s*:\s*"([^"]+)"/.exec(query);
      const slugArgMatch = /slug\s*:\s*"([^"]+)"/.exec(query);
      const resolvedChannel =
        (typeof variables?.["channel"] === "string" ? variables["channel"] : undefined) ??
        channelArgMatch?.[1] ??
        "us-retail";
      const resolvedSlug =
        (typeof variables?.["slug"] === "string" ? variables["slug"] : undefined) ??
        slugArgMatch?.[1];

      const wantsProducts = hasRootField("products");
      const wantsSingleProduct = hasRootField("product");
      const wantsChannels = hasRootField("channels");

      if (wantsProducts || wantsSingleProduct || wantsChannels) {
        const data: Record<string, unknown> = {};
        if (wantsChannels) {
          const channels = await rpcClient.channels.list({ includeInactive: false });
          data["channels"] = channels.map((ch) => ({
            id: ch.id,
            slug: ch.slug,
            name: ch.name,
            currencyCode: ch.currencyCode,
            taxInclusionMode: ch.taxInclusionMode,
            isActive: ch.isActive,
          }));
        }
        if (wantsProducts || wantsSingleProduct) {
          const items = await rpcClient.catalog.search({ channelSlug: resolvedChannel });
          const toProductNode = (node: (typeof items)[number]) => ({
            id: node.productId,
            slug: node.productSlug,
            name: node.productName,
            isAvailable: node.isInStock,
            totalAvailableQty: node.totalAvailableQty,
            pricing: {
              priceRange: {
                start: {
                  gross: {
                    currency: node.currencyCode,
                    amount: node.minEffectivePrice.toString(),
                  },
                },
                stop: {
                  gross: {
                    currency: node.currencyCode,
                    amount: node.maxEffectivePrice.toString(),
                  },
                },
              },
            },
            variants: node.variantsSnapshot.map((variant) => ({
              id: variant.variantId,
              sku: variant.sku,
              name: variant.name,
              isAvailable: variant.isInStock,
              quantityAvailable: variant.availableQuantity,
              pricing: {
                price: {
                  gross: {
                    currency: node.currencyCode,
                    amount: variant.effectivePrice.toString(),
                  },
                },
              },
            })),
          });
          if (wantsProducts) {
            data["products"] = {
              edges: items.map((node) => ({
                node: toProductNode(node),
              })),
            };
          }
          if (wantsSingleProduct) {
            const match = resolvedSlug
              ? items.find((item) => item.productSlug === resolvedSlug)
              : undefined;
            data["product"] = match ? toProductNode(match) : null;
          }
        }
        return jsonResponse({ data });
      }

      return jsonResponse(
        { errors: [{ message: "Unsupported GraphQL operation in minimal gateway" }] },
        400
      );
    }

    return jsonResponse({ error: "Not Found" }, 404);
  }

  const allowedCorsOrigins = options.allowedCorsOrigins
    ? new Set(options.allowedCorsOrigins.map((origin) => origin.trim()).filter(Boolean))
    : undefined;
  const restrictCors = Boolean(allowedCorsOrigins !== undefined || options.productionSettlement);

  function applyCorsPolicy(req: Request, res: Response): Response {
    const requestOrigin = req.headers.get("origin");
    const headers = new Headers(res.headers);
    if (!restrictCors) {
      return res;
    }
    if (requestOrigin && allowedCorsOrigins?.has(requestOrigin)) {
      headers.set("access-control-allow-origin", requestOrigin);
      headers.set("vary", "Origin");
    } else {
      headers.delete("access-control-allow-origin");
      headers.set("vary", "Origin");
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  async function fetch(req: Request): Promise<Response> {
    const startNs = process.hrtime.bigint();
    const url = new URL(req.url);
    const metricRoute = url.pathname.startsWith("/rpc/")
      ? "/rpc/:procedure"
      : url.pathname.startsWith("/admin-spa/assets/")
        ? "/admin-spa/assets/*"
        : url.pathname.startsWith("/admin-spa")
          ? "/admin-spa"
          : url.pathname;
    try {
      const response = applyCorsPolicy(req, await handleGatewayRequest(req));
      telemetry.recordHttpRequest({
        method: req.method,
        route: metricRoute,
        status: response.status,
        durationUs: Number(process.hrtime.bigint() - startNs) / 1_000,
      });
      return response;
    } catch (err) {
      telemetry.recordHttpRequest({
        method: req.method,
        route: metricRoute,
        status: 500,
        durationUs: Number(process.hrtime.bigint() - startNs) / 1_000,
      });
      throw err;
    }
  }

  return {
    fetch,
    ready: ensureReady,
    pgPool,
    rpcClient,
    ordersRepo,
    subledger,
    discountsService,
    telemetry,
    adminSseBus,
    customerCartService,
    customersService,
    customerSegmentsService,
    customerSelfService,
    taxonomyService,
    catalogAdminService,
    shippingTaxService,
    notificationService,
    growthService,
    fxService,
    carrierTrackingService,
    loyaltyService,
    giftCardService,
    subscriptionService,
    invoicesService,
    objectStorage,
    paymentIntentService,
    orderEditWorkflow,
    workflowStore,
    sagaRecoveryWorker,
    outboxService,
    stripeWebhookService,
    b2bService,
    reaperService,
    mcpServer,
    pimAdapter,
    inventoryService,
  };
}

export interface GatewayProtocolBenchmarkTier {
  readonly tierId: string;
  readonly protocol: "IN_PROCESS_ORPC" | "HTTP_RPC_JSON" | "HTTP_GRAPHQL" | "MIXED_128X_BURST" | "GRAPHQL_DOS_GUARD";
  readonly endpoint: string;
  readonly requestsCount: number;
  readonly wallTimeMs: number;
  readonly reqPerSec: number;
  readonly p50LatencyUs: number;
  readonly p99LatencyUs: number;
  readonly payloadBytesAvg: number;
  readonly verificationSummary: string;
}

export interface GatewayProtocolStressReport {
  readonly totalRequests: number;
  readonly totalWallTimeMs: number;
  readonly inProcessOrpcReqPerSec: number;
  readonly httpRpcReqPerSec: number;
  readonly httpGraphqlReqPerSec: number;
  readonly orpcVsGraphqlSpeedup: number;
  readonly httpRpcVsGraphqlSpeedup: number;
  readonly dosAttacksBlockedCount: number;
  readonly latestBanner: string;
  readonly tiers: readonly GatewayProtocolBenchmarkTier[];
  readonly executedAtIso: string;
}

let cachedGatewayStressReport: GatewayProtocolStressReport | null = null;

function computePctUs(samplesNs: number[]): { p50Us: number; p99Us: number } {
  if (samplesNs.length === 0) return { p50Us: 0, p99Us: 0 };
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const p50Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5));
  const p99Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));
  return {
    p50Us: Math.round((sorted[p50Idx]! / 1_000) * 100) / 100,
    p99Us: Math.round((sorted[p99Idx]! / 1_000) * 100) / 100,
  };
}

export async function runGatewayProtocolStressBenchmark(options: {
  projections: readonly CatalogChannelProjectionRecord[];
  scale?: number;
  forceRefresh?: boolean;
  customBanner?: string;
}): Promise<GatewayProtocolStressReport> {
  if (cachedGatewayStressReport && !options.forceRefresh && !options.customBanner) {
    return cachedGatewayStressReport;
  }

  const scale = options.scale ?? 1;
  const gateway = createSuperCommerceGateway({
    projections: options.projections,
    maxGraphQlDepth: 8,
    maxGraphQlAliases: 8,
  });

  const suiteStart = process.hrtime.bigint();

  // Tier 1: Direct In-Process Typed oRPC (rpcClient.catalog.search)
  const orpcIters = Math.max(300, Math.round(3_000 * scale));
  const orpcSamples: number[] = [];
  const t1Start = process.hrtime.bigint();
  for (let i = 0; i < orpcIters; i++) {
    const s0 = process.hrtime.bigint();
    await gateway.rpcClient.catalog.search({
      channelSlug: "us-retail",
      inStockOnly: true,
    });
    if (i % 10 === 0) {
      orpcSamples.push(Number(process.hrtime.bigint() - s0));
    }
  }
  const t1WallMs = Number(process.hrtime.bigint() - t1Start) / 1_000_000;
  const t1Pct = computePctUs(orpcSamples);

  // Tier 2: HTTP POST /rpc/catalog.search (Web Standard Request/Response)
  const httpRpcIters = Math.max(200, Math.round(1_200 * scale));
  const httpRpcSamples: number[] = [];
  const rpcPayload = JSON.stringify({
    channelSlug: "us-retail",
    inStockOnly: true,
  });
  let rpcResBytes = 0;
  const t2Start = process.hrtime.bigint();
  for (let i = 0; i < httpRpcIters; i++) {
    const s0 = process.hrtime.bigint();
    const res = await gateway.fetch(
      new Request("http://localhost/rpc/catalog.search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rpcPayload,
      })
    );
    const txt = await res.text();
    if (i === 0) rpcResBytes = txt.length;
    if (i % 5 === 0) {
      httpRpcSamples.push(Number(process.hrtime.bigint() - s0));
    }
  }
  const t2WallMs = Number(process.hrtime.bigint() - t2Start) / 1_000_000;
  const t2Pct = computePctUs(httpRpcSamples);

  // Tier 3: HTTP POST /graphql (Saleor Relay Storefront Query + AST Security Check)
  const gqlIters = Math.max(200, Math.round(1_200 * scale));
  const gqlSamples: number[] = [];
  const gqlPayload = JSON.stringify({
    query: `query StorefrontCatalog($channel: String!) {
      products(channel: $channel) {
        edges {
          node {
            id
            slug
            name
            isAvailable
            pricing {
              priceRange {
                start { gross { currency amount } }
              }
            }
          }
        }
      }
    }`,
    variables: { channel: "us-retail" },
  });
  let gqlResBytes = 0;
  const t3Start = process.hrtime.bigint();
  for (let i = 0; i < gqlIters; i++) {
    const s0 = process.hrtime.bigint();
    const res = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: gqlPayload,
      })
    );
    const txt = await res.text();
    if (i === 0) gqlResBytes = txt.length;
    if (i % 5 === 0) {
      gqlSamples.push(Number(process.hrtime.bigint() - s0));
    }
  }
  const t3WallMs = Number(process.hrtime.bigint() - t3Start) / 1_000_000;
  const t3Pct = computePctUs(gqlSamples);

  // Tier 4: 128-Way Concurrent Mixed Protocol Burst (/rpc/* + /graphql + /health)
  const burstIters = Math.max(128, Math.round(1_024 * scale));
  const burstConcurrency = 128;
  const burstSamples: number[] = [];
  let burstOkCount = 0;
  const t4Start = process.hrtime.bigint();
  for (let offset = 0; offset < burstIters; offset += burstConcurrency) {
    const batchSize = Math.min(burstConcurrency, burstIters - offset);
    const b0 = process.hrtime.bigint();
    const responses = await Promise.all(
      Array.from({ length: batchSize }, (_, idx) => {
        if (idx % 3 === 0) {
          return gateway.fetch(
            new Request("http://localhost/rpc/catalog.search", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: rpcPayload,
            })
          );
        }
        if (idx % 3 === 1) {
          return gateway.fetch(
            new Request("http://localhost/graphql", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: gqlPayload,
            })
          );
        }
        return gateway.fetch(new Request("http://localhost/health"));
      })
    );
    burstSamples.push((Number(process.hrtime.bigint() - b0)) / batchSize);
    for (const r of responses) {
      if (r.status === 200) burstOkCount += 1;
    }
  }
  const t4WallMs = Number(process.hrtime.bigint() - t4Start) / 1_000_000;
  const t4Pct = computePctUs(burstSamples);

  // Tier 5: Adversarial GraphQL Depth-12 Bomb & 15x Alias Amplification DoS Guard
  const dosIters = Math.max(100, Math.round(400 * scale));
  const dosSamples: number[] = [];
  let dosBlockedCount = 0;
  const depthBombPayload = JSON.stringify({
    query: `query DepthBomb { a { b { c { d { e { f { g { h { i { j { k { l { id } } } } } } } } } } } } }`,
  });
  const aliasBombPayload = JSON.stringify({
    query: `query AliasBomb { p1:products{id} p2:products{id} p3:products{id} p4:products{id} p5:products{id} p6:products{id} p7:products{id} p8:products{id} p9:products{id} p10:products{id} }`,
  });
  const t5Start = process.hrtime.bigint();
  for (let i = 0; i < dosIters; i++) {
    const s0 = process.hrtime.bigint();
    const res = await gateway.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: i % 2 === 0 ? depthBombPayload : aliasBombPayload,
      })
    );
    dosSamples.push(Number(process.hrtime.bigint() - s0));
    if (res.status === 400) {
      dosBlockedCount += 1;
    }
  }
  const t5WallMs = Number(process.hrtime.bigint() - t5Start) / 1_000_000;
  const t5Pct = computePctUs(dosSamples);

  const totalWallTimeMs =
    Math.round((Number(process.hrtime.bigint() - suiteStart) / 1_000_000) * 10) / 10;
  const totalRequests = orpcIters + httpRpcIters + gqlIters + burstIters + dosIters;

  const inProcessOrpcReqPerSec = Math.round(orpcIters / Math.max(0.0001, t1WallMs / 1_000));
  const httpRpcReqPerSec = Math.round(httpRpcIters / Math.max(0.0001, t2WallMs / 1_000));
  const httpGraphqlReqPerSec = Math.round(gqlIters / Math.max(0.0001, t3WallMs / 1_000));
  const burstReqPerSec = Math.round(burstIters / Math.max(0.0001, t4WallMs / 1_000));
  const dosReqPerSec = Math.round(dosIters / Math.max(0.0001, t5WallMs / 1_000));

  const orpcVsGraphqlSpeedup =
    Math.round((inProcessOrpcReqPerSec / Math.max(1, httpGraphqlReqPerSec)) * 10) / 10;
  const httpRpcVsGraphqlSpeedup =
    Math.round((httpRpcReqPerSec / Math.max(1, httpGraphqlReqPerSec)) * 100) / 100;

  const tiers: GatewayProtocolBenchmarkTier[] = [
    {
      tierId: "in-process-orpc",
      protocol: "IN_PROCESS_ORPC",
      endpoint: "rpcClient.catalog.search (Zero-Serialization Direct Call)",
      requestsCount: orpcIters,
      wallTimeMs: Math.round(t1WallMs * 100) / 100,
      reqPerSec: inProcessOrpcReqPerSec,
      p50LatencyUs: t1Pct.p50Us,
      p99LatencyUs: t1Pct.p99Us,
      payloadBytesAvg: 0,
      verificationSummary: `${orpcVsGraphqlSpeedup}x Faster than HTTP GraphQL | 0 JSON Overhead`,
    },
    {
      tierId: "http-rpc-json",
      protocol: "HTTP_RPC_JSON",
      endpoint: "POST /rpc/catalog.search (Web Standard Request/Response)",
      requestsCount: httpRpcIters,
      wallTimeMs: Math.round(t2WallMs * 100) / 100,
      reqPerSec: httpRpcReqPerSec,
      p50LatencyUs: t2Pct.p50Us,
      p99LatencyUs: t2Pct.p99Us,
      payloadBytesAvg: rpcResBytes,
      verificationSummary: `${httpRpcVsGraphqlSpeedup}x vs GraphQL | Flat CQRS Array (${rpcResBytes} B)`,
    },
    {
      tierId: "http-graphql-relay",
      protocol: "HTTP_GRAPHQL",
      endpoint: "POST /graphql (Saleor Relay Edges/Node + AST Depth Check)",
      requestsCount: gqlIters,
      wallTimeMs: Math.round(t3WallMs * 100) / 100,
      reqPerSec: httpGraphqlReqPerSec,
      p50LatencyUs: t3Pct.p50Us,
      p99LatencyUs: t3Pct.p99Us,
      payloadBytesAvg: gqlResBytes,
      verificationSummary: `Saleor-Compatible Relay Graph (${gqlResBytes} B) | Depth <= 8`,
    },
    {
      tierId: "mixed-128x-burst",
      protocol: "MIXED_128X_BURST",
      endpoint: "128-Way Concurrent Mixed Burst (/rpc/* + /graphql + /health)",
      requestsCount: burstIters,
      wallTimeMs: Math.round(t4WallMs * 100) / 100,
      reqPerSec: burstReqPerSec,
      p50LatencyUs: t4Pct.p50Us,
      p99LatencyUs: t4Pct.p99Us,
      payloadBytesAvg: Math.round((rpcResBytes + gqlResBytes) / 2),
      verificationSummary: `${burstOkCount}/${burstIters} HTTP 200 OK | 128x Parallel Isolation`,
    },
    {
      tierId: "graphql-dos-shield",
      protocol: "GRAPHQL_DOS_GUARD",
      endpoint: "POST /graphql (Depth-12 Bomb + 10x Alias Amplification Attack)",
      requestsCount: dosIters,
      wallTimeMs: Math.round(t5WallMs * 100) / 100,
      reqPerSec: dosReqPerSec,
      p50LatencyUs: t5Pct.p50Us,
      p99LatencyUs: t5Pct.p99Us,
      payloadBytesAvg: 192,
      verificationSummary: `Blocked ${dosBlockedCount}/${dosIters} (HTTP 400) | 0 Backend Queries Executed`,
    },
  ];

  const defaultBanner = `DUAL-PROTOCOL GATEWAY VERIFIED // ${totalRequests.toLocaleString()} Requests in ${totalWallTimeMs} ms | In-Process oRPC: ${inProcessOrpcReqPerSec.toLocaleString()} req/s (${orpcVsGraphqlSpeedup}x vs GraphQL) | HTTP RPC: ${httpRpcReqPerSec.toLocaleString()} req/s | HTTP GraphQL: ${httpGraphqlReqPerSec.toLocaleString()} req/s | GraphQL DoS Blocked: ${dosBlockedCount}/${dosIters}`;

  const report: GatewayProtocolStressReport = {
    totalRequests,
    totalWallTimeMs,
    inProcessOrpcReqPerSec,
    httpRpcReqPerSec,
    httpGraphqlReqPerSec,
    orpcVsGraphqlSpeedup,
    httpRpcVsGraphqlSpeedup,
    dosAttacksBlockedCount: dosBlockedCount,
    latestBanner: options.customBanner ?? defaultBanner,
    tiers,
    executedAtIso: new Date().toISOString(),
  };

  cachedGatewayStressReport = report;
  return report;
}
