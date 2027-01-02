/**
 * Strongly-Typed Headless Commerce RPC & MCP Client (`@super-ecommerce/admin-spa`).
 *
 * Talks to `/rpc/*`, `/mcp`, and `/healthz` with zero floating-point money conversions:
 * all monetary wire fields remain stringified `MinorUnits` (`"28000"`) and are parsed
 * via `BigInt` in `src/lib/money.ts`.
 */

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HealthProbeDto {
  readonly status: string;
  readonly version: string;
  readonly engine: string;
  readonly database: string;
  readonly pgVersion: string | null;
  readonly protocols: readonly string[];
  readonly timestamp: string;
}

export interface LedgerAccountBalanceDto {
  readonly accountCode: string;
  readonly normalBalance: "DEBIT" | "CREDIT";
  readonly debitTotal: string;
  readonly creditTotal: string;
  readonly netBalance: string;
}

export interface TrialBalanceDto {
  readonly currencyCode: string;
  readonly accounts: readonly LedgerAccountBalanceDto[];
  readonly grandTotalDebits: string;
  readonly grandTotalCredits: string;
  readonly isBalanced: boolean;
}

export interface SkuRevenueAnalyticsDto {
  readonly variantId: string;
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly orderCount: number;
  readonly unitsSold: number;
  readonly totalNetAmount: string;
  readonly totalTaxAmount: string;
  readonly totalDiscountAmount: string;
  readonly totalGrossAmount: string;
}

export interface OrderLineDto {
  readonly lineId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly isGift?: boolean;
  readonly effectiveBaseUnitPrice: string;
  readonly totalNetAmount: string;
  readonly totalTaxAmount: string;
  readonly totalGrossAmount: string;
}

export interface OrderSummaryDto {
  readonly orderId: string;
  readonly checkoutId: string;
  readonly channelSlug: string;
  readonly customerId?: string;
  readonly currencyCode: string;
  readonly paymentStatus: string;
  readonly fulfillmentStatus: string;
  readonly totalGrossAmount: string;
  readonly createdAt: string;
  readonly pricing?: {
    readonly currencyCode: string;
    readonly shippingNetAmount: string;
    readonly shippingGrossAmount: string;
    readonly totalNetAmount: string;
    readonly totalTaxAmount: string;
    readonly totalGrossAmount: string;
    readonly lines: readonly OrderLineDto[];
  };
}

