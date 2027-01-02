/**
 * Zero-dependency HTTP / SEO / Storefront / Admin Gate E2E Smoke Check (`scripts/smoke-e2e.mjs`).
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:4100 node scripts/smoke-e2e.mjs
 *
 * Verifies the exact regressions previously caught during manual QA:
 * 1. /healthz returns 200 with database=postgres
 * 2. /robots.txt and /sitemap.xml return valid SEO payloads
 * 3. Malformed /products/%E0%A4%A returns 400 (never 500)
 * 4. Unauthenticated /admin-spa returns 303 -> /api/admin/login (styled login card)
 * 5. GraphQL mutation is rejected with 400
 * 6. catalog.hybridSearch returns live PG results for a channel with published items
 * 7. Published product slug renders standalone SEO PDP with JSON-LD Product schema
 */

import assert from "node:assert/strict";

const baseUrl = (process.env["BASE_URL"] ?? "http://127.0.0.1:4100").replace(/\/+$/, "");

async function main() {
  // 1. Healthz
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthRes.status, 200, `Expected /healthz 200, got ${healthRes.status}`);
  const health = await healthRes.json();
  assert.equal(health.status, "ok");
  assert.equal(health.database, "postgres");

  // 2. SEO endpoints
  const robotsRes = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(robotsRes.status, 200);
  assert.match(await robotsRes.text(), /Sitemap:/);

  const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(sitemapRes.status, 200);
  const sitemapXml = await sitemapRes.text();
  assert.match(sitemapXml, /<urlset/);

  // 3. Malformed percent-encoding guard
  const malformedRes = await fetch(`${baseUrl}/products/%E0%A4%A`);
  assert.equal(malformedRes.status, 400, `Expected malformed slug 400, got ${malformedRes.status}`);

  // 4. Admin login gate & styled login card
  const adminGate = await fetch(`${baseUrl}/admin-spa`, { redirect: "manual" });
  assert.equal(adminGate.status, 303, `Expected /admin-spa 303, got ${adminGate.status}`);
  assert.match(adminGate.headers.get("location") ?? "", /\/api\/admin\/login/);

  const loginHtml = await (await fetch(`${baseUrl}/api/admin/login`)).text();
  assert.match(loginHtml, /<style>/, "Admin login page should include inline CSS");

  // 5. GraphQL mutation guard
  const gqlMutRes = await fetch(`${baseUrl}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "mutation { foo }" }),
  });
  assert.equal(gqlMutRes.status, 400);

  // 6. Storefront home + standalone PDP JSON-LD check if catalog has published products
  const homeRes = await fetch(`${baseUrl}/`);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /catalog-sort-select/, "Storefront should include sort selector");
  assert.match(homeHtml, /catalog-max-price/, "Storefront should include max price filter");
  assert.match(homeHtml, /catalog-page-size/, "Storefront should include page size selector");
  assert.match(homeHtml, /catalog-pagination/, "Storefront should include pagination controls");

  const multiRes = await fetch(`${baseUrl}/rpc/catalog.multilingualSearch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      channelSlug: "us-retail",
      sortBy: "PRICE_ASC",
      limit: 2,
      offset: 0,
    }),
  });
  assert.equal(multiRes.status, 200);
  const multiJson = await multiRes.json();
  assert.equal(multiJson.ok, true);
  assert.equal(typeof multiJson.data?.totalCount, "number");

  // 6b. Multi-route SSR Storefront pages
  for (const routePath of ["/search", "/checkout", "/orders/lookup", "/account"]) {
    const r = await fetch(`${baseUrl}${routePath}`);
    assert.equal(r.status, 200, `Expected ${routePath} 200, got ${r.status}`);
    assert.match(await r.text(), /<main/i, `Expected <main> content on ${routePath}`);
  }

  const slugMatch = sitemapXml.match(/<loc>[^<]*\/products\/([^<]+)<\/loc>/);
  if (slugMatch?.[1]) {
    const slug = slugMatch[1];
    const pdpRes = await fetch(`${baseUrl}/products/${slug}`);
    assert.equal(pdpRes.status, 200);
    const pdpHtml = await pdpRes.text();
    assert.match(pdpHtml, /application\/ld\+json/, "PDP should include JSON-LD");
    assert.match(pdpHtml, /"@type":"Product"/, "PDP JSON-LD should declare Product");
    assert.match(pdpHtml, /\.status-banner\.success/, "PDP CSS should style success banner");
    assert.match(pdpHtml, /\.attr-chip/, "PDP CSS should style attribute chips");

    const searchRes = await fetch(`${baseUrl}/rpc/catalog.hybridSearch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channelSlug: "us-retail",
        queryText: decodeURIComponent(slug).split("-")[0] || "kronos",
        limit: 5,
      }),
    });
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.ok, true);
  }

  console.log(`[smoke-e2e] PASS against ${baseUrl}`);
}

main().catch((err) => {
  console.error("[smoke-e2e] FAIL:", err);
  process.exit(1);
});
