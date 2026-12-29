/**
 * Zero-Dependency Transactional Email Adapters & Outbox Email Subscriber
 * (`packages/core/src/notification-adapters.ts`).
 *
 * Uses ONLY Node.js 22 built-ins (`fetch`, `node:net`, `node:tls`, `node:crypto`):
 * 1. `ResendHttpNotificationAdapter` — Cloud-native HTTP API adapter for Resend.
 * 2. `SmtpTlsNotificationAdapter`    — Pure Node `net`/`tls` SMTP AUTH PLAIN + STARTTLS client
 *    (compatible with AWS SES, Postmark, Mailgun, SendGrid SMTP, Alibaba/Tencent Enterprise Mail).
 * 3. `renderTransactionalEmailTemplate` — Built-in multilingual templates (`en-US`, `zh-CN`,
 *    `de-DE`, `ja-JP`) for B2C lifecycle events (`order.created`, `fulfillment.dispatched.v1`,
 *    `customer.password_reset_requested`, `rma.approved`, `rma.rejected`, `order.rma.refunded`).
 * 4. `PgNotificationDeliveryService` & `createOutboxEmailSubscriber` — Idempotent Outbox
 *    subscriber that deduplicates by `idempotency_key` and records full audit logs in
 *    `notification_deliveries`.
 */

import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import {
  deserializeWithBigInt,
  serializeWithBigInt,
  type PgPoolLike,
  type PgQueryable,
  type PgTxClient,
} from "@super-ecommerce/db";
import type { OutboxSubscriber } from "./outbox-worker.ts";
import {
  InMemoryNotificationAdapter,
  type NotificationMessage,
  type NotificationSenderPort,
} from "./ports.ts";

