/**
 * Autonomous Background Maintenance & Event Relay Daemon (`apps/api/src/worker.ts`).
 *
 * Cleanly separated from stateless HTTP API traffic so horizontal API scaling never duplicates
 * background timers. Coordinates 3 `SKIP LOCKED` / lease-safe PostgreSQL workers:
 * 1. `OutboxRelayWorker`          -> Delivers signed `transactional_outbox_events` with backoff & DLQ
 * 2. `PgReservationTtlReaperService` -> Reclaims expired MSI stock holds & timed-out B2B POs
 * 3. `SagaRecoveryWorker`         -> Resumes or LIFO-compensates orphaned `RUNNING`/`COMPENSATING` Sagas
 */

import { pathToFileURL } from "node:url";
import { OfflinePgPool, PgPool, runMigrations, type PgPoolLike } from "@super-ecommerce/db";
import { PgWorkflowStateStore, SagaRecoveryWorker } from "@super-ecommerce/workflow";
import {
  buildCancelOrderWorkflow,
  buildCompleteCheckoutWorkflow,
  buildEditOrderWorkflow,
  buildFulfillmentDispatchWorkflow,
  buildProcessReturnRefundWorkflow,
  OutboxRelayWorker,
  PgB2bOrganizationService,
  PgB2cGrowthAndComplianceService,
  PgCustomersService,
  PgDoubleEntryLedgerService,
  PgLoyaltyProgramService,
  PgMsiInventoryService,
  PgNotificationDeliveryService,
  PgOrdersRepository,
  PgReservationTtlReaperService,
  PgStripePaymentIntentService,
  PgSubscriptionService,
  PgTransactionalOutboxService,
  type AbandonedCartScanResult,
  type NotificationSenderPort,
  type OutboxDrainSummary,
  type OutboxSubscriber,
  type PaymentGatewayStrategy,
  type ReapReservationsResult,
  type SubscriptionRenewalSweepResult,
} from "@super-ecommerce/core";

export interface BackgroundDaemonOptions {
  readonly pgPool?: PgPoolLike;
  readonly pollIntervalMs?: number;
  readonly outboxSigningSecret?: string;
  readonly outboxSubscribers?: readonly OutboxSubscriber[];
  readonly outboxWebhookUrls?: readonly string[];
  readonly outboxWebhookTimeoutMs?: number;
  readonly outboxFetchImpl?: typeof fetch;
  readonly notificationSender?: NotificationSenderPort;
  readonly enableEmailNotifications?: boolean;
  readonly storefrontBaseUrl?: string;
  readonly paymentGateway?: PaymentGatewayStrategy;
  readonly stripeSecretKey?: string;
  readonly stripeApiBaseUrl?: string;
  readonly stripeFetchImpl?: typeof fetch;
}

export interface BackgroundCycleSummary {
  readonly outbox: OutboxDrainSummary;
  readonly reservationsReaped: ReapReservationsResult;
  readonly sagasRecoveredCount: number;
  readonly abandonedCarts: AbandonedCartScanResult;
  readonly subscriptionsRenewed: SubscriptionRenewalSweepResult;
}

function parseWebhookUrls(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Builds signed HTTP webhook subscribers for `OutboxRelayWorker` so production worker
 * deployments deliver `transactional_outbox_events` with HMAC signatures and backoff.
 */
export function createHttpOutboxSubscribers(params: {
  readonly urls: readonly string[];
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): OutboxSubscriber[] {
  const timeoutMs = Math.max(500, params.timeoutMs ?? 5_000);
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  return params.urls.map((rawUrl, idx) => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`Unsupported outbox webhook protocol '${parsed.protocol}'`);
    }
    const targetUrl = parsed.toString();

    return {
      name: `http-webhook-${idx + 1}`,
      eventPattern: "*",
      async handle(envelope) {
        const res = await fetchFn(targetUrl, {
          method: "POST",
          headers: envelope.headers,
          body: envelope.rawPayloadJson,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          throw new Error(`Outbox webhook '${targetUrl}' responded with HTTP ${res.status}`);
        }
      },
    };
  });
}

function resolveWorkerPgPool(provided?: PgPoolLike): PgPoolLike {
  if (provided) return provided;
  if (process.env["SUPER_PG_USE_WIRE"] === "1") return PgPool.fromEnv();
  if (process.env["NODE_ENV"] === "production") {
    throw new Error(
      "Refusing to start production worker without PostgreSQL: set SUPER_PG_USE_WIRE=1"
    );
  }
  return new OfflinePgPool();
}

