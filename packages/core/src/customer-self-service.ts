/**
 * Core Self-Service Flows (`packages/core/src/customer-self-service.ts`).
 *
 * State and security stay strictly inside Core while outbound delivery (email/SMS/object storage)
 * happens via Transactional Outbox events or pluggable Ports (`./ports.ts`):
 * - Password Reset Tokens (`customer_password_reset_tokens`): stores SHA-256 hashes only,
 *   anti-enumeration request response, single-use atomic consumption, emits
 *   `customer.password_reset_requested` into `transactional_outbox_events`.
 * - Self-Service Cancel / Return (RMA) Requests (`customer_rma_requests`): strict order
 *   ownership enforcement, state machine (`REQUESTED` -> `APPROVED` | `REJECTED` | `REFUNDED`),
 *   emits `rma.requested` / `rma.approved` / `rma.rejected`.
 * - Media Asset Metadata (`media_assets`): keeps relational pointers while binary uploads go
 *   directly to object storage (S3/R2/CDN) via `ObjectStoragePort`.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { serializeWithBigInt, type PgPoolLike } from "@super-ecommerce/db";
import { hashAdminPasswordScrypt } from "./admin-auth-rbac.ts";
import type { PgTransactionalOutboxService } from "./outbox-service.ts";

const DEFAULT_RESET_TTL_MS = 30 * 60_000;

export type CustomerRmaRequestType = "CANCEL" | "RETURN";
export type CustomerRmaRequestStatus = "REQUESTED" | "APPROVED" | "REJECTED" | "REFUNDED";

export interface CustomerRmaRequestLine {
  readonly lineId: string;
  readonly quantity: number;
  readonly condition?: "RESELLABLE" | "DAMAGED_QUARANTINE";
}

export interface CustomerRmaRequestRecord {
  readonly requestId: string;
  readonly orderId: string;
  readonly customerId: string;
  readonly requestType: CustomerRmaRequestType;
  readonly status: CustomerRmaRequestStatus;
  readonly reason: string;
  readonly lines: readonly CustomerRmaRequestLine[];
  readonly resolutionNote?: string;
  readonly resolvedBy?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateCustomerRmaRequestInput {
  readonly customerId: string;
  readonly orderId: string;
  readonly requestType: CustomerRmaRequestType;
  readonly reason: string;
  readonly lines?: readonly CustomerRmaRequestLine[];
}

export interface DecideCustomerRmaRequestInput {
  readonly requestId: string;
  readonly decision: "APPROVED" | "REJECTED" | "REFUNDED";
  readonly resolvedBy: string;
  readonly resolutionNote?: string;
}

export interface CompleteCustomerRmaRequestInput {
  readonly requestId: string;
  readonly resolvedBy: string;
  readonly resolutionNote?: string;
  readonly workflowReferenceId: string;
  readonly allowedFromStatuses?: readonly CustomerRmaRequestStatus[];
}

export interface MediaAssetRecord {
  readonly assetId: string;
  readonly storageKey: string;
  readonly publicUrl: string;
  readonly mimeType: string;
  readonly byteSize: bigint;
  readonly productId?: string;
  readonly variantId?: string;
  readonly altText?: string;
  readonly createdAt: string;
}

export class CustomerSelfServiceError extends Error {
  readonly status: 400 | 404 | 409 | 422;
  constructor(status: CustomerSelfServiceError["status"], message: string) {
    super(message);
    this.name = "CustomerSelfServiceError";
    this.status = status;
  }
}

function hashResetToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function parseJsonLines(raw: unknown): CustomerRmaRequestLine[] {
  if (Array.isArray(raw)) return raw as CustomerRmaRequestLine[];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as CustomerRmaRequestLine[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapRmaRow(row: Record<string, unknown>): CustomerRmaRequestRecord {
  return {
    requestId: String(row["request_id"]),
    orderId: String(row["order_id"]),
    customerId: String(row["customer_id"]),
    requestType: String(row["request_type"]) as CustomerRmaRequestType,
    status: String(row["status"]) as CustomerRmaRequestStatus,
    reason: String(row["reason"]),
    lines: parseJsonLines(row["lines_json"]),
    resolutionNote: row["resolution_note"] ? String(row["resolution_note"]) : undefined,
    resolvedBy: row["resolved_by"] ? String(row["resolved_by"]) : undefined,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export class PgCustomerSelfService {
  private readonly pool: PgPoolLike;
  private readonly outbox?: PgTransactionalOutboxService;

  constructor(deps: { pool: PgPoolLike; outbox?: PgTransactionalOutboxService }) {
    this.pool = deps.pool;
    this.outbox = deps.outbox;
  }

  /**
   * Anti-enumeration password reset trigger.
   * Always resolves with `{ accepted: true }` regardless of whether the email exists.
   * When the account exists and is active, stores only the SHA-256 hash of a 32-byte token
   * and enqueues `customer.password_reset_requested` into the Transactional Outbox for an
   * external notification App / email adapter to deliver.
   */
  async requestPasswordReset(
    emailInput: string,
    options?: { readonly ttlMs?: number; readonly nowMs?: number }
  ): Promise<{ readonly accepted: true; readonly expiresInSeconds: number }> {
    const email = emailInput.trim().toLowerCase();
    const ttlMs = Math.max(60_000, options?.ttlMs ?? DEFAULT_RESET_TTL_MS);
    const expiresInSeconds = Math.ceil(ttlMs / 1_000);
    if (!email || !email.includes("@") || email.length > 254) {
      throw new CustomerSelfServiceError(400, "Valid email address is required");
    }

    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + ttlMs).toISOString();

    await this.pool.withTransaction(async (tx) => {
      const credRes = await tx.query<{ customer_id: string; is_active: boolean | string }>(
        `SELECT customer_id, is_active FROM customer_credentials WHERE email = $1`,
        [email]
      );
      const cred = credRes.rows[0];
      const isActive =
        cred && (cred.is_active === true || cred.is_active === "true" || cred.is_active === "t");
      if (!cred || !isActive) return;

      const rawToken = randomBytes(32).toString("base64url");
      const tokenHash = hashResetToken(rawToken);

      await tx.query(
        `INSERT INTO customer_password_reset_tokens (token_hash, customer_id, expires_at, created_at)
         VALUES ($1, $2, $3::timestamptz, $4::timestamptz)`,
        [tokenHash, cred.customer_id, expiresAtIso, nowIso]
      );

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "customer.password_reset_requested",
            aggregateType: "Customer",
            aggregateId: cred.customer_id,
            channelSlug: "global",
            payload: {
              customerId: cred.customer_id,
              email,
              resetToken: rawToken,
              expiresAt: expiresAtIso,
            },
          },
          tx
        );
      }
    });

    return { accepted: true, expiresInSeconds };
  }

  /**
   * Consumes a single-use password reset token atomically and updates the salted scrypt hash.
   */
  async confirmPasswordReset(params: {
    readonly token: string;
    readonly newPassword: string;
    readonly nowMs?: number;
  }): Promise<{ readonly ok: true; readonly customerId: string }> {
    const rawToken = params.token.trim();
    if (rawToken.length < 24 || rawToken.length > 256) {
      throw new CustomerSelfServiceError(400, "Invalid or expired reset token");
    }
    if (params.newPassword.length < 8 || params.newPassword.length > 1024) {
      throw new CustomerSelfServiceError(400, "Password must be at least 8 characters");
    }

    const tokenHash = hashResetToken(rawToken);
    const nowIso = new Date(params.nowMs ?? Date.now()).toISOString();

    return await this.pool.withTransaction(async (tx) => {
      const tokenRes = await tx.query<{
        token_hash: string;
        customer_id: string;
        expires_at: string;
        used_at: string | null;
      }>(
        `SELECT token_hash, customer_id, expires_at, used_at
         FROM customer_password_reset_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash]
      );
      const record = tokenRes.rows[0];
      if (!record || record.used_at !== null || Date.parse(record.expires_at) <= Date.parse(nowIso)) {
        throw new CustomerSelfServiceError(400, "Invalid or expired reset token");
      }

      const newHash = hashAdminPasswordScrypt(params.newPassword);
      await tx.query(
        `UPDATE customer_credentials
         SET password_hash = $1,
             session_version = session_version + 1,
             updated_at = $2::timestamptz
         WHERE customer_id = $3`,
        [newHash, nowIso, record.customer_id]
      );

      // Mark this token and any other outstanding tokens for the customer as consumed.
      await tx.query(
        `UPDATE customer_password_reset_tokens
         SET used_at = $1::timestamptz
         WHERE customer_id = $2 AND used_at IS NULL`,
        [nowIso, record.customer_id]
      );

      return { ok: true, customerId: record.customer_id } as const;
    });
  }

  /**
   * Customer submits a self-service cancel or return (RMA) request against an order they own.
   */
  async createRmaRequest(input: CreateCustomerRmaRequestInput): Promise<CustomerRmaRequestRecord> {
    const orderId = input.orderId.trim();
    const customerId = input.customerId.trim();
    const reason = input.reason.trim();
    if (!orderId || !customerId) {
      throw new CustomerSelfServiceError(400, "orderId and customerId are required");
    }
    if (!reason || reason.length > 1000) {
      throw new CustomerSelfServiceError(400, "A concise reason (1-1000 chars) is required");
    }
    if (input.requestType !== "CANCEL" && input.requestType !== "RETURN") {
      throw new CustomerSelfServiceError(400, "requestType must be CANCEL or RETURN");
    }

    const lines = input.lines ?? [];
    if (input.requestType === "RETURN" && lines.length === 0) {
      throw new CustomerSelfServiceError(422, "At least one line item is required for a return request");
    }
    for (const line of lines) {
      if (!line.lineId?.trim() || !Number.isSafeInteger(line.quantity) || line.quantity < 1) {
        throw new CustomerSelfServiceError(422, "Each RMA line requires a lineId and positive integer quantity");
      }
    }

    const nowIso = new Date().toISOString();
    const requestId = `rmareq_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    return await this.pool.withTransaction(async (tx) => {
      const orderRes = await tx.query<{
        id: string;
        customer_id: string | null;
        channel_slug: string;
        fulfillment_status: string | null;
      }>(
        `SELECT id, customer_id, channel_slug, fulfillment_status FROM orders WHERE id = $1`,
        [orderId]
      );
      const order = orderRes.rows[0];
      if (!order || order.customer_id !== customerId) {
        throw new CustomerSelfServiceError(404, "Order not found");
      }

      const fulStatus = order.fulfillment_status ?? "UNFULFILLED";
      if (input.requestType === "CANCEL" && (fulStatus === "FULFILLED" || fulStatus === "CANCELLED")) {
        throw new CustomerSelfServiceError(
          409,
          `Cannot request cancellation for an order in fulfillment status '${fulStatus}'`
        );
      }
      if (input.requestType === "RETURN" && fulStatus === "CANCELLED") {
        throw new CustomerSelfServiceError(
          409,
          "Cannot request return for a cancelled order"
        );
      }

      if (input.requestType === "RETURN") {
        const orderLinesRes = await tx.query<{ line_id: string; quantity: string | number }>(
          `SELECT line_id, quantity FROM order_lines WHERE order_id = $1`,
          [orderId]
        );
        if (orderLinesRes.rows.length > 0) {
          const lineQtyMap = new Map(
            orderLinesRes.rows.map((r) => [String(r.line_id), Number(r.quantity)])
          );
          for (const line of lines) {
            const maxQty = lineQtyMap.get(line.lineId);
            if (maxQty === undefined) {
              throw new CustomerSelfServiceError(
                422,
                `Order line '${line.lineId}' does not exist on order '${orderId}'`
              );
            }
            if (line.quantity > maxQty) {
              throw new CustomerSelfServiceError(
                422,
                `Return quantity ${line.quantity} exceeds purchased quantity ${maxQty} for line '${line.lineId}'`
              );
            }
          }
        }
      }

      const activeRes = await tx.query<{ request_id: string }>(
        `SELECT request_id FROM customer_rma_requests
         WHERE order_id = $1 AND status = 'REQUESTED' LIMIT 1`,
        [orderId]
      );
      if (activeRes.rows.length > 0) {
        throw new CustomerSelfServiceError(409, "An open request already exists for this order");
      }

      await tx.query(
        `INSERT INTO customer_rma_requests (
           request_id, order_id, customer_id, request_type, status, reason, lines_json, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'REQUESTED', $5, $6::jsonb, $7::timestamptz, $7::timestamptz)`,
        [requestId, orderId, customerId, input.requestType, reason, serializeWithBigInt(lines), nowIso]
      );

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "rma.requested",
            aggregateType: "Order",
            aggregateId: orderId,
            channelSlug: order.channel_slug,
            payload: { requestId, orderId, customerId, requestType: input.requestType, reason },
          },
          tx
        );
      }

      return {
        requestId,
        orderId,
        customerId,
        requestType: input.requestType,
        status: "REQUESTED",
        reason,
        lines,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    });
  }

  async listCustomerRmaRequests(customerId: string): Promise<CustomerRmaRequestRecord[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM customer_rma_requests
       WHERE customer_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [customerId]
    );
    return res.rows.map(mapRmaRow);
  }

  async getRmaRequest(requestId: string): Promise<CustomerRmaRequestRecord | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM customer_rma_requests WHERE request_id = $1`,
      [requestId]
    );
    const row = res.rows[0];
    return row ? mapRmaRow(row) : null;
  }

  async listAllRmaRequests(statusFilter?: CustomerRmaRequestStatus): Promise<CustomerRmaRequestRecord[]> {
    const res = statusFilter
      ? await this.pool.query<Record<string, unknown>>(
          `SELECT * FROM customer_rma_requests WHERE status = $1 ORDER BY created_at DESC LIMIT 200`,
          [statusFilter]
        )
      : await this.pool.query<Record<string, unknown>>(
          `SELECT * FROM customer_rma_requests ORDER BY created_at DESC LIMIT 200`
        );
    return res.rows.map(mapRmaRow);
  }

  async decideRmaRequest(input: DecideCustomerRmaRequestInput): Promise<CustomerRmaRequestRecord> {
    if (input.decision === "REFUNDED") {
      throw new CustomerSelfServiceError(
        409,
        "Cannot mark RMA request REFUNDED directly without executing cancel/refund saga; use rma.executeRequest"
      );
    }
    const nowIso = new Date().toISOString();
    return await this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM customer_rma_requests WHERE request_id = $1 FOR UPDATE`,
        [input.requestId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new CustomerSelfServiceError(404, `RMA request '${input.requestId}' not found`);
      }
      const currentStatus = String(existing["status"]) as CustomerRmaRequestStatus;
      const allowedFrom: Readonly<Record<"APPROVED" | "REJECTED", readonly CustomerRmaRequestStatus[]>> = {
        APPROVED: ["REQUESTED"],
        REJECTED: ["REQUESTED"],
      };
      if (!allowedFrom[input.decision].includes(currentStatus)) {
        throw new CustomerSelfServiceError(
          409,
          `Cannot transition RMA request from '${currentStatus}' to '${input.decision}'`
        );
      }

      await tx.query(
        `UPDATE customer_rma_requests
         SET status = $1, resolved_by = $2, resolution_note = $3, updated_at = $4::timestamptz
         WHERE request_id = $5`,
        [input.decision, input.resolvedBy, input.resolutionNote ?? null, nowIso, input.requestId]
      );

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: `rma.${input.decision.toLowerCase()}`,
            aggregateType: "Order",
            aggregateId: String(existing["order_id"]),
            channelSlug: "global",
            payload: {
              requestId: input.requestId,
              orderId: String(existing["order_id"]),
              customerId: String(existing["customer_id"]),
              decision: input.decision,
              resolvedBy: input.resolvedBy,
              resolutionNote: input.resolutionNote ?? null,
            },
          },
          tx
        );
      }

      return mapRmaRow({
        ...existing,
        status: input.decision,
        resolved_by: input.resolvedBy,
        resolution_note: input.resolutionNote ?? null,
        updated_at: nowIso,
      });
    });
  }

  /**
   * Transitions a customer cancel/return request to `REFUNDED` strictly after the
   * corresponding financial/inventory Saga (`orders.cancel` or `rma.processReturn`)
   * has completed.
   */
  async completeRmaRequestAfterWorkflow(
    input: CompleteCustomerRmaRequestInput
  ): Promise<CustomerRmaRequestRecord> {
    if (!input.workflowReferenceId.trim()) {
      throw new CustomerSelfServiceError(400, "workflowReferenceId is required");
    }
    const nowIso = new Date().toISOString();
    return await this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM customer_rma_requests WHERE request_id = $1 FOR UPDATE`,
        [input.requestId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new CustomerSelfServiceError(404, `RMA request '${input.requestId}' not found`);
      }
      const currentStatus = String(existing["status"]) as CustomerRmaRequestStatus;
      if (currentStatus === "REFUNDED") {
        return mapRmaRow(existing);
      }
      const allowedFrom = input.allowedFromStatuses ?? ["APPROVED"];
      if (!allowedFrom.includes(currentStatus)) {
        throw new CustomerSelfServiceError(
          409,
          `Cannot complete RMA request from '${currentStatus}' to 'REFUNDED'`
        );
      }

      const note =
        input.resolutionNote?.trim() ||
        `Completed via workflow '${input.workflowReferenceId}'`;

      await tx.query(
        `UPDATE customer_rma_requests
         SET status = 'REFUNDED', resolved_by = $1, resolution_note = $2, updated_at = $3::timestamptz
         WHERE request_id = $4`,
        [input.resolvedBy, note, nowIso, input.requestId]
      );

      if (this.outbox) {
        await this.outbox.enqueue(
          {
            eventType: "rma.refunded",
            aggregateType: "Order",
            aggregateId: String(existing["order_id"]),
            channelSlug: "global",
            payload: {
              requestId: input.requestId,
              orderId: String(existing["order_id"]),
              customerId: String(existing["customer_id"]),
              workflowReferenceId: input.workflowReferenceId,
              resolvedBy: input.resolvedBy,
              resolutionNote: note,
            },
          },
          tx
        );
      }

      return mapRmaRow({
        ...existing,
        status: "REFUNDED",
        resolved_by: input.resolvedBy,
        resolution_note: note,
        updated_at: nowIso,
      });
    });
  }

  async registerMediaAsset(input: {
    readonly storageKey: string;
    readonly publicUrl: string;
    readonly mimeType: string;
    readonly byteSize: bigint | number;
    readonly productId?: string;
    readonly variantId?: string;
    readonly altText?: string;
  }): Promise<MediaAssetRecord> {
    const storageKey = input.storageKey.trim();
    const publicUrl = input.publicUrl.trim();
    if (!storageKey || !publicUrl) {
      throw new CustomerSelfServiceError(400, "storageKey and publicUrl are required");
    }
    const assetId = `asset_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const byteSize = BigInt(input.byteSize);
    if (byteSize < 0n) {
      throw new CustomerSelfServiceError(400, "byteSize must be non-negative");
    }

    await this.pool.query(
      `INSERT INTO media_assets (asset_id, storage_key, public_url, mime_type, byte_size, product_id, variant_id, alt_text, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
      [
        assetId,
        storageKey,
        publicUrl,
        input.mimeType.trim() || "application/octet-stream",
        byteSize.toString(),
        input.productId ?? null,
        input.variantId ?? null,
        input.altText ?? null,
        nowIso,
      ]
    );

    return {
      assetId,
      storageKey,
      publicUrl,
      mimeType: input.mimeType.trim() || "application/octet-stream",
      byteSize,
      productId: input.productId,
      variantId: input.variantId,
      altText: input.altText,
      createdAt: nowIso,
    };
  }
}
