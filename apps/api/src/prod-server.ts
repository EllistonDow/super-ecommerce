/**
 * Stateless Production Headless API Server (`apps/api/src/prod-server.ts`).
 *
 * Cleanly decoupled from `dev-server.ts` (zero demo seed bloat, zero embedded lab HTML).
 * Exposes:
 * - `GET  /healthz`         -> Database & Rust kernel readiness probe
 * - `GET  /openapi.json`    -> OpenAPI 3.1.0 contract specification
 * - `POST /rpc/:procedure`  -> Strongly-typed oRPC procedures
 * - `POST /mcp`             -> Streamable HTTP Model Context Protocol (JSON-RPC 2.0)
 * - `POST /webhooks/stripe` -> Constant-time HMAC-SHA256 verified Stripe webhooks
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { OfflinePgPool, PgPool, type PgPoolLike } from "@super-ecommerce/db";
import { createSuperCommerceGateway, type SuperCommerceGatewayOptions } from "./index.ts";
import {
  createProductionHttpAccess,
  INTERNAL_SOCKET_IP_HEADER,
  productionAccessFromEnv,
  productionCarrierSecrets,
  productionStripeSecrets,
  type ProductionAccessOptions,
} from "./production-access.ts";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const WEBHOOK_MAX_BODY_BYTES = 5_242_880;

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

async function drainBounded(req: IncomingMessage, maxDrainBytes: number): Promise<void> {
  if (req.complete || req.destroyed) return;
  let drained = 0;
  await new Promise<void>((resolve) => {
    const done = () => {
      req.off("data", onData);
      req.off("end", done);
      req.off("error", done);
      req.off("close", done);
      resolve();
    };
    const onData = (chunk: Buffer) => {
      drained += chunk.length;
      if (drained > maxDrainBytes) {
        done();
      }
    };
    req.on("data", onData);
    req.once("end", done);
    req.once("error", done);
    req.once("close", done);
    req.resume();
  });
}

async function readNodeRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    if (declared <= maxBytes * 4) {
      await drainBounded(req, maxBytes * 4);
    } else {
      req.resume();
    }
    throw new PayloadTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      await drainBounded(req, maxBytes * 2);
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function createProductionNodeListener(
  gatewayOptions: Omit<SuperCommerceGatewayOptions, "stripeEndpointSecrets" | "customerSessionSecret"> & { access?: ProductionAccessOptions } = {},
) {
  const access = gatewayOptions.access ?? productionAccessFromEnv();
  const core = createSuperCommerceGateway({
    ...gatewayOptions,
    stripeEndpointSecrets: productionStripeSecrets(access),
    carrierWebhookSecrets: productionCarrierSecrets(access),
    productionSettlement: true,
    customerSessionSecret: access.customerSessionSecret?.trim(),
    allowedCorsOrigins: gatewayOptions.allowedCorsOrigins ?? access.allowedCorsOrigins,
  });
  const allowOfflineCheckout = gatewayOptions.stripe?.fetchImpl !== undefined;
  const gateway = { ...core, fetch: createProductionHttpAccess(core, access, allowOfflineCheckout) };

  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const host = req.headers.host ?? "127.0.0.1:4100";
      const url = `http://${host}${req.url ?? "/"}`;
      const method = req.method ?? "GET";
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }

      const hasBody = method !== "GET" && method !== "HEAD";
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";
      const maxBodyBytes =
        pathname === "/api/pim/webhook" ||
        pathname === "/webhooks/stripe" ||
        pathname === "/webhooks/carrier"
          ? WEBHOOK_MAX_BODY_BYTES
          : DEFAULT_MAX_BODY_BYTES;
      const bodyBuf = hasBody ? await readNodeRequestBody(req, maxBodyBytes) : undefined;
      headers.delete(INTERNAL_SOCKET_IP_HEADER);
      if (req.socket?.remoteAddress) {
        headers.set(INTERNAL_SOCKET_IP_HEADER, req.socket.remoteAddress);
      }
      if (!access.trustProxy) {
        headers.delete("x-forwarded-for");
        headers.delete("x-real-ip");
      } else if (!headers.has("x-real-ip") && req.socket?.remoteAddress) {
        headers.set("x-real-ip", req.socket.remoteAddress);
      }
      const webReq = new Request(url, {
        method,
        headers,
        body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
      });

      const webRes = await gateway.fetch(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((val, key) => {
        res.setHeader(key, val);
      });
      if (!webRes.body) {
        res.end();
        return;
      }
      await pipeline(Readable.fromWeb(webRes.body), res);
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy(err instanceof Error ? err : undefined);
        return;
      }
      if (err instanceof PayloadTooLargeError) {
        res.statusCode = 413;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.setHeader("connection", "close");
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return;
      }
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  };

  return { gateway, listener };
}

function resolveProductionPgPool(provided?: PgPoolLike): PgPoolLike {
  if (provided) return provided;
  if (process.env["SUPER_PG_USE_WIRE"] === "1") return PgPool.fromEnv();
  if (process.env["NODE_ENV"] === "production") {
    throw new Error(
      "Refusing to start production API server without PostgreSQL: set SUPER_PG_USE_WIRE=1"
    );
  }
  return new OfflinePgPool();
}

export async function startProductionApiServer(options?: {
  port?: number;
  host?: string;
  pgPool?: PgPoolLike;
  access?: ProductionAccessOptions;
}) {
  const port = options?.port ?? Number(process.env["PORT"] ?? "4100");
  const host = (options?.host ?? process.env["HOST"])?.trim() || "127.0.0.1";
  const pgPool = resolveProductionPgPool(options?.pgPool);

  const { gateway, listener } = createProductionNodeListener({ pgPool, access: options?.access });
  await gateway.ready();

  const server = createServer((req, res) => {
    void listener(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(port, host, () => resolve());
  });

  return {
    server,
    gateway,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pgPool.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startProductionApiServer().then(({ close }) => {
    const port = process.env["PORT"] ?? "4100";
    process.stdout.write(`[super-ecommerce/api] Production headless server listening on :${port}\n`);
    const shutdown = () => {
      void close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