export function createBackgroundMaintenanceDaemon(options: BackgroundDaemonOptions = {}) {
  const pgPool = resolveWorkerPgPool(options.pgPool);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 2_000);

  const inventoryService = new PgMsiInventoryService(pgPool);
  const outboxService = new PgTransactionalOutboxService(pgPool);
  const workflowStore = new PgWorkflowStateStore(pgPool);
  const ordersRepository = new PgOrdersRepository(pgPool);
  const customersService = new PgCustomersService(pgPool);
  const paymentIntentService = new PgStripePaymentIntentService({
    pool: pgPool,
    stripeSecretKey: options.stripeSecretKey,
    stripeApiBaseUrl: options.stripeApiBaseUrl,
    fetchImpl: options.stripeFetchImpl,
  });
  const b2bService = new PgB2bOrganizationService({
    pool: pgPool,
    inventoryService,
    outboxService,
    workflowStateStore: workflowStore,
  });

  const defaultPaymentGateway: PaymentGatewayStrategy =
    options.paymentGateway ?? paymentIntentService.asPaymentGatewayStrategy();

  const checkoutWf = buildCompleteCheckoutWorkflow({
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
    storeCreditLedger: customersService,
    pgPool,
  });
  const rmaWf = buildProcessReturnRefundWorkflow({
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
    storeCreditLedger: customersService,
    pgPool,
  });
  const orderEditWf = buildEditOrderWorkflow({
    pgPool,
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
  });
  const fulfillmentWf = buildFulfillmentDispatchWorkflow({
    inventoryService,
    outboxService,
    ordersRepository,
    pgPool,
  });
  const cancelOrderWf = buildCancelOrderWorkflow({
    inventoryService,
    paymentGateway: defaultPaymentGateway,
    outboxService,
    storeCreditLedger: customersService,
    ordersRepository,
    pgPool,
  });

  const notificationService = new PgNotificationDeliveryService({
    pool: pgPool,
    sender: options.notificationSender,
    storefrontBaseUrl: options.storefrontBaseUrl,
  });
  const growthService = new PgB2cGrowthAndComplianceService({
    pool: pgPool,
    outbox: outboxService,
  });
  const subledger = new PgDoubleEntryLedgerService(pgPool);
  const loyaltyService = new PgLoyaltyProgramService({
    pool: pgPool,
    customersService,
    outbox: outboxService,
  });
  const subscriptionService = new PgSubscriptionService({
    pool: pgPool,
    paymentGateway: defaultPaymentGateway,
    ordersRepo: ordersRepository,
    ledger: subledger,
    loyaltyService,
    outbox: outboxService,
  });

  const webhookUrls =
    options.outboxWebhookUrls ?? parseWebhookUrls(process.env["SUPER_OUTBOX_WEBHOOK_URLS"]);
  const baseSubscribers: OutboxSubscriber[] = [
    ...(options.outboxSubscribers ??
      createHttpOutboxSubscribers({
        urls: webhookUrls,
        timeoutMs: options.outboxWebhookTimeoutMs,
        fetchImpl: options.outboxFetchImpl,
      })),
  ];
  const emailEnabled =
    options.enableEmailNotifications ??
    Boolean(
      options.notificationSender ||
        process.env["RESEND_API_KEY"]?.trim() ||
        process.env["SMTP_HOST"]?.trim()
    );
  if (emailEnabled) {
    baseSubscribers.push(notificationService.createOutboxEmailSubscriber());
  }

  const outboxWorker = new OutboxRelayWorker({
    outboxService,
    signingSecret:
      options.outboxSigningSecret ?? process.env["SUPER_OUTBOX_SIGNING_SECRET"],
    subscribers: baseSubscribers,
  });
  const reaperService = new PgReservationTtlReaperService({
    pool: pgPool,
    inventoryService,
    b2bService,
    outboxService,
  });
  const sagaRecovery = new SagaRecoveryWorker({
    store: workflowStore,
    workflows: [checkoutWf, rmaWf, orderEditWf, fulfillmentWf, cancelOrderWf],
  });

  let initialized = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let cycleInFlight = false;

  async function ensureReady(): Promise<void> {
    if (initialized) return;
    await runMigrations(pgPool);
    initialized = true;
  }

  async function runSingleCycle(nowMs = Date.now()): Promise<BackgroundCycleSummary> {
    await ensureReady();
    const subscriptionsRenewed = await subscriptionService.processDueRenewals({ nowMs, limit: 25 });
    const abandonedCarts = await growthService.scanAbandonedCarts({ nowMs });
    const outbox = await outboxWorker.drainBatch({ nowMs, batchSize: 50 });
    const reapReport = await reaperService.reapExpired(nowMs, { limit: 100 });
    const sagaReport = await sagaRecovery.recoverOrphanedRuns({ nowMs, limit: 25 });

    return {
      outbox,
      reservationsReaped: reapReport.stockReap,
      sagasRecoveredCount: sagaReport.recoveredCount,
      abandonedCarts,
      subscriptionsRenewed,
    };
  }

  async function start(): Promise<void> {
    await ensureReady();
    if (timer) return;
    timer = setInterval(() => {
      if (cycleInFlight) return;
      cycleInFlight = true;
      void runSingleCycle()
        .catch((err) => {
          process.stderr.write(
            `[super-ecommerce/worker] cycle error: ${err instanceof Error ? err.message : String(err)}\n`
          );
        })
        .finally(() => {
          cycleInFlight = false;
        });
    }, pollIntervalMs);
    timer.unref?.();
  }

  async function stop(closePool = false): Promise<void> {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (closePool) {
      await pgPool.close();
    }
  }

  return {
    pgPool,
    outboxWorker,
    notificationService,
    growthService,
    subscriptionService,
    reaperService,
    sagaRecovery,
    runSingleCycle,
    start,
    stop,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const daemon = createBackgroundMaintenanceDaemon();
  void daemon.start().then(() => {
    process.stdout.write("[super-ecommerce/worker] Autonomous maintenance daemon started\n");
    const shutdown = () => {
      void daemon.stop(true).finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
