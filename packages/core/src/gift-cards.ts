/**
 * Zero-Dependency B2C Gift Cards Engine (`packages/core/src/gift-cards.ts`):
 *
 * - Cryptographically random `GC-XXXX-XXXX-XXXX` codes (`node:crypto` `randomBytes`,
 *   unambiguous uppercase alphabet excluding 0/O/1/I).
 * - Strict zero-float `BigInt` minor-unit accounting with immutable ledger audit trail
 *   (`gift_card_ledger_entries`) and `idempotency_key` deduplication.
 * - Concurrency-safe multi-use partial redemption via PostgreSQL `SELECT ... FOR UPDATE`
 *   row locking + `CHECK (current_balance_minor >= 0)` backstop (20-way race safe).
 * - Atomic balance restoration for cancelled checkouts / refunds, plus Outbox email dispatch
 *   (`gift_card.issued.v1`).
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { MinorUnits } from "@super-ecommerce/kernel";
import type { PgPoolLike, PgQueryable, PgTxClient } from "@super-ecommerce/db";
import type { OutboxStoreLike } from "./outbox-service.ts";

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export class GiftCardError extends Error {
  readonly status: 400 | 404 | 409 | 422;

  constructor(status: GiftCardError["status"], message: string) {
    super(message);
    this.name = "GiftCardError";
    this.status = status;
  }
}

export interface GiftCardRecord {
  readonly giftCardId: string;
  readonly code: string;
  readonly currencyCode: string;
  readonly initialBalanceMinor: MinorUnits;
  readonly currentBalanceMinor: MinorUnits;
  readonly issuedToEmail: string | null;
  readonly issuedBy: string | null;
  readonly note: string | null;
  readonly expiresAt: string | null;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GiftCardLedgerEntryRecord {
  readonly entryId: string;
  readonly giftCardId: string;
  readonly idempotencyKey: string;
  readonly entryType: "ISSUE" | "REDEEM" | "RESTORE" | "ADJUSTMENT";
  readonly amountDeltaMinor: MinorUnits;
  readonly balanceAfterMinor: MinorUnits;
  readonly referenceType: string | null;
  readonly referenceId: string | null;
  readonly reason: string;
  readonly createdAt: string;
}

export interface GiftCardPublicBalanceView {
  readonly code: string;
  readonly currencyCode: string;
  readonly currentBalanceMinor: MinorUnits;
  readonly initialBalanceMinor: MinorUnits;
  readonly isActive: boolean;
  readonly isExpired: boolean;
  readonly expiresAt: string | null;
  readonly redeemable: boolean;
}

export function normalizeGiftCardCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

export function generateGiftCardCode(): string {
  const bytes = randomBytes(12);
  let chars = "";
  for (let i = 0; i < 12; i++) {
    chars += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length]!;
  }
  return `GC-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function isPgTrue(v: unknown): boolean {
  return v === true || v === "true" || v === "t";
}

function mapGiftCardRow(r: Record<string, unknown>): GiftCardRecord {
  return {
    giftCardId: String(r["gift_card_id"]),
    code: String(r["code"]).trim().toUpperCase(),
    currencyCode: String(r["currency_code"]).trim().toUpperCase(),
    initialBalanceMinor: BigInt(String(r["initial_balance_minor"])),
    currentBalanceMinor: BigInt(String(r["current_balance_minor"])),
    issuedToEmail: r["issued_to_email"] ? String(r["issued_to_email"]) : null,
    issuedBy: r["issued_by"] ? String(r["issued_by"]) : null,
    note: r["note"] ? String(r["note"]) : null,
    expiresAt: r["expires_at"] ? String(r["expires_at"]) : null,
    isActive: isPgTrue(r["is_active"]),
    createdAt: String(r["created_at"]),
    updatedAt: String(r["updated_at"]),
  };
}

function mapLedgerRow(r: Record<string, unknown>): GiftCardLedgerEntryRecord {
  return {
    entryId: String(r["entry_id"]),
    giftCardId: String(r["gift_card_id"]),
    idempotencyKey: String(r["idempotency_key"]),
    entryType: String(r["entry_type"]) as GiftCardLedgerEntryRecord["entryType"],
    amountDeltaMinor: BigInt(String(r["amount_delta_minor"])),
    balanceAfterMinor: BigInt(String(r["balance_after_minor"])),
    referenceType: r["reference_type"] ? String(r["reference_type"]) : null,
    referenceId: r["reference_id"] ? String(r["reference_id"]) : null,
    reason: String(r["reason"]),
    createdAt: String(r["created_at"]),
  };
}

export class PgGiftCardService {
  private readonly pool: PgPoolLike;
  private readonly outbox?: OutboxStoreLike;

  constructor(deps: { readonly pool: PgPoolLike; readonly outbox?: OutboxStoreLike }) {
    this.pool = deps.pool;
    this.outbox = deps.outbox;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  private async runInTx<T>(
    tx: PgTxClient | undefined,
    fn: (q: PgTxClient) => Promise<T>
  ): Promise<T> {
    return tx ? fn(tx) : this.pool.withTransaction(fn);
  }

  async issueGiftCard(
    input: {
      readonly code?: string;
      readonly currencyCode: string;
      readonly initialBalanceMinor: bigint | number | string;
      readonly issuedToEmail?: string | null;
      readonly issuedBy?: string | null;
      readonly note?: string | null;
      readonly expiresAt?: string | null;
      readonly locale?: string;
    },
    tx?: PgTxClient
  ): Promise<GiftCardRecord> {
    const currency = input.currencyCode.trim().toUpperCase();
    if (!ISO_CURRENCY_RE.test(currency)) {
      throw new GiftCardError(400, "currencyCode must be a 3-letter ISO-4217 code");
    }
    const initialBalance =
      typeof input.initialBalanceMinor === "bigint"
        ? input.initialBalanceMinor
        : BigInt(String(input.initialBalanceMinor).replace(/n$/, "").trim());
    if (initialBalance <= 0n) {
      throw new GiftCardError(400, "initialBalanceMinor must be strictly positive");
    }
    const code = input.code?.trim()
      ? normalizeGiftCardCode(input.code)
      : generateGiftCardCode();
    if (code.length < 6 || code.length > 48 || !/^[A-Z0-9-]+$/.test(code)) {
      throw new GiftCardError(400, "Gift card code must be 6-48 uppercase alphanumeric/hyphen characters");
    }
    const expiresAt = input.expiresAt?.trim() ? new Date(input.expiresAt.trim()).toISOString() : null;
    if (input.expiresAt?.trim() && Number.isNaN(Date.parse(input.expiresAt.trim()))) {
      throw new GiftCardError(400, "expiresAt must be a valid ISO timestamp");
    }
    const issuedToEmail = input.issuedToEmail?.trim().toLowerCase() || null;
    const issuedBy = input.issuedBy?.trim() || "admin";
    const note = input.note?.trim() || null;
    const giftCardId = `gc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const entryId = `gcl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const dup = await q.query<{ gift_card_id: string }>(
        `SELECT gift_card_id FROM gift_cards WHERE code = $1`,
        [code]
      );
      if (dup.rows[0]) {
        throw new GiftCardError(409, `Gift card code '${code}' already exists`);
      }

      const res = await q.query<Record<string, unknown>>(
        `INSERT INTO gift_cards (
           gift_card_id, code, currency_code, initial_balance_minor, current_balance_minor,
           issued_to_email, issued_by, note, expires_at, is_active, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8::timestamptz, true, $9::timestamptz, $9::timestamptz)
         RETURNING *`,
        [
          giftCardId,
          code,
          currency,
          initialBalance.toString(),
          issuedToEmail,
          issuedBy,
          note,
          expiresAt,
          nowIso,
        ]
      );

      await q.query(
        `INSERT INTO gift_card_ledger_entries (
           entry_id, gift_card_id, idempotency_key, entry_type,
           amount_delta_minor, balance_after_minor, reference_type, reference_id, reason, created_at
         ) VALUES ($1, $2, $3, 'ISSUE', $4, $4, 'GIFT_CARD', $2, $5, $6::timestamptz)`,
        [
          entryId,
          giftCardId,
          `gc_issue:${giftCardId}`,
          initialBalance.toString(),
          note ?? `Issued gift card ${code}`,
          nowIso,
        ]
      );

      if (this.outbox && issuedToEmail) {
        await this.outbox.enqueue(
          {
            eventType: "gift_card.issued.v1",
            aggregateType: "GiftCard",
            aggregateId: giftCardId,
            channelSlug: "global",
            payload: {
              giftCardId,
              code,
              currencyCode: currency,
              initialBalanceMinor: initialBalance.toString(),
              recipientEmail: issuedToEmail,
              expiresAt,
              note,
              locale: input.locale ?? "en-US",
            },
            nowIso,
          },
          q
        );
      }

      return mapGiftCardRow(res.rows[0]!);
    });
  }

  async listGiftCards(limit = 50, tx?: PgTxClient): Promise<readonly GiftCardRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM gift_cards ORDER BY created_at DESC LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map(mapGiftCardRow);
  }

  async toggleGiftCard(
    giftCardIdOrCode: string,
    tx?: PgTxClient
  ): Promise<GiftCardRecord> {
    const key = giftCardIdOrCode.trim();
    const normCode = normalizeGiftCardCode(key);
    const nowIso = new Date().toISOString();
    return await this.runInTx(tx, async (q) => {
      const found = await q.query<Record<string, unknown>>(
        `SELECT * FROM gift_cards WHERE gift_card_id = $1 OR code = $2 FOR UPDATE`,
        [key, normCode]
      );
      const row = found.rows[0];
      if (!row) {
        throw new GiftCardError(404, `Gift card '${key}' not found`);
      }
      const nextActive = !isPgTrue(row["is_active"]);
      const updated = await q.query<Record<string, unknown>>(
        `UPDATE gift_cards
         SET is_active = $1, updated_at = $2::timestamptz
         WHERE gift_card_id = $3
         RETURNING *`,
        [nextActive, nowIso, String(row["gift_card_id"])]
      );
      return mapGiftCardRow(updated.rows[0]!);
    });
  }

  async checkBalance(
    codeRaw: string,
    nowIso = new Date().toISOString(),
    tx?: PgTxClient
  ): Promise<GiftCardPublicBalanceView> {
    const code = normalizeGiftCardCode(codeRaw);
    if (!code) {
      throw new GiftCardError(400, "Gift card code is required");
    }
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM gift_cards WHERE code = $1`,
      [code]
    );
    const row = res.rows[0];
    if (!row) {
      throw new GiftCardError(404, "Gift card not found");
    }
    const card = mapGiftCardRow(row);
    const isExpired = Boolean(card.expiresAt && Date.parse(card.expiresAt) <= Date.parse(nowIso));
    return {
      code: card.code,
      currencyCode: card.currencyCode,
      currentBalanceMinor: card.currentBalanceMinor,
      initialBalanceMinor: card.initialBalanceMinor,
      isActive: card.isActive,
      isExpired,
      expiresAt: card.expiresAt,
      redeemable: card.isActive && !isExpired && card.currentBalanceMinor > 0n,
    };
  }

  async validateForCheckout(
    params: {
      readonly code: string;
      readonly currencyCode: string;
      readonly nowIso?: string;
    },
    tx?: PgTxClient
  ): Promise<GiftCardRecord> {
    const code = normalizeGiftCardCode(params.code);
    const currency = params.currencyCode.trim().toUpperCase();
    const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM gift_cards WHERE code = $1`,
      [code]
    );
    const row = res.rows[0];
    if (!row) {
      throw new GiftCardError(422, `Gift card '${code}' does not exist`);
    }
    const card = mapGiftCardRow(row);
    if (!card.isActive) {
      throw new GiftCardError(422, `Gift card '${code}' is disabled`);
    }
    if (card.expiresAt && Date.parse(card.expiresAt) <= nowMs) {
      throw new GiftCardError(422, `Gift card '${code}' has expired`);
    }
    if (card.currencyCode !== currency) {
      throw new GiftCardError(
        422,
        `Gift card '${code}' is in ${card.currencyCode}, which does not match checkout currency ${currency}`
      );
    }
    if (card.currentBalanceMinor <= 0n) {
      throw new GiftCardError(422, `Gift card '${code}' has zero remaining balance`);
    }
    return card;
  }

  /**
   * Concurrency-safe partial or full balance redemption using `SELECT ... FOR UPDATE`.
   * Idempotent by `idempotencyKey`.
   */
  async redeem(
    input: {
      readonly code: string;
      readonly amountMinor: bigint | number | string;
      readonly currencyCode?: string;
      readonly idempotencyKey: string;
      readonly referenceType?: string;
      readonly referenceId?: string;
      readonly reason?: string;
      readonly nowIso?: string;
    },
    tx?: PgTxClient
  ): Promise<{
    readonly giftCard: GiftCardRecord;
    readonly redeemedMinor: MinorUnits;
    readonly balanceAfterMinor: MinorUnits;
    readonly duplicate: boolean;
  }> {
    const code = normalizeGiftCardCode(input.code);
    const idempotencyKey = input.idempotencyKey.trim();
    const amount =
      typeof input.amountMinor === "bigint"
        ? input.amountMinor
        : BigInt(String(input.amountMinor).replace(/n$/, "").trim());
    if (!code) throw new GiftCardError(400, "Gift card code is required");
    if (!idempotencyKey) throw new GiftCardError(400, "idempotencyKey is required");
    if (amount <= 0n) throw new GiftCardError(400, "amountMinor must be strictly positive");

    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    return await this.runInTx(tx, async (q) => {
      const existing = await q.query<{
        gift_card_id: string;
        amount_delta_minor: string;
        balance_after_minor: string;
      }>(
        `SELECT gift_card_id, amount_delta_minor, balance_after_minor
         FROM gift_card_ledger_entries
         WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rows[0]) {
        const cardRes = await q.query<Record<string, unknown>>(
          `SELECT * FROM gift_cards WHERE gift_card_id = $1`,
          [existing.rows[0].gift_card_id]
        );
        const card = mapGiftCardRow(cardRes.rows[0]!);
        return {
          giftCard: card,
          redeemedMinor: -BigInt(existing.rows[0].amount_delta_minor),
          balanceAfterMinor: BigInt(existing.rows[0].balance_after_minor),
          duplicate: true,
        };
      }

      const lockedRes = await q.query<Record<string, unknown>>(
        `SELECT * FROM gift_cards WHERE code = $1 FOR UPDATE`,
        [code]
      );
      const lockedRow = lockedRes.rows[0];
      if (!lockedRow) {
        throw new GiftCardError(404, `Gift card '${code}' not found`);
      }
      const card = mapGiftCardRow(lockedRow);
      if (!card.isActive) {
        throw new GiftCardError(409, `Gift card '${code}' is disabled`);
      }
      if (card.expiresAt && Date.parse(card.expiresAt) <= nowMs) {
        throw new GiftCardError(409, `Gift card '${code}' has expired`);
      }
      if (input.currencyCode && card.currencyCode !== input.currencyCode.trim().toUpperCase()) {
        throw new GiftCardError(
          422,
          `Gift card currency ${card.currencyCode} does not match ${input.currencyCode.trim().toUpperCase()}`
        );
      }
      if (card.currentBalanceMinor < amount) {
        throw new GiftCardError(
          409,
          `Insufficient gift card balance: requested ${amount.toString()}, available ${card.currentBalanceMinor.toString()}`
        );
      }

      const nextBalance = card.currentBalanceMinor - amount;
      const updatedRes = await q.query<Record<string, unknown>>(
        `UPDATE gift_cards
         SET current_balance_minor = $1, updated_at = $2::timestamptz
         WHERE gift_card_id = $3
         RETURNING *`,
        [nextBalance.toString(), nowIso, card.giftCardId]
      );

      const entryId = `gcl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      await q.query(
        `INSERT INTO gift_card_ledger_entries (
           entry_id, gift_card_id, idempotency_key, entry_type,
           amount_delta_minor, balance_after_minor, reference_type, reference_id, reason, created_at
         ) VALUES ($1, $2, $3, 'REDEEM', $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          entryId,
          card.giftCardId,
          idempotencyKey,
          (-amount).toString(),
          nextBalance.toString(),
          input.referenceType ?? "ORDER",
          input.referenceId ?? null,
          input.reason?.trim() || `Redeemed ${amount.toString()} minor units`,
          nowIso,
        ]
      );

      return {
        giftCard: mapGiftCardRow(updatedRes.rows[0]!),
        redeemedMinor: amount,
        balanceAfterMinor: nextBalance,
        duplicate: false,
      };
    });
  }

  /**
   * Atomically restores gift card balance (e.g., cancelled checkout or RMA refund).
   * Idempotent by `idempotencyKey`.
   */
  async restore(
    input: {
      readonly code: string;
      readonly amountMinor: bigint | number | string;
      readonly idempotencyKey: string;
      readonly referenceType?: string;
      readonly referenceId?: string;
      readonly reason?: string;
    },
    tx?: PgTxClient
  ): Promise<{
    readonly giftCard: GiftCardRecord;
    readonly restoredMinor: MinorUnits;
    readonly balanceAfterMinor: MinorUnits;
    readonly duplicate: boolean;
  }> {
    const code = normalizeGiftCardCode(input.code);
    const idempotencyKey = input.idempotencyKey.trim();
    const amount =
      typeof input.amountMinor === "bigint"
        ? input.amountMinor
        : BigInt(String(input.amountMinor).replace(/n$/, "").trim());
    if (!code) throw new GiftCardError(400, "Gift card code is required");
    if (!idempotencyKey) throw new GiftCardError(400, "idempotencyKey is required");
    if (amount <= 0n) throw new GiftCardError(400, "amountMinor must be strictly positive");

    const nowIso = new Date().toISOString();

    return await this.runInTx(tx, async (q) => {
      const existing = await q.query<{
        gift_card_id: string;
        amount_delta_minor: string;
        balance_after_minor: string;
      }>(
        `SELECT gift_card_id, amount_delta_minor, balance_after_minor
         FROM gift_card_ledger_entries
         WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rows[0]) {
        const cardRes = await q.query<Record<string, unknown>>(
          `SELECT * FROM gift_cards WHERE gift_card_id = $1`,
          [existing.rows[0].gift_card_id]
        );
        return {
          giftCard: mapGiftCardRow(cardRes.rows[0]!),
          restoredMinor: BigInt(existing.rows[0].amount_delta_minor),
          balanceAfterMinor: BigInt(existing.rows[0].balance_after_minor),
          duplicate: true,
        };
      }

      const lockedRes = await q.query<Record<string, unknown>>(
        `SELECT * FROM gift_cards WHERE code = $1 FOR UPDATE`,
        [code]
      );
      const lockedRow = lockedRes.rows[0];
      if (!lockedRow) {
        throw new GiftCardError(404, `Gift card '${code}' not found`);
      }
      const card = mapGiftCardRow(lockedRow);
      const nextBalance = card.currentBalanceMinor + amount;
      const updatedRes = await q.query<Record<string, unknown>>(
        `UPDATE gift_cards
         SET current_balance_minor = $1, updated_at = $2::timestamptz
         WHERE gift_card_id = $3
         RETURNING *`,
        [nextBalance.toString(), nowIso, card.giftCardId]
      );

      const entryId = `gcl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      await q.query(
        `INSERT INTO gift_card_ledger_entries (
           entry_id, gift_card_id, idempotency_key, entry_type,
           amount_delta_minor, balance_after_minor, reference_type, reference_id, reason, created_at
         ) VALUES ($1, $2, $3, 'RESTORE', $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          entryId,
          card.giftCardId,
          idempotencyKey,
          amount.toString(),
          nextBalance.toString(),
          input.referenceType ?? "REFUND",
          input.referenceId ?? null,
          input.reason?.trim() || `Restored ${amount.toString()} minor units`,
          nowIso,
        ]
      );

      return {
        giftCard: mapGiftCardRow(updatedRes.rows[0]!),
        restoredMinor: amount,
        balanceAfterMinor: nextBalance,
        duplicate: false,
      };
    });
  }

  async listLedger(
    giftCardId: string,
    limit = 50,
    tx?: PgTxClient
  ): Promise<readonly GiftCardLedgerEntryRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM gift_card_ledger_entries
       WHERE gift_card_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [giftCardId.trim(), safeLimit]
    );
    return res.rows.map(mapLedgerRow);
  }
}