export interface OrdersKeysetPageDto {
  readonly items: readonly OrderSummaryDto[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly hasMore: boolean;
}

interface RawHydratedOrderWire {
  readonly order?: {
    readonly orderId: string;
    readonly checkoutId: string;
    readonly channelSlug: string;
    readonly customerId?: string;
    readonly currencyCode: string;
    readonly paymentStatus?: string;
    readonly fulfillmentStatus?: string;
    readonly pricing: NonNullable<OrderSummaryDto["pricing"]>;
    readonly createdAt: string;
  };
  readonly orderId?: string;
  readonly checkoutId?: string;
  readonly channelSlug?: string;
  readonly customerId?: string;
  readonly currencyCode?: string;
  readonly paymentStatus?: string;
  readonly fulfillmentStatus?: string;
  readonly totalGrossAmount?: string;
  readonly pricing?: OrderSummaryDto["pricing"];
  readonly createdAt?: string;
}

function mapWireOrderToSummary(raw: RawHydratedOrderWire): OrderSummaryDto {
  if (raw.order) {
    return {
      orderId: raw.order.orderId,
      checkoutId: raw.order.checkoutId,
      channelSlug: raw.order.channelSlug,
      customerId: raw.order.customerId,
      currencyCode: raw.order.currencyCode,
      paymentStatus: raw.order.paymentStatus ?? "CAPTURED",
      fulfillmentStatus: raw.fulfillmentStatus ?? raw.order.fulfillmentStatus ?? "UNFULFILLED",
      totalGrossAmount: raw.order.pricing.totalGrossAmount,
      createdAt: raw.order.createdAt,
      pricing: raw.order.pricing,
    };
  }
  return {
    orderId: raw.orderId ?? "",
    checkoutId: raw.checkoutId ?? "",
    channelSlug: raw.channelSlug ?? "us-retail",
    customerId: raw.customerId,
    currencyCode: raw.currencyCode ?? "USD",
    paymentStatus: raw.paymentStatus ?? "CAPTURED",
    fulfillmentStatus: raw.fulfillmentStatus ?? "UNFULFILLED",
    totalGrossAmount: raw.totalGrossAmount ?? raw.pricing?.totalGrossAmount ?? "0",
    createdAt: raw.createdAt ?? "",
    pricing: raw.pricing,
  };
}

export interface OrderEditDto {
  readonly editId: string;
  readonly orderId: string;
  readonly editedBy: string;
  readonly reason: string;
  readonly previousGrossAmount: string;
  readonly revisedGrossAmount: string;
  readonly deltaGrossAmount: string;
  readonly settlementKind: "NO_FINANCIAL_DELTA" | "INCREMENTAL_CAPTURE" | "PARTIAL_REFUND";
  readonly createdAt: string;
}

export interface HydratedCartDto {
  readonly cartId: string;
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly customerId?: string;
  readonly guestToken?: string;
  readonly status: string;
  readonly voucherCode?: string;
  readonly lines: readonly {
    readonly lineId: string;
    readonly variantId: string;
    readonly sku: string;
    readonly title: string;
    readonly quantity: number;
    readonly baseUnitPrice: string;
  }[];
  readonly pricing: {
    readonly totalGrossAmount: string;
    readonly totalTaxAmount: string;
  };
  readonly updatedAt: string;
}

export interface PaymentIntentDto {
  readonly paymentIntentId: string;
  readonly checkoutId: string;
  readonly orderId?: string;
  readonly customerId?: string;
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly amount: string;
  readonly amountCapturable: string;
  readonly amountReceived: string;
  readonly amountRefunded: string;
  readonly captureMethod: "automatic" | "manual";
  readonly status: string;
  readonly providerMode: "STRIPE_LIVE_API" | "LOCAL_SIMULATOR";
  readonly nextActionRedirectUrl?: string;
  readonly updatedAt: string;
}

export interface InventorySlotDto {
  readonly warehouseId: string;
  readonly variantId: string;
  readonly priorityRank: number;
  readonly quantityOnHand: number;
  readonly quantityReserved: number;
  readonly quantityAllocated: number;
}

export interface InventoryReservationDto {
  readonly reservationId: string;
  readonly holderId: string;
  readonly warehouseId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly status: string;
  readonly expiresAt: string;
}

export interface OutboxEventDto {
  readonly id: string;
  readonly eventType: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly status: string;
  readonly attempts: number;
  readonly createdAt: string;
}

export interface McpToolDescriptorDto {
  readonly name: string;
  readonly description: string;
}

export interface McpDiagnosticInvocationLogDto {
  readonly invocationId: string;
  readonly toolName: string;
  readonly persona: string;
  readonly latencyUs: number;
  readonly status: "SUCCESS" | "VALIDATION_BLOCKED";
  readonly headlineFinding: string;
  readonly structuredDetails: readonly {
    readonly key: string;
    readonly stepOrTarget: string;
    readonly pass1OrInput: string;
    readonly pass2OrRule: string;
    readonly finalOutcome: string;
    readonly severity: "OK" | "WARN" | "INFO";
  }[];
  readonly executedAtIso: string;
}

export interface PimMaterializedCatalogProjectionDto {
  readonly productSlug: string;
  readonly productName: string;
  readonly channelSlug: string;
  readonly sku: string;
  readonly minEffectivePrice: string;
  readonly isInStock: boolean;
  readonly totalAvailableQty: number;
  readonly mediaUrl: string;
  readonly mergedAttributes: Record<string, unknown>;
}

export interface PimIngestionAuditEntryDto {
  readonly syncId: string;
  readonly systemSource: string;
  readonly exportId: string;
  readonly status: "APPLIED" | "PREFLIGHT_BLOCKED" | "ZERO_DIFF_NOOP";
  readonly durationUs: number;
  readonly familiesCount: number;
  readonly productsCount: number;
  readonly diffPlan?: {
    readonly totalChanges: number;
    readonly entries: readonly {
      readonly stage: string;
      readonly operation: string;
      readonly slug: string;
      readonly summary: string;
    }[];
  };
  readonly issues: readonly string[];
  readonly summary: string;
  readonly materializedProjectionsCount: number;
  readonly executedAtIso: string;
}

export interface PimSyncStatusDto {
  readonly systemSource: string;
  readonly lastSyncIso: string | null;
  readonly materializedProjectionsCount: number;
  readonly auditHistory: readonly PimIngestionAuditEntryDto[];
  readonly materializedProjections: readonly PimMaterializedCatalogProjectionDto[];
}

export interface B2bCompanyDto {
  readonly companyId: string;
  readonly name: string;
  readonly taxId: string;
  readonly taxExemptVerified: boolean;
  readonly paymentTerms: string;
  readonly currencyCode: string;
  readonly creditLimit: string;
  readonly creditUsed: string;
  readonly creditReserved: string;
  readonly contractDiscountBps: number;
}

export interface B2bPurchaseOrderDto {
  readonly poId: string;
  readonly poNumber: string;
  readonly companyId: string;
  readonly companyName: string;
  readonly costCenterName: string;
  readonly buyerName: string;
  readonly buyerRole: string;
  readonly approverName?: string;
  readonly orderId?: string;
  readonly channelSlug: string;
  readonly status: string;
  readonly approvalReasons: readonly string[];
  readonly netTermsDueDays: number;
  readonly pricing: {
    readonly currencyCode: string;
    readonly totalGrossAmount: string;
  };
  readonly reservationExpiresAt?: string;
  readonly createdAt: string;
}

export interface CustomerSummaryDto {
  readonly customerId: string;
  readonly email: string;
  readonly fullName: string;
  readonly defaultChannelSlug: string;
  readonly currencyCode: string;
  readonly storeCreditBalance: string;
  readonly segmentSlugs?: readonly string[];
  readonly createdAt: string;
}

export interface AdminRoleDto {
  readonly roleSlug: string;
  readonly displayName: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly isSystem: boolean;
  readonly updatedAt: string;
}

export interface AdminUserDto {
  readonly adminId: string;
  readonly email: string;
  readonly displayName: string;
  readonly roleSlug: string;
  readonly isActive: boolean;
  readonly permissions: readonly string[];
}

export interface AdminAuditLogDto {
  readonly id: string;
  readonly actorEmail: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly details: Record<string, unknown>;
  readonly createdAt: string;
}

export interface ChannelConfigDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly currencyCode: string;
  readonly defaultCountry: string;
  readonly defaultLocale?: string;
  readonly supportedLocales?: readonly string[];
  readonly primaryHost?: string | null;
  readonly freeShippingThresholdMinor?: string | null;
  readonly taxInclusionMode: "TAX_EXCLUSIVE" | "TAX_INCLUSIVE";
  readonly stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES" | "SHIPPING_ZONE_INTERSECTION";
  readonly allocationStrategy: "PRIORITIZE_RANK_ORDER" | "MINIMIZE_SPLIT_THEN_HIGH_STOCK";
  readonly reservationTtlSeconds: number;
  readonly isActive: boolean;
}