export interface RenderedEmailContent {
  readonly locale: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface NotificationDeliveryRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly eventId: string | null;
  readonly eventType: string;
  readonly channel: "EMAIL" | "SMS";
  readonly providerId: string;
  readonly recipient: string;
  readonly locale: string;
  readonly templateId: string;
  readonly subject: string;
  readonly status: "SENT" | "FAILED" | "SKIPPED";
  readonly providerMessageId: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeEmailLocale(locale?: string | null): "en-US" | "zh-CN" | "de-DE" | "ja-JP" {
  const raw = (locale ?? "en-US").trim().toLowerCase();
  if (raw.startsWith("zh")) return "zh-CN";
  if (raw.startsWith("de")) return "de-DE";
  if (raw.startsWith("ja")) return "ja-JP";
  return "en-US";
}

function strVar(
  vars: Readonly<Record<string, string | number | boolean>>,
  key: string,
  fallback = ""
): string {
  const val = vars[key];
  return val === undefined ? fallback : String(val);
}

/**
 * Renders a localized transactional email subject, plain-text body, and clean HTML body.
 */
export function renderTransactionalEmailTemplate(params: {
  readonly templateId: string;
  readonly locale?: string | null;
  readonly variables: Readonly<Record<string, string | number | boolean>>;
  readonly subjectOverride?: string;
}): RenderedEmailContent {
  const locale = normalizeEmailLocale(params.locale);
  const v = params.variables;

  let subject = params.subjectOverride ?? "";
  let headline = "";
  let bodyLines: string[] = [];
  let ctaLabel = "";
  let ctaUrl = strVar(v, "actionUrl");

  switch (params.templateId) {
    case "order.created": {
      const orderRef = strVar(v, "orderNumber") || strVar(v, "orderId", "ORDER");
      const total = strVar(v, "totalGrossDisplay") || strVar(v, "totalGrossAmount", "0");
      if (locale === "zh-CN") {
        subject = subject || `订单确认 · ${orderRef}`;
        headline = `感谢您的下单！订单 ${orderRef} 已确认`;
        bodyLines = [
          `订单总额：${total}`,
          ...(strVar(v, "guestOrderAccessToken")
            ? [`访客查单凭证：${strVar(v, "guestOrderAccessToken")}`]
            : []),
        ];
        ctaLabel = "查看订单详情";
      } else if (locale === "de-DE") {
        subject = subject || `Bestellbestätigung · ${orderRef}`;
        headline = `Vielen Dank für Ihre Bestellung ${orderRef}`;
        bodyLines = [`Gesamtbetrag: ${total}`];
        ctaLabel = "Bestellung verfolgen";
      } else if (locale === "ja-JP") {
        subject = subject || `ご注文ありがとうございます · ${orderRef}`;
        headline = `ご注文 ${orderRef} を承りました`;
        bodyLines = [`合計金額：${total}`];
        ctaLabel = "注文状況を確認する";
      } else {
        subject = subject || `Order Confirmed · ${orderRef}`;
        headline = `Thank you! Order ${orderRef} is confirmed`;
        bodyLines = [
          `Order total: ${total}`,
          ...(strVar(v, "guestOrderAccessToken")
            ? [`Guest order access token: ${strVar(v, "guestOrderAccessToken")}`]
            : []),
        ];
        ctaLabel = "Track Your Order";
      }
      break;
    }

    case "fulfillment.dispatched.v1": {
      const orderRef = strVar(v, "orderNumber") || strVar(v, "orderId", "ORDER");
      const carrier = strVar(v, "carrier", "Courier");
      const tracking = strVar(v, "trackingNumber", "N/A");
      const status = strVar(v, "orderFulfillmentStatusAfter", "FULFILLED");
      ctaUrl = ctaUrl || strVar(v, "trackingUrl");
      if (locale === "zh-CN") {
        subject = subject || `包裹已发出 · ${orderRef}`;
        headline = `您的订单 ${orderRef} 已有包裹发出`;
        bodyLines = [
          `承运商：${carrier} · 运单号：${tracking}`,
          `订单履约状态：${status}`,
        ];
        ctaLabel = "追踪物流包裹";
      } else if (locale === "de-DE") {
        subject = subject || `Versandbestätigung · ${orderRef}`;
        headline = `Ein Paket zu Bestellung ${orderRef} wurde versendet`;
        bodyLines = [`Versanddienstleister: ${carrier} · Sendungsnummer: ${tracking}`];
        ctaLabel = "Sendung verfolgen";
      } else if (locale === "ja-JP") {
        subject = subject || `発送のお知らせ · ${orderRef}`;
        headline = `ご注文 ${orderRef} の商品を発送しました`;
        bodyLines = [`配送業者：${carrier} ・ 追跡番号：${tracking}`];
        ctaLabel = "配送状況を確認";
      } else {
        subject = subject || `Shipment Dispatched · ${orderRef}`;
        headline = `A parcel for order ${orderRef} is on its way`;
        bodyLines = [
          `Carrier: ${carrier} · Tracking: ${tracking}`,
          `Fulfillment status: ${status}`,
        ];
        ctaLabel = "Track Shipment";
      }
      break;
    }

    case "customer.password_reset_requested": {
      const expiresAt = strVar(v, "expiresAt");
      if (locale === "zh-CN") {
        subject = subject || "重置您的账号密码";
        headline = "密码重置请求";
        bodyLines = [
          `请使用下方安全令牌重置密码（有效期至 ${expiresAt}）：`,
          strVar(v, "resetToken"),
        ];
        ctaLabel = "立即重置密码";
      } else if (locale === "de-DE") {
        subject = subject || "Passwort zurücksetzen";
        headline = "Anfrage zum Zurücksetzen des Passworts";
        bodyLines = [`Gültig bis ${expiresAt}. Token: ${strVar(v, "resetToken")}`];
        ctaLabel = "Passwort zurücksetzen";
      } else if (locale === "ja-JP") {
        subject = subject || "パスワード再設定のご案内";
        headline = "パスワード再設定リクエスト";
        bodyLines = [`有効期限：${expiresAt} / トークン：${strVar(v, "resetToken")}`];
        ctaLabel = "パスワードを再設定する";
      } else {
        subject = subject || "Reset Your Password";
        headline = "Password Reset Requested";
        bodyLines = [
          `Use this single-use token before ${expiresAt}:`,
          strVar(v, "resetToken"),
        ];
        ctaLabel = "Reset Password";
      }
      break;
    }

    case "rma.approved":
    case "rma.rejected":
    case "order.rma.refunded": {
      const orderRef = strVar(v, "orderId", "ORDER");
      const note = strVar(v, "resolutionNote") || strVar(v, "reason");
      const refundAmount = strVar(v, "totalRefundGrossAmount");
      if (locale === "zh-CN") {
        subject =
          subject ||
          (params.templateId === "rma.approved"
            ? `售后申请已批准 · ${orderRef}`
            : params.templateId === "rma.rejected"
              ? `售后申请更新 · ${orderRef}`
              : `退款已处理 · ${orderRef}`);
        headline = subject;
        bodyLines = [
          ...(refundAmount ? [`退款金额（最小货币单位）：${refundAmount}`] : []),
          ...(note ? [`处理说明：${note}`] : []),
        ];
      } else {
        subject =
          subject ||
          (params.templateId === "rma.approved"
            ? `Return Approved · ${orderRef}`
            : params.templateId === "rma.rejected"
              ? `Return Request Update · ${orderRef}`
              : `Refund Processed · ${orderRef}`);
        headline = subject;
        bodyLines = [
          ...(refundAmount ? [`Refund amount (minor units): ${refundAmount}`] : []),
          ...(note ? [`Note: ${note}`] : []),
        ];
      }
      break;
    }

    case "fulfillment.delivered.v1": {
      const orderRef = strVar(v, "orderNumber") || strVar(v, "orderId", "ORDER");
      const carrier = strVar(v, "carrier", "Courier");
      const tracking = strVar(v, "trackingNumber", "N/A");
      const location = strVar(v, "location");
      if (locale === "zh-CN") {
        subject = subject || `包裹已签收 · ${orderRef}`;
        headline = `您的订单 ${orderRef} 已完成派送`;
        bodyLines = [
          `承运商：${carrier} · 运单号：${tracking}`,
          ...(location ? [`签收地点：${location}`] : []),
        ];
      } else if (locale === "de-DE") {
        subject = subject || `Zugestellt · ${orderRef}`;
        headline = `Ihre Bestellung ${orderRef} wurde zugestellt`;
        bodyLines = [`${carrier} · ${tracking}${location ? ` (${location})` : ""}`];
      } else if (locale === "ja-JP") {
        subject = subject || `配達完了のお知らせ · ${orderRef}`;
        headline = `ご注文 ${orderRef} のお届けが完了しました`;
        bodyLines = [`配送業者：${carrier} ・ 追跡番号：${tracking}`];
      } else {
        subject = subject || `Delivered · ${orderRef}`;
        headline = `Your order ${orderRef} has been delivered`;
        bodyLines = [
          `Carrier: ${carrier} · Tracking: ${tracking}`,
          ...(location ? [`Location: ${location}`] : []),
        ];
      }
      break;
    }

    case "cart.abandoned.v1": {
      const cartId = strVar(v, "cartId");
      const wave = strVar(v, "wave", "1");
      const itemCount = strVar(v, "itemCount", "1");
      if (locale === "zh-CN") {
        subject = subject || `您的购物车还有 ${itemCount} 件心仪商品`;
        headline = wave === "2" ? "最后提醒：您的精选商品仍为您保留" : "忘记完成结账了吗？";
        bodyLines = [`您的购物车（${cartId}）中还有 ${itemCount} 件商品等待结算。`];
        ctaLabel = "返回继续结账";
      } else if (locale === "de-DE") {
        subject = subject || `Ihr Warenkorb wartet auf Sie (${itemCount} Artikel)`;
        headline = "Möchten Sie Ihre Bestellung abschließen?";
        bodyLines = [`In Ihrem Warenkorb (${cartId}) warten noch ${itemCount} Artikel.`];
        ctaLabel = "Zur Kasse zurückkehren";
      } else if (locale === "ja-JP") {
        subject = subject || `カートに ${itemCount} 点の商品が残っています`;
        headline = "お買い物の手続きを完了しませんか？";
        bodyLines = [`カート (${cartId}) に ${itemCount} 点の商品が保存されています。`];
        ctaLabel = "チェックアウトへ進む";
      } else {
        subject = subject || `You left ${itemCount} item(s) in your cart`;
        headline =
          wave === "2"
            ? "Final reminder: your reserved cart is waiting"
            : "Still thinking it over?";
        bodyLines = [`You have ${itemCount} item(s) waiting in cart ${cartId}.`];
        ctaLabel = "Resume Checkout";
      }
      break;
    }

    case "gift_card.issued.v1": {
      const code = strVar(v, "code", "GC-XXXX");
      const currency = strVar(v, "currencyCode", "USD");
      const initialMinor = strVar(v, "initialBalanceMinor", "0");
      const note = strVar(v, "note", "");
      if (locale === "zh-CN") {
        subject = subject || `您收到一张数字礼品卡 (${code})`;
        headline = "您的数字礼品卡已生效";
        bodyLines = [
          `礼品卡码: ${code}`,
          `面额 (${currency} 最小单位): ${initialMinor}`,
          ...(note ? [`留言: ${note}`] : []),
        ];
      } else if (locale === "de-DE") {
        subject = subject || `Ihre digitale Geschenkkarte (${code})`;
        headline = "Ihre Geschenkkarte ist aktiv";
        bodyLines = [
          `Geschenkkartencode: ${code}`,
          `Guthaben (${currency} kleinste Einheit): ${initialMinor}`,
          ...(note ? [`Nachricht: ${note}`] : []),
        ];
      } else if (locale === "ja-JP") {
        subject = subject || `デジタルギフトカードをお届けします (${code})`;
        headline = "ギフトカードが発行されました";
        bodyLines = [
          `ギフトカードコード: ${code}`,
          `残高 (${currency} 最小単位): ${initialMinor}`,
          ...(note ? [`メッセージ: ${note}`] : []),
        ];
      } else {
        subject = subject || `Your Digital Gift Card is Ready (${code})`;
        headline = "You received a Gift Card";
        bodyLines = [
          `Gift Card Code: ${code}`,
          `Initial Balance (${currency} minor units): ${initialMinor}`,
          ...(note ? [`Note: ${note}`] : []),
        ];
      }
      break;
    }

    case "subscription.renewed.v1": {
      const title = strVar(v, "productTitle", "Subscription Item");
      const orderNum = strVar(v, "orderNumber", strVar(v, "orderId", ""));
      const nextAt = strVar(v, "nextBillingAt", "");
      if (locale === "zh-CN") {
        subject = subject || `订阅续期成功 · 订单 ${orderNum}`;
        headline = "您的自动补货订阅已成功续期";
        bodyLines = [`订阅商品: ${title}`, `生成订单号: ${orderNum}`, `下次扣款日期: ${nextAt}`];
      } else if (locale === "de-DE") {
        subject = subject || `Abo verlaengert · Bestellung ${orderNum}`;
        headline = "Ihre regelmaessige Lieferung wurde bestaetigt";
        bodyLines = [`Produkt: ${title}`, `Bestellnummer: ${orderNum}`, `Naechste Abrechnung: ${nextAt}`];
      } else if (locale === "ja-JP") {
        subject = subject || `定期便を更新しました・注文 ${orderNum}`;
        headline = "定期便の更新決済が完了しました";
        bodyLines = [`対象商品: ${title}`, `注文番号: ${orderNum}`, `次回お届け予定: ${nextAt}`];
      } else {
        subject = subject || `Subscription Renewed · Order ${orderNum}`;
        headline = "Your auto-replenishment order is confirmed";
        bodyLines = [`Product: ${title}`, `Order Number: ${orderNum}`, `Next Billing Date: ${nextAt}`];
      }
      break;
    }

    case "subscription.dunning_failed.v1": {
      const title = strVar(v, "productTitle", "Subscription Item");
      const attempt = strVar(v, "attemptNumber", "1");
      const finalCancel = v["finalCancellation"] === true || String(v["finalCancellation"]) === "true";
      if (locale === "zh-CN") {
        subject = subject || (finalCancel ? `订阅已因扣款失败自动取消 (${title})` : `订阅续期扣款失败提醒 (第 ${attempt} 次)`);
        headline = finalCancel ? "您的订阅已取消" : "请更新您的支付方式以保留订阅";
        bodyLines = [`订阅商品: ${title}`, `失败次数: 第 ${attempt} 次`];
      } else if (locale === "de-DE") {
        subject = subject || (finalCancel ? `Abo wegen Zahlungsfehler beendet (${title})` : `Zahlung fuer Abo fehlgeschlagen (Versuch ${attempt})`);
        headline = finalCancel ? "Ihr Abo wurde beendet" : "Bitte aktualisieren Sie Ihre Zahlungsmethode";
        bodyLines = [`Produkt: ${title}`, `Versuch: ${attempt}`];
      } else if (locale === "ja-JP") {
        subject = subject || (finalCancel ? `決済エラーにより定期便を解約しました (${title})` : `定期便の決済に失敗しました (${attempt} 回目)`);
        headline = finalCancel ? "定期便が自動解約されました" : "お支払い方法を更新してください";
        bodyLines = [`対象商品: ${title}`, `試行回数: ${attempt}`];
      } else {
        subject = subject || (finalCancel ? `Subscription cancelled after payment failures (${title})` : `Action needed: subscription payment failed (attempt ${attempt})`);
        headline = finalCancel ? "Your subscription has been cancelled" : "Please update your payment method";
        bodyLines = [`Product: ${title}`, `Attempt: ${attempt}`];
      }
      break;
    }

    default: {
      subject = subject || strVar(v, "subject", `Notification · ${params.templateId}`);
      headline = subject;
      bodyLines = [strVar(v, "message", "This is a transactional notification from Super Ecommerce.")];
      break;
    }
  }

  const textParts = [headline, "", ...bodyLines];
  if (ctaUrl) {
    textParts.push("", `${ctaLabel || "Open Link"}: ${ctaUrl}`);
  }
  const text = textParts.join("\n").trim();

  const htmlParagraphs = bodyLines
    .map((line) => `<p style="margin:0 0 12px;color:#334155;line-height:1.6">${escapeHtml(line)}</p>`)
    .join("");
  const htmlCta = ctaUrl
    ? `<p style="margin:20px 0 0"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:10px 18px;background:#0f172a;color:#fff;text-decoration:none;border-radius:6px;font-weight:600">${escapeHtml(ctaLabel || "View Details")}</a></p>`
    : "";
  const html = `<!doctype html><html lang="${locale}"><body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;padding:24px"><div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:24px"><h1 style="margin:0 0 16px;font-size:20px;color:#0f172a">${escapeHtml(headline)}</h1>${htmlParagraphs}${htmlCta}</div></body></html>`;

  return { locale, subject, text, html };
}

// ----------------------------------------------------------------------------
// 1. Resend HTTP Adapter (zero-dep fetch)
// ----------------------------------------------------------------------------

export interface ResendAdapterOptions {
  readonly apiKey: string;
  readonly fromEmail: string;
  readonly apiBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class ResendHttpNotificationAdapter implements NotificationSenderPort {
  readonly providerId = "resend-http";
  private readonly apiKey: string;
  private readonly fromEmail: string;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ResendAdapterOptions) {
    if (!options.apiKey.trim()) {
      throw new Error("Resend API key is required");
    }
    if (!options.fromEmail.trim()) {
      throw new Error("Resend fromEmail is required");
    }
    this.apiKey = options.apiKey.trim();
    this.fromEmail = options.fromEmail.trim();
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.resend.com").replace(/\/+$/, "");
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 10_000);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async send(message: NotificationMessage): Promise<{ readonly messageId: string }> {
    const rendered = renderTransactionalEmailTemplate({
      templateId: message.templateId,
      locale: String(message.variables["locale"] ?? "en-US"),
      variables: message.variables,
      subjectOverride: message.subject,
    });
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      "content-type": "application/json",
    };
    if (message.idempotencyKey) {
      headers["idempotency-key"] = message.idempotencyKey;
    }

