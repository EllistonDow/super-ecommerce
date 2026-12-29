/**
 * Pluggable External I/O Ports (`packages/core/src/ports.ts`).
 *
 * Architectural boundary:
 * - State & security invariants stay inside Core.
 * - Asynchronous external notifications (email/SMS/ERP) subscribe to Transactional Outbox webhooks.
 * - Synchronous vendor integrations (tax, shipping rates, object storage) plug into these zero-dep Ports.
 * - Pure-compute business rules (surcharges, eligibility, discounts) stay in the zero-capability WASM sandbox.
 */

import type { MinorUnits } from "@super-ecommerce/kernel";

export interface NotificationMessage {
  readonly channel: "EMAIL" | "SMS";
  readonly recipient: string;
  readonly templateId: string;
  readonly subject?: string;
  readonly variables: Readonly<Record<string, string | number | boolean>>;
  readonly idempotencyKey?: string;
}

export interface NotificationSenderPort {
  readonly providerId: string;
  send(message: NotificationMessage): Promise<{ readonly messageId: string }>;
}

export interface PresignedUploadResult {
  readonly storageKey: string;
  readonly uploadUrl: string;
  readonly publicUrl: string;
  readonly expiresAt: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ObjectStoragePort {
  readonly providerId: string;
  createPresignedUpload(input: {
    readonly filename: string;
    readonly mimeType: string;
    readonly maxBytes: number;
    readonly prefix?: string;
  }): Promise<PresignedUploadResult>;
}

export interface TaxQuoteRequest {
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly destinationCountry: string;
  readonly destinationRegionCode?: string;
  readonly destinationPostalCode?: string;
  readonly taxClassSlug?: string;
  readonly subtotalNetAmount: MinorUnits;
  readonly shippingNetAmount: MinorUnits;
}

export interface TaxQuoteResult {
  readonly taxRateBps: number;
  readonly totalTaxAmount: MinorUnits;
  readonly providerId: string;
  readonly taxShipping?: boolean;
  readonly matchedRateId?: string;
  readonly taxClassSlug?: string;
}

export interface TaxCalculatorPort {
  readonly providerId: string;
  quoteTax(request: TaxQuoteRequest): Promise<TaxQuoteResult>;
}

export interface ShippingRateRequest {
  readonly channelSlug: string;
  readonly currencyCode: string;
  readonly destinationCountry: string;
  readonly destinationPostalCode?: string;
  readonly totalWeightGrams: number;
  readonly subtotalNetAmount: MinorUnits;
}

export interface ShippingRateOption {
  readonly code: string;
  readonly carrier: string;
  readonly serviceName: string;
  readonly amountMinor: MinorUnits;
  readonly estimatedDaysMin?: number;
  readonly estimatedDaysMax?: number;
}

export interface ShippingRatePort {
  readonly providerId: string;
  quoteRates(request: ShippingRateRequest): Promise<readonly ShippingRateOption[]>;
}

/**
 * Built-in fallback NotificationSenderPort that records deliveries in memory for local dev and tests.
 */
export class InMemoryNotificationAdapter implements NotificationSenderPort {
  readonly providerId = "in-memory";
  readonly sent: NotificationMessage[] = [];

  async send(message: NotificationMessage): Promise<{ readonly messageId: string }> {
    this.sent.push(message);
    return { messageId: `msg_${this.sent.length}` };
  }
}

/**
 * Built-in fallback TaxCalculatorPort matching the fixed basis-point policy used by production checkout.
 */
export class FixedRateTaxCalculatorAdapter implements TaxCalculatorPort {
  readonly providerId = "fixed-rate-bps";
  private readonly taxRateBps: number;

  constructor(taxRateBps: number) {
    if (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10_000) {
      throw new Error("taxRateBps must be an integer between 0 and 10000");
    }
    this.taxRateBps = taxRateBps;
  }

  async quoteTax(request: TaxQuoteRequest): Promise<TaxQuoteResult> {
    const taxableBase = BigInt(request.subtotalNetAmount) + BigInt(request.shippingNetAmount);
    const totalTaxAmount = (taxableBase * BigInt(this.taxRateBps) + 5_000n) / 10_000n;
    return {
      taxRateBps: this.taxRateBps,
      totalTaxAmount,
      providerId: this.providerId,
    };
  }
}