export interface VoucherDto {
  readonly code: string;
  readonly discountType: "PERCENTAGE" | "FIXED";
  readonly discountValue: string;
  readonly channelSlug: string | null;
  readonly minOrderAmount: string;
  readonly usageLimit: number | null;
  readonly usedCount: number;
  readonly perCustomerLimit?: number | null;
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
  readonly applicableCategorySlugs?: readonly string[];
  readonly excludedProductSlugs?: readonly string[];
  readonly eligibleGroupSlugs?: readonly string[];
  readonly isActive: boolean;
  readonly updatedAt: string;
}

export interface VoucherRedemptionDto {
  readonly id: string;
  readonly voucherCode: string;
  readonly redeemerKey: string;
  readonly customerId: string | null;
  readonly guestEmail: string | null;
  readonly checkoutId: string;
  readonly orderId: string | null;
  readonly status: "CONSUMED" | "RELEASED";
  readonly createdAt: string;
}

export interface AdminMediaAssetDto {
  readonly assetId: string;
  readonly storageKey: string;
  readonly publicUrl: string;
  readonly mimeType: string;
  readonly byteSize: string;
  readonly productId?: string;
  readonly variantId?: string;
  readonly altText?: string;
  readonly sortOrder: number;
  readonly isPrimary: boolean;
  readonly createdAt: string;
}

export interface AdminProductSummaryDto {
  readonly productId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly taxClassSlug: string;
  readonly primaryImageUrl: string | null;
  readonly variants: readonly {
    readonly variantId: string;
    readonly sku: string;
    readonly name: string;
    readonly weightGrams: number;
    readonly availableQuantity: number;
    readonly listings: readonly {
      readonly channelSlug: string;
      readonly currencyCode: string;
      readonly priceAmount: string;
      readonly costAmount: string | null;
      readonly isPublished: boolean;
    }[];
  }[];
  readonly mediaAssets: readonly AdminMediaAssetDto[];
  readonly updatedAt: string;
}

export interface CategoryTreeNodeDto {
  readonly id: string;
  readonly parentId: string | null;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly children: readonly CategoryTreeNodeDto[];
}

export interface CollectionDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly channelSlugs: readonly string[];
  readonly isActive: boolean;
}

export interface ShippingMethodDto {
  readonly id: string;
  readonly channelSlug: string;
  readonly code: string;
  readonly carrier: string;
  readonly serviceName: string;
  readonly countries: readonly string[];
  readonly pricingType: "FLAT" | "WEIGHT_TIERED" | "ORDER_VALUE_TIERED";
  readonly baseAmountMinor: string;
  readonly freeShippingMinOrderMinor?: string;
  readonly estimatedDaysMin?: number;
  readonly estimatedDaysMax?: number;
  readonly isActive: boolean;
}

export interface TaxClassDto {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
}

export interface TaxRateDto {
  readonly id: string;
  readonly channelSlug: string;
  readonly countryCode: string;
  readonly regionCode?: string;
  readonly postalPrefix?: string;
  readonly taxClassSlug: string;
  readonly rateBps: number;
  readonly taxShipping: boolean;
  readonly priority: number;
  readonly isActive: boolean;
}