    const res = await this.fetchImpl(`${this.apiBaseUrl}/emails`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: this.fromEmail,
        to: [message.recipient],
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        `Resend API HTTP ${res.status}: ${String(data["message"] ?? data["error"] ?? "send failed")}`
      );
    }
    return { messageId: String(data["id"] ?? `resend_${randomUUID()}`) };
  }
}

// ----------------------------------------------------------------------------
// 2. Pure Node.js SMTP + STARTTLS / TLS Adapter (node:net + node:tls)
// ----------------------------------------------------------------------------

export interface SmtpTlsAdapterOptions {
  readonly host: string;
  readonly port: number;
  readonly secure?: boolean;
  readonly requireStartTls?: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly fromEmail: string;
  readonly heloDomain?: string;
  readonly timeoutMs?: number;
  readonly rejectUnauthorized?: boolean;
}

class SmtpLineReader {
  private socket: Socket | TLSSocket;
  private buffer = "";
  private waiter: {
    resolve: (reply: { code: number; lines: string[] }) => void;
    reject: (err: Error) => void;
  } | null = null;
  private queuedReplies: { code: number; lines: string[] }[] = [];
  private accLines: string[] = [];
  private closedError: Error | null = null;

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: Socket | TLSSocket): void {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.drainBuffer();
    });
    socket.on("error", (err) => {
      this.closedError = err instanceof Error ? err : new Error(String(err));
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(this.closedError);
      }
    });
    socket.on("close", () => {
      if (!this.closedError) {
        this.closedError = new Error("SMTP connection closed unexpectedly");
      }
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(this.closedError);
      }
    });
  }

  private drainBuffer(): void {
    let idx = this.buffer.indexOf("\r\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.accLines.push(line);
      if (/^\d{3} /.test(line)) {
        const code = Number(line.slice(0, 3));
        const reply = { code, lines: this.accLines };
        this.accLines = [];
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w.resolve(reply);
        } else {
          this.queuedReplies.push(reply);
        }
      }
      idx = this.buffer.indexOf("\r\n");
    }
  }

  readReply(timeoutMs: number): Promise<{ code: number; lines: string[] }> {
    if (this.queuedReplies.length > 0) {
      return Promise.resolve(this.queuedReplies.shift()!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          reject(new Error(`SMTP response timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.waiter = {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }

  async command(line: string, expectedCodes: readonly number[], timeoutMs: number) {
    this.socket.write(`${line}\r\n`);
    const reply = await this.readReply(timeoutMs);
    if (!expectedCodes.includes(reply.code)) {
      throw new Error(`SMTP error (${reply.code}): ${reply.lines.join(" | ")}`);
    }
    return reply;
  }
}

function sanitizeHeaderValue(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").trim();
}

function extractAngleAddress(raw: string): string {
  const match = /<([^<>]+)>/.exec(raw);
  return (match?.[1] ?? raw).replace(/[\r\n<>]+/g, "").trim();
}

function dotStuffSmtpBody(raw: string): string {
  return raw.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

export class SmtpTlsNotificationAdapter implements NotificationSenderPort {
  readonly providerId = "smtp-tls";
  private readonly options: SmtpTlsAdapterOptions;

  constructor(options: SmtpTlsAdapterOptions) {
    if (!options.host.trim()) throw new Error("SMTP host is required");
    if (!options.fromEmail.trim()) throw new Error("SMTP fromEmail is required");
    this.options = options;
  }

  async send(message: NotificationMessage): Promise<{ readonly messageId: string }> {
    const timeoutMs = Math.max(1_000, this.options.timeoutMs ?? 15_000);
    const rendered = renderTransactionalEmailTemplate({
      templateId: message.templateId,
      locale: String(message.variables["locale"] ?? "en-US"),
      variables: message.variables,
      subjectOverride: message.subject,
    });

    const msgId = `<${randomUUID()}@${this.options.heloDomain ?? "super-ecommerce.local"}>`;
    const fromAddr = extractAngleAddress(this.options.fromEmail);
    const toAddr = extractAngleAddress(message.recipient);

    let socket: Socket | TLSSocket = this.options.secure
      ? connectTls({
          host: this.options.host,
          port: this.options.port,
          servername: this.options.host,
          rejectUnauthorized: this.options.rejectUnauthorized ?? true,
        })
      : createConnection({ host: this.options.host, port: this.options.port });

    const reader = new SmtpLineReader(socket);

    try {
      const greeting = await reader.readReply(timeoutMs);
      if (greeting.code !== 220) {
        throw new Error(`SMTP greeting rejected (${greeting.code}): ${greeting.lines.join(" | ")}`);
      }

      const heloHost = this.options.heloDomain ?? "super-ecommerce.local";
      const ehlo = await reader.command(`EHLO ${heloHost}`, [250], timeoutMs);
      const supportsStartTls = ehlo.lines.some((l) => /STARTTLS/i.test(l));

      if (!this.options.secure && (supportsStartTls || this.options.requireStartTls)) {
        await reader.command("STARTTLS", [220], timeoutMs);
        socket.removeAllListeners("data");
        socket.removeAllListeners("error");
        socket.removeAllListeners("close");
        const tlsSocket = await new Promise<TLSSocket>((resolve, reject) => {
          const upgraded = connectTls(
            {
              socket: socket as Socket,
              servername: this.options.host,
              rejectUnauthorized: this.options.rejectUnauthorized ?? true,
            },
            () => resolve(upgraded)
          );
          upgraded.once("error", reject);
        });
        socket = tlsSocket;
        reader.attach(tlsSocket);
        await reader.command(`EHLO ${heloHost}`, [250], timeoutMs);
      }

      if (this.options.username !== undefined && this.options.password !== undefined) {
        const authPayload = Buffer.from(
          `\u0000${this.options.username}\u0000${this.options.password}`,
          "utf8"
        ).toString("base64");
        await reader.command(`AUTH PLAIN ${authPayload}`, [235], timeoutMs);
      }

      await reader.command(`MAIL FROM:<${fromAddr}>`, [250], timeoutMs);
      await reader.command(`RCPT TO:<${toAddr}>`, [250, 251], timeoutMs);
      await reader.command("DATA", [354], timeoutMs);

      const boundary = `super_mime_${randomUUID().replace(/-/g, "")}`;
      const mimeBody = [
        `From: ${sanitizeHeaderValue(this.options.fromEmail)}`,
        `To: ${sanitizeHeaderValue(message.recipient)}`,
        `Subject: =?UTF-8?B?${Buffer.from(rendered.subject, "utf8").toString("base64")}?=`,
        `Message-ID: ${msgId}`,
        `Date: ${new Date().toUTCString()}`,
        `MIME-Version: 1.0`,
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        ``,
        `--${boundary}`,
        `Content-Type: text/plain; charset="utf-8"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        Buffer.from(rendered.text, "utf8").toString("base64"),
        `--${boundary}`,
        `Content-Type: text/html; charset="utf-8"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        Buffer.from(rendered.html, "utf8").toString("base64"),
        `--${boundary}--`,
      ].join("\r\n");

      socket.write(`${dotStuffSmtpBody(mimeBody)}\r\n.\r\n`);
      const dataReply = await reader.readReply(timeoutMs);
      if (dataReply.code !== 250) {
        throw new Error(`SMTP DATA rejected (${dataReply.code}): ${dataReply.lines.join(" | ")}`);
      }
      await reader.command("QUIT", [221], timeoutMs).catch(() => {});
      return { messageId: msgId };
    } finally {
      socket.destroy();
    }
  }
}

/**
 * Resolves a production NotificationSenderPort from environment variables:
 * 1. `RESEND_API_KEY` -> `ResendHttpNotificationAdapter`
 * 2. `SMTP_HOST`      -> `SmtpTlsNotificationAdapter`
 * 3. Fallback         -> `InMemoryNotificationAdapter` (local dev/tests)
 */
export function createNotificationSenderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch
): NotificationSenderPort {
  const fromEmail =
    env["SUPER_EMAIL_FROM"]?.trim() || "Super Ecommerce <noreply@super-ecommerce.local>";
  const resendKey = env["RESEND_API_KEY"]?.trim();
  if (resendKey) {
    return new ResendHttpNotificationAdapter({
      apiKey: resendKey,
      fromEmail,
      apiBaseUrl: env["RESEND_API_BASE_URL"],
      fetchImpl,
    });
  }
  const smtpHost = env["SMTP_HOST"]?.trim();
  if (smtpHost) {
    const port = Number(env["SMTP_PORT"] ?? "587");
    return new SmtpTlsNotificationAdapter({
      host: smtpHost,
      port: Number.isSafeInteger(port) && port > 0 ? port : 587,
      secure: env["SMTP_SECURE"] === "1" || env["SMTP_SECURE"] === "true" || port === 465,
      requireStartTls: env["SMTP_REQUIRE_STARTTLS"] === "1",
      username: env["SMTP_USER"],
      password: env["SMTP_PASS"],
      fromEmail,
      heloDomain: env["SMTP_HELO_DOMAIN"],
    });
  }
  return new InMemoryNotificationAdapter();
}

// ----------------------------------------------------------------------------
// 3. Idempotent PostgreSQL Notification Delivery Audit & Outbox Email Subscriber
// ----------------------------------------------------------------------------

const EMAIL_OUTBOX_EVENT_TYPES = new Set([
  "order.created",
  "fulfillment.dispatched.v1",
  "fulfillment.delivered.v1",
  "customer.password_reset_requested",
  "rma.approved",
  "rma.rejected",
  "order.rma.refunded",
  "cart.abandoned.v1",
  "gift_card.issued.v1",
  "subscription.renewed.v1",
  "subscription.dunning_failed.v1",
]);

function mapDeliveryRow(row: Record<string, unknown>): NotificationDeliveryRecord {
  return {
    id: String(row["id"]),
    idempotencyKey: String(row["idempotency_key"]),
    eventId: row["event_id"] ? String(row["event_id"]) : null,
    eventType: String(row["event_type"]),
    channel: String(row["channel"]) === "SMS" ? "SMS" : "EMAIL",
    providerId: String(row["provider_id"]),
    recipient: String(row["recipient"]),
    locale: String(row["locale"] ?? "en-US"),
    templateId: String(row["template_id"]),
    subject: String(row["subject"]),
    status: String(row["status"]) as NotificationDeliveryRecord["status"],
    providerMessageId: row["provider_message_id"] ? String(row["provider_message_id"]) : null,
    errorMessage: row["error_message"] ? String(row["error_message"]) : null,
    createdAt: String(row["created_at"]),
  };
}

export class PgNotificationDeliveryService {
  private readonly pool: PgPoolLike;
  private readonly sender: NotificationSenderPort;
  private readonly storefrontBaseUrl: string;

  constructor(deps: {
    readonly pool: PgPoolLike;
    readonly sender?: NotificationSenderPort;
    readonly storefrontBaseUrl?: string;
  }) {
    this.pool = deps.pool;
    this.sender = deps.sender ?? createNotificationSenderFromEnv();
    this.storefrontBaseUrl = (
      deps.storefrontBaseUrl ??
      process.env["SUPER_STOREFRONT_BASE_URL"] ??
      "https://shop.super-ecommerce.local"
    ).replace(/\/+$/, "");
  }

  getProviderId(): string {
    return this.sender.providerId;
  }

  private runner(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pool;
  }

  async listDeliveries(limit = 50, tx?: PgTxClient): Promise<readonly NotificationDeliveryRecord[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const res = await this.runner(tx).query<Record<string, unknown>>(
      `SELECT * FROM notification_deliveries ORDER BY created_at DESC LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map(mapDeliveryRow);
  }

  async sendTestEmail(params: {
    readonly recipient: string;
    readonly locale?: string;
    readonly subject?: string;
    readonly message?: string;
  }): Promise<NotificationDeliveryRecord> {
    const recipient = params.recipient.trim().toLowerCase();
    if (!recipient || !recipient.includes("@")) {
      throw new Error("Valid recipient email is required");
    }
    const idempotencyKey = `test:${randomUUID()}`;
    return await this.deliverEmail({
      idempotencyKey,
      eventId: null,
      eventType: "notification.test",
      recipient,
      locale: params.locale ?? "en-US",
      templateId: "notification.test",
      subjectOverride: params.subject ?? "Super Ecommerce Email Channel Test",
      variables: {
        locale: params.locale ?? "en-US",
        message:
          params.message ??
          "Your transactional email adapter is connected and ready for production notifications.",
      },
    });
  }

  private async resolveRecipientForPayload(payload: Record<string, unknown>): Promise<{
    email: string | null;
    locale: string;
  }> {
    let locale = typeof payload["locale"] === "string" && payload["locale"].trim()
      ? payload["locale"].trim()
      : "en-US";
    const directEmail =
      (typeof payload["email"] === "string" && payload["email"].trim()) ||
      (typeof payload["guestEmail"] === "string" && payload["guestEmail"].trim()) ||
      (typeof payload["recipientEmail"] === "string" && payload["recipientEmail"].trim()) ||
      "";
    if (directEmail && directEmail.includes("@")) {
      return { email: directEmail.toLowerCase(), locale };
    }

    let customerId =
      typeof payload["customerId"] === "string" && payload["customerId"].trim()
        ? payload["customerId"].trim()
        : null;

    const orderId =
      typeof payload["orderId"] === "string" && payload["orderId"].trim()
        ? payload["orderId"].trim()
        : null;

    if (!customerId && orderId) {
      const orderRes = await this.pool.query<{
        customer_id: string | null;
        guest_email?: string | null;
        locale?: string | null;
      }>(
        `SELECT customer_id, guest_email, locale FROM orders WHERE id = $1`,
        [orderId]
      );
      const row = orderRes.rows[0];
      if (row?.locale) locale = row.locale;
      if (row?.guest_email && row.guest_email.includes("@")) {
        return { email: row.guest_email.trim().toLowerCase(), locale };
      }
      customerId = row?.customer_id ?? null;
    }

    if (customerId) {
      const custRes = await this.pool.query<{ email: string }>(
        `SELECT email FROM customers WHERE customer_id = $1`,
        [customerId]
      );
      const foundEmail = custRes.rows[0]?.email?.trim().toLowerCase();
      if (foundEmail && foundEmail.includes("@")) {
        return { email: foundEmail, locale };
      }
    }

    return { email: null, locale };
  }

  async deliverEmail(params: {
    readonly idempotencyKey: string;
    readonly eventId: string | null;
    readonly eventType: string;
    readonly recipient: string;
    readonly locale?: string;
    readonly templateId: string;
    readonly subjectOverride?: string;
    readonly variables: Readonly<Record<string, string | number | boolean>>;
  }): Promise<NotificationDeliveryRecord> {
    const existing = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM notification_deliveries WHERE idempotency_key = $1`,
      [params.idempotencyKey]
    );
    if (existing.rows[0]) {
      return mapDeliveryRow(existing.rows[0]);
    }

    const rendered = renderTransactionalEmailTemplate({
      templateId: params.templateId,
      locale: params.locale,
      variables: params.variables,
      subjectOverride: params.subjectOverride,
    });
    const id = `nd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    try {
      const sent = await this.sender.send({
        channel: "EMAIL",
        recipient: params.recipient,
        templateId: params.templateId,
        subject: rendered.subject,
        variables: { ...params.variables, locale: rendered.locale },
        idempotencyKey: params.idempotencyKey,
      });

      const inserted = await this.pool.query<Record<string, unknown>>(
        `INSERT INTO notification_deliveries (
           id, idempotency_key, event_id, event_type, channel, provider_id,
           recipient, locale, template_id, subject, status,
           provider_message_id, error_message, payload_json, created_at
         ) VALUES (
           $1, $2, $3, $4, 'EMAIL', $5,
           $6, $7, $8, $9, 'SENT',
           $10, NULL, $11::jsonb, $12::timestamptz
         )
         ON CONFLICT (idempotency_key) DO UPDATE SET
           status = excluded.status,
           provider_message_id = excluded.provider_message_id
         RETURNING *`,
        [
          id,
          params.idempotencyKey,
          params.eventId,
          params.eventType,
          this.sender.providerId,
          params.recipient,
          rendered.locale,
          params.templateId,
          rendered.subject,
          sent.messageId,
          serializeWithBigInt(params.variables),
          nowIso,
        ]
      );
      return mapDeliveryRow(inserted.rows[0]!);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.pool
        .query(
          `INSERT INTO notification_deliveries (
             id, idempotency_key, event_id, event_type, channel, provider_id,
             recipient, locale, template_id, subject, status,
             provider_message_id, error_message, payload_json, created_at
           ) VALUES (
             $1, $2, $3, $4, 'EMAIL', $5,
             $6, $7, $8, $9, 'FAILED',
             NULL, $10, $11::jsonb, $12::timestamptz
           )
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            id,
            params.idempotencyKey,
            params.eventId,
            params.eventType,
            this.sender.providerId,
            params.recipient,
            rendered.locale,
            params.templateId,
            rendered.subject,
            errorMessage,
            serializeWithBigInt(params.variables),
            nowIso,
          ]
        )
        .catch(() => {});
      throw err;
    }
  }

  /**
   * Builds an `OutboxSubscriber` that turns lifecycle domain events into idempotent
   * multilingual transactional emails.
   */
  createOutboxEmailSubscriber(): OutboxSubscriber {
    return {
      name: `outbox-email-${this.sender.providerId}`,
      eventPattern: "*",
      handle: async (envelope) => {
        if (!EMAIL_OUTBOX_EVENT_TYPES.has(envelope.event.eventType)) {
          return;
        }
        const parsedPayload = deserializeWithBigInt<Record<string, unknown>>(
          envelope.rawPayloadJson
        );
        const payload =
          parsedPayload && typeof parsedPayload === "object" ? parsedPayload : {};
        const { email, locale } = await this.resolveRecipientForPayload(payload);
        if (!email) {
          // Record SKIPPED audit row when an order/event has no email recipient (e.g. anonymous test)
          const id = `nd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          await this.pool.query(
            `INSERT INTO notification_deliveries (
               id, idempotency_key, event_id, event_type, channel, provider_id,
               recipient, locale, template_id, subject, status,
               error_message, payload_json, created_at
             ) VALUES (
               $1, $2, $3, $4, 'EMAIL', $5,
               'none', $6, $4, $4, 'SKIPPED',
               'No customer or guest email address resolved for event', $7::jsonb, $8::timestamptz
             )
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [
              id,
              `email:${envelope.event.id}`,
              envelope.event.id,
              envelope.event.eventType,
              this.sender.providerId,
              locale,
              envelope.rawPayloadJson,
              new Date().toISOString(),
            ]
          );
          return;
        }

        const variables: Record<string, string | number | boolean> = { locale };
        for (const [k, val] of Object.entries(payload)) {
          if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
            variables[k] = val;
          } else if (typeof val === "bigint") {
            variables[k] = val.toString();
          }
        }

        if (
          envelope.event.eventType === "order.created" &&
          typeof variables["guestOrderAccessToken"] === "string"
        ) {
          const ref = String(variables["orderNumber"] ?? variables["orderId"] ?? "");
          variables["actionUrl"] =
            `${this.storefrontBaseUrl}/${encodeURIComponent(locale)}/orders/lookup?order=${encodeURIComponent(ref)}&token=${encodeURIComponent(String(variables["guestOrderAccessToken"]))}`;
        } else if (
          envelope.event.eventType === "customer.password_reset_requested" &&
          typeof variables["resetToken"] === "string"
        ) {
          variables["actionUrl"] =
            `${this.storefrontBaseUrl}/${encodeURIComponent(locale)}/account?resetToken=${encodeURIComponent(String(variables["resetToken"]))}`;
        } else if (
          envelope.event.eventType === "cart.abandoned.v1" &&
          typeof variables["cartId"] === "string"
        ) {
          variables["actionUrl"] =
            `${this.storefrontBaseUrl}/${encodeURIComponent(locale)}/checkout?cartId=${encodeURIComponent(String(variables["cartId"]))}`;
        }

        await this.deliverEmail({
          idempotencyKey: `email:${envelope.event.id}`,
          eventId: envelope.event.id,
          eventType: envelope.event.eventType,
          recipient: email,
          locale,
          templateId: envelope.event.eventType,
          variables,
        });
      },
    };
  }
}
