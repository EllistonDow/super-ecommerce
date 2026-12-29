/**
 * Production Pre-Flight Environment Validator (`apps/api/src/env-doctor.ts`).
 *
 * Run via `npm run doctor` or `npm run doctor -- --json`.
 * Never prints secret values — reports pass/warn/fail status and remediation guidance.
 */

import { pathToFileURL } from "node:url";
import { productionCheckoutPolicyFromEnv } from "./production-checkout.ts";

export type EnvCheckSeverity = "CRITICAL" | "RECOMMENDED";
export type EnvCheckStatus = "PASS" | "WARN" | "FAIL";

export interface EnvDoctorCheckItem {
  readonly id: string;
  readonly severity: EnvCheckSeverity;
  readonly status: EnvCheckStatus;
  readonly summary: string;
  readonly remediation?: string;
}

export interface EnvDoctorReport {
  readonly readyForProduction: boolean;
  readonly criticalFailures: number;
  readonly warnings: number;
  readonly passed: number;
  readonly checks: readonly EnvDoctorCheckItem[];
  readonly evaluatedAtIso: string;
}

function byteLen(raw: string | undefined): number {
  return raw ? Buffer.byteLength(raw.trim(), "utf8") : 0;
}

export function evaluateProductionEnvReadiness(
  env: NodeJS.ProcessEnv = process.env
): EnvDoctorReport {
  const checks: EnvDoctorCheckItem[] = [];

  // 1. PostgreSQL Wire Protocol + Password
  const pgWire = env["SUPER_PG_USE_WIRE"] === "1";
  const pgPassLen = byteLen(env["SUPER_PG_PASSWORD"]);
  if (pgWire && pgPassLen >= 8) {
    checks.push({
      id: "postgres.wire",
      severity: "CRITICAL",
      status: "PASS",
      summary: `PostgreSQL wire protocol enabled (${env["SUPER_PG_HOST"] ?? "127.0.0.1"}:${env["SUPER_PG_PORT"] ?? "5432"})`,
    });
  } else {
    checks.push({
      id: "postgres.wire",
      severity: "CRITICAL",
      status: "FAIL",
      summary: "PostgreSQL wire protocol or password is not configured for production",
      remediation: "Set SUPER_PG_USE_WIRE=1, SUPER_PG_HOST, SUPER_PG_DATABASE, SUPER_PG_USER, and a strong SUPER_PG_PASSWORD (>= 8 chars).",
    });
  }

  // 2. PostgreSQL TLS
  const pgSsl = (env["SUPER_PG_SSL"] ?? "").trim().toLowerCase();
  if (pgSsl === "require" || pgSsl === "verify-full") {
    checks.push({
      id: "postgres.ssl",
      severity: "RECOMMENDED",
      status: "PASS",
      summary: `PostgreSQL TLS enforced (SUPER_PG_SSL=${pgSsl})`,
    });
  } else {
    checks.push({
      id: "postgres.ssl",
      severity: "RECOMMENDED",
      status: "WARN",
      summary: "PostgreSQL TLS is not enforced",
      remediation: "Set SUPER_PG_SSL=require (or verify-full with CA trust) for cloud PostgreSQL instances.",
    });
  }

  // 3. Cryptographic Session Secrets (Admin & Customer must both be >= 32 bytes and distinct)
  const adminSecret = env["SUPER_ADMIN_SESSION_SECRET"]?.trim() ?? "";
  const customerSecret = env["SUPER_CUSTOMER_SESSION_SECRET"]?.trim() ?? "";
  const adminOk = byteLen(adminSecret) >= 32;
  const custOk = byteLen(customerSecret) >= 32;
  const distinctOk = adminOk && custOk && adminSecret !== customerSecret;

  checks.push(
    adminOk
      ? {
          id: "auth.admin_secret",
          severity: "CRITICAL",
          status: "PASS",
          summary: `SUPER_ADMIN_SESSION_SECRET configured (${byteLen(adminSecret)} bytes)`,
        }
      : {
          id: "auth.admin_secret",
          severity: "CRITICAL",
          status: "FAIL",
          summary: "SUPER_ADMIN_SESSION_SECRET missing or shorter than 32 bytes",
          remediation: "Generate with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
        }
  );

  checks.push(
    distinctOk
      ? {
          id: "auth.customer_secret",
          severity: "CRITICAL",
          status: "PASS",
          summary: `SUPER_CUSTOMER_SESSION_SECRET configured (${byteLen(customerSecret)} bytes, isolated from admin secret)`,
        }
      : {
          id: "auth.customer_secret",
          severity: "CRITICAL",
          status: "FAIL",
          summary:
            adminOk && custOk && adminSecret === customerSecret
              ? "SUPER_CUSTOMER_SESSION_SECRET must not match SUPER_ADMIN_SESSION_SECRET"
              : "SUPER_CUSTOMER_SESSION_SECRET missing or shorter than 32 bytes",
          remediation: "Provision an independent >= 32-byte secret for customer sessions.",
        }
  );

  // 4. Stripe Live Payment & Webhook Signing
  const stripeKey = env["STRIPE_SECRET_KEY"]?.trim() ?? "";
  const stripeWh = env["STRIPE_WEBHOOK_SECRET"]?.trim() ?? "";
  if (stripeKey.startsWith("sk_") && byteLen(stripeWh) >= 16) {
    const isTestInProd = env["NODE_ENV"] === "production" && stripeKey.startsWith("sk_test_");
    checks.push({
      id: "payments.stripe",
      severity: "CRITICAL",
      status: isTestInProd ? "WARN" : "PASS",
      summary: isTestInProd
        ? "Stripe configured with test key (sk_test_*) while NODE_ENV=production"
        : "Stripe API key & webhook signing secret configured",
      ...(isTestInProd
        ? { remediation: "Switch STRIPE_SECRET_KEY to sk_live_* before accepting real customer payments." }
        : {}),
    });
  } else {
    checks.push({
      id: "payments.stripe",
      severity: "CRITICAL",
      status: "FAIL",
      summary: "Stripe payment credentials (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET) are incomplete",
      remediation: "Configure STRIPE_SECRET_KEY (sk_live_* or sk_test_*) and STRIPE_WEBHOOK_SECRET (whsec_*).",
    });
  }

  // 5. Production Checkout Policy
  const checkoutPolicy = productionCheckoutPolicyFromEnv(env);
  checks.push(
    checkoutPolicy
      ? {
          id: "checkout.policy",
          severity: "CRITICAL",
          status: "PASS",
          summary: `Checkout policy active for channel='${checkoutPolicy.channelSlug}' (fallback tax=${checkoutPolicy.taxRateBps}bps, shipping=${checkoutPolicy.shippingMinor.toString()})`,
        }
      : {
          id: "checkout.policy",
          severity: "CRITICAL",
          status: "FAIL",
          summary: "Production checkout fallback policy is missing or invalid",
          remediation: "Set SUPER_CHECKOUT_CHANNEL=* (or slug), SUPER_CHECKOUT_TAX_RATE_BPS, and SUPER_CHECKOUT_SHIPPING_MINOR.",
        }
  );

  // 6. Carrier Webhook Secret
  const carrierWhLen = byteLen(env["CARRIER_WEBHOOK_SECRET"]);
  checks.push(
    carrierWhLen >= 32
      ? {
          id: "fulfillment.carrier_webhook",
          severity: "RECOMMENDED",
          status: "PASS",
          summary: `CARRIER_WEBHOOK_SECRET configured (${carrierWhLen} bytes)`,
        }
      : {
          id: "fulfillment.carrier_webhook",
          severity: "RECOMMENDED",
          status: "WARN",
          summary: "CARRIER_WEBHOOK_SECRET missing or < 32 bytes (POST /webhooks/carrier disabled)",
          remediation: "Set CARRIER_WEBHOOK_SECRET (>= 32 bytes) to enable signed parcel tracking updates.",
        }
  );

  // 7. Transactional Email Provider (Resend HTTP or SMTP TLS)
  const hasEmail = Boolean(env["RESEND_API_KEY"]?.trim() || env["SMTP_HOST"]?.trim());
  checks.push(
    hasEmail
      ? {
          id: "notifications.email",
          severity: "RECOMMENDED",
          status: "PASS",
          summary: env["RESEND_API_KEY"]?.trim()
            ? "Transactional email configured via Resend HTTP API"
            : `Transactional email configured via SMTP TLS (${env["SMTP_HOST"]})`,
        }
      : {
          id: "notifications.email",
          severity: "RECOMMENDED",
          status: "WARN",
          summary: "No production email transport configured (using logging adapter)",
          remediation: "Configure RESEND_API_KEY + EMAIL_FROM (or SMTP_HOST + SMTP_USER + SMTP_PASS).",
        }
  );

  // 8. S3 SigV4 Media Storage
  const hasS3 = Boolean(
    env["S3_BUCKET"]?.trim() &&
      env["S3_ACCESS_KEY_ID"]?.trim() &&
      env["S3_SECRET_ACCESS_KEY"]?.trim()
  );
  checks.push(
    hasS3
      ? {
          id: "media.s3_sigv4",
          severity: "RECOMMENDED",
          status: "PASS",
          summary: `S3 SigV4 media storage configured (bucket=${env["S3_BUCKET"]})`,
        }
      : {
          id: "media.s3_sigv4",
          severity: "RECOMMENDED",
          status: "WARN",
          summary: "S3 media storage credentials not set (local/mock presign fallback active)",
          remediation: "Set S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY (and optional S3_ENDPOINT for R2/MinIO).",
        }
  );

  // 9. Explicit CORS Origin Allowlist & Outbox Signing Secret
  const hasCors = Boolean(env["SUPER_CORS_ORIGINS"]?.trim());
  const outboxLen = byteLen(env["SUPER_OUTBOX_SIGNING_SECRET"]);
  checks.push(
    hasCors && outboxLen >= 32
      ? {
          id: "security.cors_and_outbox",
          severity: "RECOMMENDED",
          status: "PASS",
          summary: "Explicit CORS origin allowlist and 32+ byte outbox HMAC signing secret configured",
        }
      : {
          id: "security.cors_and_outbox",
          severity: "RECOMMENDED",
          status: "WARN",
          summary: "SUPER_CORS_ORIGINS or SUPER_OUTBOX_SIGNING_SECRET (>= 32 bytes) not fully set",
          remediation: "Set SUPER_CORS_ORIGINS=https://shop.yourdomain.com and SUPER_OUTBOX_SIGNING_SECRET (>= 32 bytes).",
        }
  );

  const criticalFailures = checks.filter(
    (c) => c.severity === "CRITICAL" && c.status === "FAIL"
  ).length;
  const warnings = checks.filter((c) => c.status === "WARN").length;
  const passed = checks.filter((c) => c.status === "PASS").length;

  return {
    readyForProduction: criticalFailures === 0,
    criticalFailures,
    warnings,
    passed,
    checks,
    evaluatedAtIso: new Date().toISOString(),
  };
}

export function formatEnvDoctorReport(report: EnvDoctorReport): string {
  const lines = [
    `Super Ecommerce Production Pre-Flight Doctor (${report.readyForProduction ? "READY" : "NOT READY"})`,
    `Summary: ${report.passed} passed | ${report.warnings} warnings | ${report.criticalFailures} critical failures`,
    "",
  ];
  for (const c of report.checks) {
    lines.push(`[${c.status}] (${c.severity}) ${c.id}: ${c.summary}`);
    if (c.remediation) {
      lines.push(`    -> ${c.remediation}`);
    }
  }
  return lines.join("\n");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const asJson = process.argv.includes("--json");
  const report = evaluateProductionEnvReadiness(process.env);
  console.log(asJson ? JSON.stringify(report, null, 2) : formatEnvDoctorReport(report));
  process.exit(report.readyForProduction ? 0 : 1);
}