export interface NotificationDeliveryDto {
  readonly id: string;
  readonly eventType: string;
  readonly channel: "EMAIL" | "SMS";
  readonly providerId: string;
  readonly recipient: string;
  readonly locale: string;
  readonly subject: string;
  readonly status: "SENT" | "FAILED" | "SKIPPED";
  readonly providerMessageId: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

export interface FxRateDto {
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly rateMicros: string;
  readonly source: string;
  readonly effectiveAt: string;
  readonly updatedAt: string;
}

export interface B2cBusinessMetricsDto {
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly orderCount: number;
  readonly cancelledOrderCount: number;
  readonly returnedOrderCount: number;
  readonly guestOrderCount: number;
  readonly memberOrderCount: number;
  readonly gmvGrossMinor: string;
  readonly netSalesMinor: string;
  readonly refundedGrossMinor: string;
  readonly aovMinor: string;
  readonly totalCartsCount: number;
  readonly checkedOutCartsCount: number;
  readonly conversionRateBps: number;
  readonly returnRateBps: number;
  readonly estimatedGrossMarginBps: number | null;
  readonly computedAtIso: string;
}

export interface OrderFulfillmentDto {
  readonly fulfillmentId: string;
  readonly orderId: string;
  readonly warehouseId: string;
  readonly trackingNumber?: string;
  readonly trackingUrl?: string;
  readonly deliveryStatus?: string;
  readonly carrier?: string;
  readonly status: string;
  readonly shippedAt?: string;
  readonly lines: readonly {
    readonly lineId: string;
    readonly variantId: string;
    readonly warehouseId: string;
    readonly quantity: number;
  }[];
}

export interface CustomerSegmentDto {
  readonly groupId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly kind: "MANUAL" | "DYNAMIC";
  readonly rule: {
    readonly loyaltyTierIn?: readonly ("BRONZE" | "SILVER" | "GOLD" | "PLATINUM")[];
    readonly minLifetimePoints?: string;
    readonly isB2bMember?: boolean;
  };
  readonly isActive: boolean;
  readonly memberCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CustomerSegmentMemberDto {
  readonly customerId: string;
  readonly email: string;
  readonly fullName: string;
  readonly addedBy: string;
  readonly addedAt: string;
  readonly source: "MANUAL" | "DYNAMIC";
}

export interface PromotionDto {
  readonly id: string;
  readonly name: string;
  readonly type: "CATALOGUE" | "ORDER";
  readonly discountType: "PERCENTAGE" | "FIXED";
  readonly discountValue: string;
  readonly channelSlugs: readonly string[];
  readonly eligibleGroupSlugs?: readonly string[];
  readonly exclusivityGroup?: string | null;
  readonly priority?: number;
  readonly minSubtotalAmount: string;
  readonly isActive: boolean;
}

export interface GiftCardDto {
  readonly giftCardId: string;
  readonly code: string;
  readonly currencyCode: string;
  readonly initialBalanceMinor: string;
  readonly currentBalanceMinor: string;
  readonly issuedToEmail: string | null;
  readonly issuedBy: string | null;
  readonly note: string | null;
  readonly expiresAt: string | null;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CarrierTrackingEventDto {
  readonly eventId: string;
  readonly fulfillmentId: string | null;
  readonly orderId: string | null;
  readonly carrier: string;
  readonly trackingNumber: string;
  readonly deliveryStatus: string;
  readonly location: string | null;
  readonly description: string | null;
  readonly occurredAt: string;
  readonly receivedAt: string;
}

export interface SubscriptionDto {
  readonly subscriptionId: string;
  readonly customerId: string;
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly sku: string;
  readonly productTitle: string;
  readonly quantity: number;
  readonly cycleGrossMinor: string;
  readonly discountBps: number;
  readonly intervalUnit: "WEEK" | "MONTH";
  readonly intervalCount: number;
  readonly status: "ACTIVE" | "PAUSED" | "PAST_DUE" | "CANCELLED";
  readonly nextBillingAt: string;
  readonly failedRenewalAttempts: number;
  readonly maxDunningAttempts: number;
}

export interface InvoiceDto {
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly docType: "INVOICE" | "CREDIT_NOTE";
  readonly status: "ISSUED" | "SENT" | "VOIDED";
  readonly orderId: string;
  readonly parentInvoiceId: string | null;
  readonly channelSlug: string;
  readonly customerId: string | null;
  readonly recipientEmail: string | null;
  readonly currencyCode: string;
  readonly subtotalNetAmount: string;
  readonly discountTotalAmount: string;
  readonly taxTotalAmount: string;
  readonly shippingGrossAmount: string;
  readonly totalGrossAmount: string;
  readonly note: string | null;
  readonly issuedBy: string;
  readonly issuedAt: string;
  readonly dueAt: string | null;
  readonly voidedAt: string | null;
  readonly voidReason: string | null;
}

export function createAdminRpcClient(options?: {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly onUnauthorized?: () => void;
}) {
  const baseUrl = (options?.baseUrl ?? "").replace(/\/$/, "");
  const fetchFn: FetchLike = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const notifyUnauthorized = () => {
    options?.onUnauthorized?.();
  };

  async function callRpc<TData>(procedure: string, payload: Record<string, unknown> = {}): Promise<TData> {
    const res = await fetchFn(`${baseUrl}/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      notifyUnauthorized();
    }
    const body = (await res.json().catch(() => ({ ok: false }))) as {
      ok: boolean;
      data?: TData;
      error?: string;
    };
    if (!res.ok || !body.ok) {
      throw new Error(body.error ?? `RPC ${procedure} failed with HTTP ${res.status}`);
    }
    return body.data as TData;
  }

  return {
    getHealth: async (): Promise<HealthProbeDto> => {
      const res = await fetchFn(`${baseUrl}/healthz`);
      if (!res.ok) throw new Error(`Health check failed: HTTP ${res.status}`);
      return (await res.json()) as HealthProbeDto;
    },
    getMetricsText: async (): Promise<string> => {
      const res = await fetchFn(`${baseUrl}/metrics`);
      if (res.status === 401) {
        notifyUnauthorized();
      }
      if (!res.ok) throw new Error(`Metrics fetch failed: HTTP ${res.status}`);
      return await res.text();
    },
    ledger: {
      getTrialBalance: (currencyCode = "USD") =>
        callRpc<TrialBalanceDto>("ledger.getTrialBalance", { currencyCode }),
    },
    orders: {
      list: async (params: {
        limit?: number;
        cursor?: string;
        direction?: "next" | "prev";
        q?: string;
        paymentStatus?: string;
      } = {}): Promise<OrdersKeysetPageDto> => {
        const rawPage = await callRpc<{
          items: readonly RawHydratedOrderWire[];
          nextCursor: string | null;
          prevCursor: string | null;
          hasMore: boolean;
        }>("orders.list", params);
        return {
          ...rawPage,
          items: rawPage.items.map(mapWireOrderToSummary),
        };
      },
      get: async (orderId: string): Promise<OrderSummaryDto> => {
        const raw = await callRpc<RawHydratedOrderWire>("orders.get", { orderId });
        return mapWireOrderToSummary(raw);
      },
      analyticsBySku: (channelSlug?: string) =>
        callRpc<readonly SkuRevenueAnalyticsDto[]>(
          "orders.analyticsBySku",
          channelSlug ? { channelSlug } : {}
        ),
      listEdits: (orderId?: string) =>
        callRpc<readonly OrderEditDto[]>("orders.listEdits", orderId ? { orderId } : {}),
      edit: (params: {
        idempotencyKey: string;
        input: {
          editId: string;
          orderId: string;
          editedBy: string;
          reason: string;
          paymentTokenForIncrementalCapture?: string;
          revisedShippingBaseAmount?: string;
          lineMutations: readonly {
            lineId: string;
            variantId?: string;
            quantity: number;
            baseUnitPrice?: string;
            taxRateBps?: number;
          }[];
        };
      }) =>
        callRpc<{ status: string; output?: OrderEditDto; error?: string }>("orders.edit", params),
      fulfill: (params: {
        idempotencyKey: string;
        input: {
          orderId: string;
          warehouseId?: string;
          lines?: readonly { readonly lineId: string; readonly quantity: number; readonly warehouseId?: string }[];
          trackingNumber?: string;
          trackingUrl?: string;
          carrier?: string;
        };
      }) =>
        callRpc<{
          status: string;
          output?: { fulfillmentId: string; orderFulfillmentStatusAfter?: string };
          error?: string;
        }>("orders.fulfill", params),
      listFulfillments: (orderId: string) =>
        callRpc<readonly OrderFulfillmentDto[]>("orders.listFulfillments", { orderId }),
      cancel: (params: {
        idempotencyKey: string;
        input: {
          orderId: string;
          reason?: string;
        };
      }) =>
        callRpc<{ status: string; output?: { status: string; releasedStockUnits: number }; error?: string }>(
          "orders.cancel",
          params
        ),
    },
    rma: {
      processReturn: (params: {
        idempotencyKey: string;
        input: {
          rmaId: string;
          orderId: string;
          reason?: string;
          linesToReturn: readonly {
            lineId: string;
            quantity: number;
            condition?: "RESELLABLE" | "DAMAGED_QUARANTINE";
          }[];
        };
      }) => callRpc<{ status: string; output?: unknown }>("rma.processReturn", params),
      listRequests: (status?: "REQUESTED" | "APPROVED" | "REJECTED" | "REFUNDED") =>
        callRpc<readonly {
          readonly requestId: string;
          readonly orderId: string;
          readonly customerId: string;
          readonly requestType: "CANCEL" | "RETURN";
          readonly status: "REQUESTED" | "APPROVED" | "REJECTED" | "REFUNDED";
          readonly reason: string;
          readonly lines: readonly { readonly lineId: string; readonly quantity: number }[];
          readonly resolutionNote?: string;
          readonly resolvedBy?: string;
          readonly createdAt: string;
        }[]>("rma.listRequests", status ? { status } : {}),
      decideRequest: (params: {
        requestId: string;
        decision: "APPROVED" | "REJECTED";
        resolutionNote?: string;
      }) =>
        callRpc<{ readonly requestId: string; readonly status: string }>(
          "rma.decideRequest",
          params
        ),
      executeRequest: (params: {
        requestId: string;
        resolutionNote?: string;
        conditionOverride?: "RESELLABLE" | "DAMAGED_QUARANTINE";
        restockingFeeBps?: number;
        refundShipping?: boolean;
      }) =>
        callRpc<{
          readonly request: { readonly requestId: string; readonly status: string };
          readonly workflowStatus: string;
          readonly alreadyExecuted?: boolean;
        }>("rma.executeRequest", params),
    },
    carts: {
      listRecent: (limit = 25) => callRpc<readonly HydratedCartDto[]>("carts.listRecent", { limit }),
    },
    payments: {
      listRecent: (limit = 25) =>
        callRpc<readonly PaymentIntentDto[]>("payments.listRecent", { limit }),
      complete3ds: (paymentIntentId: string) =>
        callRpc<PaymentIntentDto>("payments.complete3ds", { paymentIntentId }),
      captureIntent: (paymentIntentId: string) =>
        callRpc<PaymentIntentDto>("payments.captureIntent", { paymentIntentId }),
    },
    inventory: {
      listSlots: (limit = 50) =>
        callRpc<readonly InventorySlotDto[]>("inventory.listSlots", { limit }),
      listReservations: (status?: string) =>
        callRpc<readonly InventoryReservationDto[]>(
          "inventory.listReservations",
          status ? { status } : {}
        ),
      adjustSlot: (params: {
        warehouseId: string;
        variantId: string;
        quantityOnHand: number;
        priorityRank?: number;
      }) => callRpc<InventorySlotDto>("inventory.adjustSlot", params),
      reapExpired: () =>
        callRpc<{
          stockReap: { reapedReservationCount: number; totalUnitsReleased: number };
        }>("inventory.reapExpiredReservations", {}),
    },
    outbox: {
      listPending: (limit = 30) =>
        callRpc<readonly OutboxEventDto[]>("outbox.listPending", { limit }),
    },
    workflow: {
      recoverOrphans: () =>
        callRpc<{ scannedCount: number; recoveredCount: number }>("workflow.recoverOrphans", {}),
    },
    mcp: {
      listToolsJsonRpc: async () => {
        const res = await fetchFn(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        const body = (await res.json()) as { result?: { tools: McpToolDescriptorDto[] } };
        return body.result?.tools ?? [];
      },
      callToolJsonRpc: async (name: string, args: Record<string, unknown>) => {
        const res = await fetchFn(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as Record<string, unknown>;
      },
      listLogs: (limit = 25) =>
        callRpc<readonly McpDiagnosticInvocationLogDto[]>("mcp.listLogs", { limit }),
    },
    pim: {
      getSyncStatus: () => callRpc<PimSyncStatusDto>("pim.getSyncStatus"),
      syncSample: (simulateFault = false) =>
        callRpc<{
          ok: boolean;
          audit: PimIngestionAuditEntryDto;
          materializedProjections: readonly PimMaterializedCatalogProjectionDto[];
        }>("pim.sync", { simulateFault }),
      ingestPayload: (payload: Record<string, unknown>) =>
        callRpc<{
          ok: boolean;
          audit: PimIngestionAuditEntryDto;
          materializedProjections: readonly PimMaterializedCatalogProjectionDto[];
        }>("pim.sync", { payload }),
      preview: (payload?: Record<string, unknown>) =>
        callRpc<{
          ok: boolean;
          issues: readonly string[];
          plan?: { totalChanges: number };
          durationUs: number;
        }>("pim.preview", payload ? { payload } : {}),
      listLogs: (limit = 10) =>
        callRpc<readonly PimIngestionAuditEntryDto[]>("pim.listLogs", { limit }),
      listProjections: () =>
        callRpc<readonly PimMaterializedCatalogProjectionDto[]>("pim.listProjections"),
    },
    b2b: {
      listCompanies: () => callRpc<readonly B2bCompanyDto[]>("b2b.listCompanies"),
      listPurchaseOrders: (limit = 30) =>
        callRpc<readonly B2bPurchaseOrderDto[]>("b2b.listPurchaseOrders", { limit }),
      decidePo: (params: {
        idempotencyKey: string;
        poId: string;
        approverId: string;
        decision: "APPROVE" | "REJECT";
      }) =>
        callRpc<{ purchaseOrder: B2bPurchaseOrderDto; order?: { orderId: string } }>(
          "b2b.decidePo",
          params
        ),
    },
    customers: {
      list: (limit = 50) => callRpc<readonly CustomerSummaryDto[]>("customers.list", { limit }),
      addStoreCredit: (params: {
        customerId: string;
        amount: string;
        currencyCode?: string;
        reason: string;
      }) => callRpc<{ balanceAfter: string }>("customers.addStoreCredit", params),
      exportGdprData: (customerId: string) =>
        callRpc<Record<string, unknown>>("customers.adminExportGdpr", { customerId }),
      anonymizeGdprAccount: (params: { customerId: string; reason: string }) =>
        callRpc<{
          readonly customerId: string;
          readonly scrubbedOrdersCount?: number;
          readonly anonymizedEmail?: string;
        }>("customers.adminAnonymizeGdpr", params),
      getSegments: (customerId: string) =>
        callRpc<{ customerId: string; segmentSlugs: readonly string[] }>(
          "customers.getSegments",
          { customerId }
        ),
    },
    segments: {
      list: () => callRpc<readonly CustomerSegmentDto[]>("segments.list", {}),
      upsert: (params: {
        groupId?: string;
        slug: string;
        name: string;
        description?: string | null;
        kind: "MANUAL" | "DYNAMIC";
        rule?: {
          loyaltyTierIn?: readonly ("BRONZE" | "SILVER" | "GOLD" | "PLATINUM")[];
          minLifetimePoints?: string;
          isB2bMember?: boolean;
        };
        isActive?: boolean;
      }) => callRpc<CustomerSegmentDto>("segments.upsert", params),
      remove: (groupId: string) =>
        callRpc<{ deleted: boolean }>("segments.delete", { groupId }),
      getMembers: (groupId: string) =>
        callRpc<readonly CustomerSegmentMemberDto[]>("segments.getMembers", { groupId }),
      addMembers: (params: { groupId: string; customerIds: readonly string[] }) =>
        callRpc<{ addedCount: number }>("segments.addMembers", params),
      removeMember: (params: { groupId: string; customerId: string }) =>
        callRpc<{ removed: boolean }>("segments.removeMember", params),
    },
    rbac: {
      listRoles: () => callRpc<readonly AdminRoleDto[]>("rbac.listRoles"),
      listUsers: () => callRpc<readonly AdminUserDto[]>("rbac.listUsers"),
      listAuditLogs: (limit = 30) =>
        callRpc<readonly AdminAuditLogDto[]>("rbac.listAuditLogs", { limit }),
      upsertRole: (params: {
        roleSlug: string;
        displayName: string;
        description?: string;
        permissions: readonly string[];
      }) => callRpc<AdminRoleDto>("rbac.upsertRole", params),
    },
    channels: {
      list: (includeInactive = false) =>
        callRpc<readonly ChannelConfigDto[]>("channels.list", { includeInactive }),
      upsert: (params: {
        slug: string;
        name: string;
        currencyCode: string;
        defaultCountry: string;
        taxInclusionMode?: "TAX_EXCLUSIVE" | "TAX_INCLUSIVE";
        stockAvailabilityMode?: "DIRECT_CHANNEL_WAREHOUSES" | "SHIPPING_ZONE_INTERSECTION";
        allocationStrategy?: "PRIORITIZE_RANK_ORDER" | "MINIMIZE_SPLIT_THEN_HIGH_STOCK";
        reservationTtlSeconds?: number;
        isActive?: boolean;
      }) => callRpc<ChannelConfigDto>("channels.upsert", params),
    },
    discounts: {
      listVouchers: (limit = 50) =>
        callRpc<readonly VoucherDto[]>("discounts.listVouchers", { limit }),
      listVoucherRedemptions: (voucherCode?: string, limit = 50) =>
        callRpc<readonly VoucherRedemptionDto[]>("discounts.listVoucherRedemptions", {
          ...(voucherCode ? { voucherCode } : {}),
          limit,
        }),
      upsertVoucher: (params: {
        code: string;
        discountType: "PERCENTAGE" | "FIXED";
        discountValue: string;
        channelSlug?: string | null;
        minOrderAmount?: string;
        usageLimit?: number | null;
        perCustomerLimit?: number | null;
        startsAt?: string | null;
        endsAt?: string | null;
        applicableCategorySlugs?: readonly string[];
        excludedProductSlugs?: readonly string[];
        eligibleGroupSlugs?: readonly string[];
        isActive?: boolean;
      }) => callRpc<VoucherDto>("discounts.upsertVoucher", params),
      toggleVoucher: (code: string) =>
        callRpc<VoucherDto>("discounts.toggleVoucher", { code }),
      listPromotions: (limit = 50) =>
        callRpc<readonly PromotionDto[]>("discounts.listPromotions", { limit }),
      upsertPromotion: (params: {
        id: string;
        name: string;
        type: "CATALOGUE" | "ORDER";
        discountType: "PERCENTAGE" | "FIXED";
        discountValue: string;
        channelSlugs?: readonly string[];
        eligibleGroupSlugs?: readonly string[];
        exclusivityGroup?: string | null;
        priority?: number;
        minSubtotalAmount?: string;
        isActive?: boolean;
      }) => callRpc<PromotionDto>("discounts.upsertPromotion", params),
      togglePromotion: (id: string) =>
        callRpc<PromotionDto>("discounts.togglePromotion", { id }),
    },
    catalogAdmin: {
      listProducts: (params?: { q?: string; limit?: number }) =>
        callRpc<readonly AdminProductSummaryDto[]>("catalogAdmin.listProducts", params ?? {}),
      upsertProduct: (params: {
        slug: string;
        name: string;
        description?: string;
        taxClassSlug?: string;
        variant: { sku: string; name: string; weightGrams?: number };
        channelListing: {
          channelSlug: string;
          priceAmount: string;
          costAmount?: string | null;
          isPublished?: boolean;
        };
      }) => callRpc<AdminProductSummaryDto>("catalogAdmin.upsertProduct", params),
    },
    media: {
      createPresignedUpload: (params: {
        filename: string;
        mimeType: string;
        maxBytes: number;
        prefix?: string;
      }) =>
        callRpc<{
          providerId: string;
          storageKey: string;
          uploadUrl: string;
          publicUrl: string;
          expiresAt: string;
          headers?: Record<string, string>;
        }>("media.createPresignedUpload", params),
      registerAsset: (params: {
        storageKey: string;
        publicUrl: string;
        mimeType: string;
        byteSize: string;
        productId?: string;
        altText?: string;
        sortOrder?: number;
        isPrimary?: boolean;
      }) => callRpc<AdminMediaAssetDto>("media.registerAsset", params),
      listAssets: (productId?: string) =>
        callRpc<readonly AdminMediaAssetDto[]>(
          "media.listAssets",
          productId ? { productId } : {}
        ),
      reorderAssets: (params: {
        productId: string;
        orderedAssetIds: readonly string[];
        primaryAssetId?: string;
      }) => callRpc<readonly AdminMediaAssetDto[]>("media.reorderAssets", params),
    },
    taxonomy: {
      getCategoryTree: (locale?: string) =>
        callRpc<readonly CategoryTreeNodeDto[]>(
          "taxonomy.getCategoryTree",
          locale ? { locale } : {}
        ),
      upsertCategory: (params: {
        id?: string;
        parentId?: string | null;
        slug: string;
        name: string;
        description?: string;
        sortOrder?: number;
        isActive?: boolean;
      }) => callRpc<CategoryTreeNodeDto>("taxonomy.upsertCategory", params),
      assignProductCategories: (productId: string, categoryIds: readonly string[]) =>
        callRpc<{ productId: string; categoryIds: readonly string[] }>(
          "taxonomy.assignProductCategories",
          { productId, categoryIds }
        ),
      listCollections: (locale?: string) =>
        callRpc<readonly CollectionDto[]>(
          "taxonomy.listCollections",
          locale ? { locale } : {}
        ),
      upsertCollection: (params: {
        id?: string;
        slug: string;
        name: string;
        description?: string;
        channelSlugs?: readonly string[];
        isActive?: boolean;
      }) => callRpc<CollectionDto>("taxonomy.upsertCollection", params),
      assignCollectionProducts: (
        collectionId: string,
        items: readonly { readonly productId: string; readonly pinnedRank?: number }[]
      ) =>
        callRpc<{ collectionId: string; count: number }>(
          "taxonomy.assignCollectionProducts",
          { collectionId, items }
        ),
    },
    i18n: {
      upsertTranslation: (params: {
        entityType: "PRODUCT" | "VARIANT" | "CATEGORY" | "COLLECTION";
        entityId: string;
        locale: string;
        fields: Record<string, string>;
      }) => callRpc<unknown>("i18n.upsertTranslation", params),
      listTranslations: (
        entityType: "PRODUCT" | "VARIANT" | "CATEGORY" | "COLLECTION",
        entityId: string
      ) =>
        callRpc<readonly { locale: string; fields: Record<string, string> }[]>(
          "i18n.listTranslations",
          { entityType, entityId }
        ),
    },
    sites: {
      updateChannelConfig: (params: {
        slug: string;
        defaultLocale?: string;
        supportedLocales?: readonly string[];
        primaryHost?: string | null;
        freeShippingThresholdMinor?: string | null;
      }) => callRpc<unknown>("sites.updateChannelConfig", params),
    },
    shipping: {
      listMethods: (channelSlug?: string, includeInactive = true) =>
        callRpc<readonly ShippingMethodDto[]>("shipping.listMethods", {
          ...(channelSlug ? { channelSlug } : {}),
          includeInactive,
        }),
      upsertMethod: (params: {
        channelSlug: string;
        code: string;
        carrier: string;
        serviceName: string;
        countries?: readonly string[];
        pricingType?: "FLAT" | "WEIGHT_TIERED" | "ORDER_VALUE_TIERED";
        baseAmountMinor: string;
        freeShippingMinOrderMinor?: string | null;
        estimatedDaysMin?: number | null;
        estimatedDaysMax?: number | null;
        isActive?: boolean;
      }) => callRpc<ShippingMethodDto>("shipping.upsertMethod", params),
    },
    tax: {
      listClasses: () => callRpc<readonly TaxClassDto[]>("tax.listClasses"),
      upsertClass: (params: { slug: string; name: string; description?: string }) =>
        callRpc<TaxClassDto>("tax.upsertClass", params),
      listRates: (channelSlug?: string, includeInactive = true) =>
        callRpc<readonly TaxRateDto[]>("tax.listRates", {
          ...(channelSlug ? { channelSlug } : {}),
          includeInactive,
        }),
      upsertRate: (params: {
        id?: string;
        channelSlug: string;
        countryCode: string;
        regionCode?: string | null;
        postalPrefix?: string | null;
        taxClassSlug?: string;
        rateBps: number;
        taxShipping?: boolean;
        priority?: number;
        isActive?: boolean;
      }) => callRpc<TaxRateDto>("tax.upsertRate", params),
    },
    notifications: {
      listDeliveries: (limit = 50) =>
        callRpc<readonly NotificationDeliveryDto[]>("notifications.listDeliveries", { limit }),
      sendTest: (params: {
        recipient: string;
        locale?: string;
        subject?: string;
        message?: string;
      }) => callRpc<NotificationDeliveryDto>("notifications.sendTest", params),
    },
    analytics: {
      getB2cMetrics: (params?: { channelSlug?: string; currencyCode?: string }) =>
        callRpc<B2cBusinessMetricsDto>("analytics.getB2cMetrics", params ?? {}),
    },
    fx: {
      listRates: (baseCurrency?: string) =>
        callRpc<readonly FxRateDto[]>("fx.listRates", baseCurrency ? { baseCurrency } : {}),
      upsertRate: (params: {
        baseCurrency: string;
        quoteCurrency: string;
        rateMicros: string;
        source?: string;
      }) => callRpc<FxRateDto>("fx.upsertRate", params),
    },
    giftCards: {
      list: (limit = 50) => callRpc<readonly GiftCardDto[]>("giftCards.list", { limit }),
      issue: (params: {
        code?: string;
        currencyCode: string;
        initialBalanceMinor: string;
        issuedToEmail?: string;
        note?: string;
        expiresAt?: string;
        locale?: string;
      }) => callRpc<GiftCardDto>("giftCards.issue", params),
      toggle: (giftCardId: string) => callRpc<GiftCardDto>("giftCards.toggle", { giftCardId }),
    },
    fulfillments: {
      listTrackingEvents: (params: {
        orderId?: string;
        fulfillmentId?: string;
        trackingNumber?: string;
        limit?: number;
      }) => callRpc<readonly CarrierTrackingEventDto[]>("fulfillments.listTrackingEvents", params),
    },
    subscriptions: {
      listAll: (limit = 50) =>
        callRpc<readonly SubscriptionDto[]>("subscriptions.listAll", { limit }),
      runRenewalsNow: (limit = 25) =>
        callRpc<{
          scannedCount: number;
          renewedCount: number;
          dunningRetryCount: number;
          cancelledAfterDunningCount: number;
          orderIds: readonly string[];
        }>("subscriptions.runRenewalsNow", { limit }),
    },
    invoices: {
      list: (params?: { orderId?: string; docType?: "INVOICE" | "CREDIT_NOTE"; q?: string; limit?: number }) =>
        callRpc<readonly InvoiceDto[]>("invoices.list", params ?? {}),
      get: (invoiceId: string) => callRpc<InvoiceDto>("invoices.get", { invoiceId }),
      issue: (params: {
        orderId: string;
        recipientEmail?: string;
        dueAtIso?: string;
        note?: string;
        buyerTaxId?: string;
      }) => callRpc<InvoiceDto>("invoices.issue", params),
      issueCreditNote: (params: {
        orderId: string;
        parentInvoiceId?: string;
        amountGrossMinor?: string;
        reason: string;
      }) => callRpc<InvoiceDto>("invoices.issueCreditNote", params),
      void: (params: { invoiceId: string; reason: string }) =>
        callRpc<InvoiceDto>("invoices.void", params),
    },
    reviews: {
      listAll: (status?: "PENDING" | "PUBLISHED" | "REJECTED", limit = 100) =>
        callRpc<
          readonly {
            readonly reviewId: string;
            readonly productId: string;
            readonly orderId?: string;
            readonly customerId: string;
            readonly authorName: string;
            readonly rating: number;
            readonly title: string;
            readonly body: string;
            readonly isVerifiedPurchase: boolean;
            readonly status: "PENDING" | "PUBLISHED" | "REJECTED";
            readonly createdAt: string;
          }[]
        >("reviews.listAll", status ? { status, limit } : { limit }),
      moderate: (params: { reviewId: string; status: "PENDING" | "PUBLISHED" | "REJECTED" }) =>
        callRpc<{ readonly reviewId?: string; readonly status?: string }>(
          "reviews.moderate",
          params
        ),
    },
    loyalty: {
      listAccounts: (limit = 100) =>
        callRpc<
          readonly {
            readonly customerId: string;
            readonly pointsBalance: string;
            readonly lifetimePointsEarned: string;
            readonly tier: string;
            readonly updatedAt: string;
          }[]
        >("loyalty.listAccounts", { limit }),
      earnPoints: (params: {
        customerId: string;
        basePoints: string;
        applyTierMultiplier?: boolean;
        entryType?: "EARN_ORDER" | "EARN_BONUS" | "ADJUSTMENT";
        reason: string;
        idempotencyKey: string;
      }) => callRpc<unknown>("loyalty.earnPoints", params),
    },
    wishlist: {
      getTopProducts: (limit = 20) =>
        callRpc<
          readonly {
            readonly productId: string;
            readonly channelSlug: string;
            readonly saveCount: number;
          }[]
        >("wishlist.getTopProducts", { limit }),
    },
  };
}

export type AdminRpcClient = ReturnType<typeof createAdminRpcClient>;
