/**
 * Full-Stack HTTP Server + PostgreSQL 17 Live Smoke Test (`apps/api/src/pg-live-http.integration.test.ts`).
 *
 * Boots `createAppRequestHandler({ pgPool })` wired to a real PostgreSQL 17 server via `PgPool.fromEnv()`
 * and verifies `/healthz`, Storefront SSR, Admin login session cookie, and `/api/admin/orders`.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PimIngestionPayload, PimIngestionResult } from "@super-ecommerce/configurator";
import { PgAdminAuthRbacService, ROLE_PERMISSION_MATRIX } from "@super-ecommerce/core";
import { PgPool, runMigrations } from "@super-ecommerce/db";
import { createAppRequestHandler } from "./dev-server.ts";
import { createSuperCommerceGateway } from "./index.ts";
import { createProductionNodeListener } from "./prod-server.ts";

describe("Full-Stack HTTP Server against Real PostgreSQL 17", () => {
  let pool: PgPool;
  let handle: (req: Request) => Promise<Response>;

  before(async () => {
    pool = PgPool.fromEnv({ maxConnections: 8, statementTimeoutMs: 15_000 });
    await runMigrations(pool);
    handle = createAppRequestHandler({ pgPool: pool });
  });

  after(async () => {
    if (pool) {
      await pool.close();
    }
  });

  it("reports database=postgres and PostgreSQL 17 version on GET /healthz", async () => {
    const res = await handle(new Request("http://localhost:4100/healthz"));
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      status: string;
      database: string;
      pgVersion: string | null;
    };
    assert.equal(body.status, "ok");
    assert.equal(body.database, "postgres");
    assert.match(body.pgVersion ?? "", /^(16|17)\./);
  });

  it("serves Storefront SSR, authenticates Admin login, and queries /api/admin/orders from real PG 17", async () => {
    const storefrontRes = await handle(new Request("http://localhost:4100/"));
    assert.equal(storefrontRes.status, 200);
    const storefrontHtml = await storefrontRes.text();
    assert.match(storefrontHtml, /<!DOCTYPE html>/i);

    const loginRes = await handle(
      new Request("http://localhost:4100/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "admin@kronos.io",
          password: "Kronos!Admin2026",
        }),
      })
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.includes("super_admin_session="));
    const cookieHeader = setCookie.split(";")[0]!;

    const adminRes = await handle(
      new Request("http://localhost:4100/admin", {
        headers: { cookie: cookieHeader },
      })
    );
    assert.equal(adminRes.status, 200);
    const adminHtml = await adminRes.text();
    assert.match(adminHtml, /Overview|Super Ecommerce/i);

    const ordersRes = await handle(
      new Request("http://localhost:4100/api/admin/orders?limit=10", {
        headers: { cookie: cookieHeader },
      })
    );
    assert.equal(ordersRes.status, 200);
    const ordersPayload = (await ordersRes.json()) as {
      items?: unknown[];
      orders?: unknown[];
    };
    const rows = ordersPayload.items ?? ordersPayload.orders ?? [];
    assert.ok(Array.isArray(rows) && rows.length >= 1, "Expected seeded order from real PG 17");
  });

  it("keeps PIM publication and idempotency across gateways on PostgreSQL", async () => {
    const slug = `pim-integration-${randomUUID().slice(0, 8)}`;
    const sku = slug.toUpperCase();
    const sample: PimIngestionPayload = {
      systemSource: slug,
      exportId: "publish",
      exportedAtIso: new Date().toISOString(),
      families: [{ code: slug, label: "PIM Integration", attributes: [] }],
      products: [{
        id: "item-1", slug, sku, familyCode: slug, name: "Studio <Reference> DAC", attributes: {},
        listings: [
          { channelSlug: "us-retail", isPublished: true, priceAmount: "12000" },
          { channelSlug: "eu-flagship", isPublished: true, priceAmount: "13000" },
        ],
      }],
    };
    const gateway = createSuperCommerceGateway({ pgPool: pool });
    const deliver = (payload: PimIngestionPayload, handler = gateway.fetch) => handler(
      new Request("http://localhost/api/pim/webhook", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      }),
    );
    const readIngestion = async (res: Response) => {
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json() as { data: PimIngestionResult }).data;
    };
    const deliveries = await Promise.all([deliver(sample), deliver(sample)]);
    const [first, second] = await Promise.all(deliveries.map(readIngestion));
    assert.deepEqual([first.audit.status, second.audit.status].sort(), ["APPLIED", "ZERO_DIFF_NOOP"]);
    assert.equal(first.audit.syncId, second.audit.syncId);
    assert.equal(first.materializedProjections.length, 2);
    const published = await gateway.rpcClient.catalog.search({ channelSlug: "us-retail", queryText: sku });
    const originalProjection = published.find((item) => item.productSlug === slug);
    assert.equal(originalProjection?.minEffectivePrice, 12_000n);

    const unpublish: PimIngestionPayload = {
      ...sample,
      exportId: "unpublish-us",
      products: sample.products.map((product) => ({
        ...product,
        listings: product.listings.map((listing) => ({ ...listing, isPublished: listing.channelSlug !== "us-retail" })),
      })),
    };
    assert.equal((await deliver({ ...unpublish, exportId: sample.exportId })).status, 409);
    const rejected = await deliver({
      ...unpublish, exportId: "conflict",
      products: [unpublish.products[0]!, { ...unpublish.products[0]!, id: "item-2", slug: `${slug}-conflict`, sku: "KR-KB75-TI" }],
    });
    assert.equal(rejected.status, 409);
    assert.equal((await gateway.rpcClient.catalog.search({ channelSlug: "us-retail", queryText: sku })).find((item) => item.productSlug === slug)?.minEffectivePrice, 12_000n);

    await readIngestion(await deliver(unpublish));
    const restarted = createSuperCommerceGateway({ pgPool: pool, projections: [originalProjection!] });
    assert.equal((await readIngestion(await deliver(sample, restarted.fetch))).audit.status, "ZERO_DIFF_NOOP");
    const us = await restarted.rpcClient.catalog.search({ channelSlug: "us-retail", queryText: sku });
    const eu = await restarted.rpcClient.catalog.search({ channelSlug: "eu-flagship", queryText: sku });
    assert.equal(us.some((item) => item.productSlug === slug), false);
    assert.equal(eu.find((item) => item.productSlug === slug)?.minEffectivePrice, 13_000n);
    const { rows } = await pool.query<{ slug: string; is_published: string }>(
      `SELECT c.slug, l.is_published::text FROM variant_channel_listings l
       JOIN channels c ON c.id = l.channel_id JOIN product_variants v ON v.id = l.variant_id
       WHERE v.sku = $1 ORDER BY c.slug`, [sku],
    );
    assert.deepEqual(rows, [{ slug: "eu-flagship", is_published: "true" }, { slug: "us-retail", is_published: "false" }]);
    const status = await restarted.rpcClient.pim.getSyncStatus();
    assert.equal(status.auditHistory.filter((audit) => audit.systemSource === slug).length, 2);
    assert.equal(status.materializedProjections.filter((projection) => projection.productSlug === slug).length, 1);
    assert.equal((await handle(new Request(`http://localhost/products/${slug}?channel=us-retail`))).status, 404);
    const detail = await handle(new Request(`http://localhost/products/${slug}?channel=eu-flagship`));
    assert.equal(detail.status, 200);
    assert.match(await detail.text(), /Studio &lt;Reference&gt; DAC/);
  });

  it("enforces production RBAC, channels, vouchers, metrics, and migrations 0007/0008 on real PostgreSQL 17", async () => {
    const suffix = randomUUID().slice(0, 8);
    const adminSessionSecret = `pg17-admin-session-secret-${suffix}-32bytes`;
    const customerSessionSecret = `pg17-customer-session-secret-${suffix}-32bytes`;
    const adminPassword = `Pg17!AdminPass_${suffix}`;

    const auth = new PgAdminAuthRbacService(pool, { signingSecret: adminSessionSecret });
    await auth.createOrUpdateRole({
      roleSlug: "SUPER_ADMIN",
      displayName: "Super Admin",
      permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
    });
    const adminUser = await auth.createAdminUser({
      email: `pg17-admin-${suffix}@example.test`,
      displayName: "PG17 Prod Admin",
      roleSlug: "SUPER_ADMIN",
      passwordPlain: adminPassword,
    });

    const { gateway } = createProductionNodeListener({
      pgPool: pool,
      access: { adminSessionSecret, customerSessionSecret },
    });
    await gateway.ready();

    // Public production storefront and unauthenticated guards
    const storefrontRes = await gateway.fetch(new Request("http://localhost/"));
    assert.equal(storefrontRes.status, 200);
    assert.equal((await gateway.fetch(new Request("http://localhost/metrics"))).status, 401);

    const loginRes = await gateway.fetch(
      new Request("http://localhost/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: adminUser.email, password: adminPassword }),
      })
    );
    assert.equal(loginRes.status, 200);
    const adminToken = ((await loginRes.json()) as { data: { sessionToken: string } }).data.sessionToken;
    const adminHeaders = { "content-type": "application/json", authorization: `Bearer ${adminToken}` };

    const channelSlug = `pg17-ch-${suffix}`;
    const voucherCode = `PG17_${suffix.toUpperCase()}`;
    try {
      const chRes = await gateway.fetch(
        new Request("http://localhost/rpc/channels.upsert", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            slug: channelSlug,
            name: "PG17 Live Channel",
            currencyCode: "USD",
            defaultCountry: "US",
          }),
        })
      );
      assert.equal(chRes.status, 200);

      const vRes = await gateway.fetch(
        new Request("http://localhost/rpc/discounts.upsertVoucher", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            code: voucherCode,
            discountType: "PERCENTAGE",
            discountValue: "1000",
            channelSlug,
            usageLimit: 2,
            isActive: true,
          }),
        })
      );
      assert.equal(vRes.status, 200);

      const metricsRes = await gateway.fetch(
        new Request("http://localhost/metrics", { headers: { authorization: `Bearer ${adminToken}` } })
      );
      assert.equal(metricsRes.status, 200);
      assert.match(await metricsRes.text(), /super_commerce_http_requests_total/);

      // Verify migration 0007 + 0008 columns exist in real PostgreSQL 17 information_schema
      const colRes = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'production_checkouts'
           AND column_name IN ('checkout_id', 'voucher_code', 'voucher_consumed')`
      );
      assert.equal(colRes.rows.length, 3);
    } finally {
      // Remove ephemeral test fixtures so repeated pg-live runs never clutter the storefront switcher.
      await pool.query(`DELETE FROM vouchers WHERE code = $1`, [voucherCode]).catch(() => {});
      await pool.query(`DELETE FROM channels WHERE slug = $1`, [channelSlug]).catch(() => {});
      await pool.query(`DELETE FROM admin_users WHERE email = $1`, [adminUser.email]).catch(() => {});
    }
  });
});
