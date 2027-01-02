import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderProductionRobotsTxt,
  renderProductionSitemapXml,
  renderProductionStorefrontHtml,
} from "./production-storefront.ts";
import { renderStandalonePdpHtml } from "./standalone-pdp.ts";
import {
  renderStorefrontAccountPageHtml,
  renderStorefrontCategoryPageHtml,
  renderStorefrontCheckoutPageHtml,
  renderStorefrontOrderLookupPageHtml,
  renderStorefrontSearchPageHtml,
} from "./pages/multi-route-pages.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const US_CHANNEL = {
  id: "ch-us",
  slug: "us-retail",
  name: "US Flagship",
  currencyCode: "USD",
  defaultCountry: "US",
  taxInclusionMode: "TAX_EXCLUSIVE" as const,
  stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES" as const,
  allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK" as const,
  reservationTtlSeconds: 900,
  isActive: true,
};

const EU_CHANNEL = {
  id: "ch-eu",
  slug: "eu-retail",
  name: "EU Flagship",
  currencyCode: "EUR",
  defaultCountry: "DE",
  taxInclusionMode: "TAX_INCLUSIVE" as const,
  stockAvailabilityMode: "DIRECT_CHANNEL_WAREHOUSES" as const,
  allocationStrategy: "MINIMIZE_SPLIT_THEN_HIGH_STOCK" as const,
  reservationTtlSeconds: 900,
  isActive: true,
};

const VARIANT_ID_1 = "11111111-1111-4111-8111-111111111111";
const VARIANT_ID_2 = "22222222-2222-4222-8222-222222222222";
const VARIANT_ID_3 = "33333333-3333-4333-8333-333333333333";

const SAMPLE_PROJECTIONS = [
  {
    channelSlug: "us-retail",
    productId: "prod-1",
    productSlug: "kronos-field-75",
    productName: "Kronos Field 75 CNC Keyboard",
    currencyCode: "USD",
    minEffectivePrice: 35_100n,
    maxEffectivePrice: 37_900n,
    isInStock: true,
    totalAvailableQty: 18,
    mergedAttributes: {
      chassis: ["grade-5-titanium"],
      switch_feel: ["linear-45g", "tactile-55g"],
    },
    variantsSnapshot: [
      {
        variantId: VARIANT_ID_1,
        sku: "KR-KB75-TI",
        name: "Raw Titanium / Linear 45g",
        effectivePrice: 35_100n,
        compareAtAmount: 39_000n,
        availableQuantity: 12,
        isInStock: true,
        attributes: { switch_feel: "linear-45g" },
      },
      {
        variantId: VARIANT_ID_2,
        sku: "KR-KB75-BLK",
        name: "Stealth Obsidian / Tactile 55g",
        effectivePrice: 37_900n,
        availableQuantity: 6,
        isInStock: true,
        attributes: { switch_feel: "tactile-55g" },
      },
    ],
  },
  {
    channelSlug: "us-retail",
    productId: "prod-2",
    productSlug: "kronos-chrono-v2",
    productName: "Kronos Chrono V2",
    currencyCode: "USD",
    minEffectivePrice: 125_000n,
    maxEffectivePrice: 125_000n,
    isInStock: false,
    totalAvailableQty: 0,
    mergedAttributes: { case: ["titanium"] },
    variantsSnapshot: [
      {
        variantId: VARIANT_ID_3,
        sku: "KR-CHR-V2",
        name: "Brushed Titanium",
        effectivePrice: 125_000n,
        availableQuantity: 0,
        isInStock: false,
        attributes: { case: "titanium" },
      },
    ],
  },
];

describe("production-storefront", () => {
  it("renders valid production HTML with product cards, variant UUIDs, channel switcher, and cart/auth/checkout controls", () => {
    const html = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
    });

    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<main class="page-shell">/);

    // Channel switcher links
    assert.match(html, /href="\/\?channel=us-retail"/);
    assert.match(html, /href="\/\?channel=eu-retail"/);

    // Product cards, variant UUIDs, BigInt minor unit prices, stock badges, and Add to Cart
    assert.match(html, /Kronos Field 75 CNC Keyboard/);
    assert.match(html, new RegExp(`value="${VARIANT_ID_1}"`));
    assert.match(html, new RegExp(`value="${VARIANT_ID_2}"`));
    assert.match(html, new RegExp(`value="${VARIANT_ID_3}"`));
    assert.match(html, /data-price-minor="35100"/);
    assert.match(html, /data-price-minor="37900"/);
    assert.match(html, /\$351\.00/);
    assert.match(html, /\$379\.00/);
    assert.match(html, /In Stock \(12\)/);
    assert.match(html, /Out of Stock/);
    assert.match(html, /data-add-to-cart/);

    // Search, Cart Drawer, Voucher, Auth, Orders, and Production Checkout controls
    assert.match(html, /id="catalog-search-form"/);
    assert.match(html, /id="catalog-search-input"/);
    assert.match(html, /id="cart-drawer"/);
    assert.match(html, /id="voucher-form"/);
    assert.match(html, /id="voucher-code-input"/);
    assert.match(html, /id="customer-login-form"/);
    assert.match(html, /id="customer-register-form"/);
    assert.match(html, /id="customer-orders-list"/);
    assert.match(html, /id="production-checkout-panel"/);
    assert.match(html, /id="checkout-prepare-btn"/);
    assert.match(html, /id="checkout-complete-btn"/);
    assert.match(html, /id="stripe-payment-element"/);
  });

  it("contains zero /api/demo/ references anywhere in source or rendered HTML", () => {
    const source = readFileSync(
      resolve(__dirname, "production-storefront.ts"),
      "utf8"
    );
    assert.equal(source.includes("/api/demo/"), false);

    const html = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
      stripePublishableKey: "pk_test_12345",
    });
    assert.equal(html.includes("/api/demo/"), false);
  });

  it("contains zero em-dashes and zero en-dashes in source and rendered HTML", () => {
    const source = readFileSync(
      resolve(__dirname, "production-storefront.ts"),
      "utf8"
    );
    assert.equal(source.includes("—"), false, "Source must contain zero em-dashes");
    assert.equal(source.includes("–"), false, "Source must contain zero en-dashes");

    const html = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
      stripePublishableKey: "pk_test_12345",
    });
    assert.equal(html.includes("—"), false, "Rendered HTML must contain zero em-dashes");
    assert.equal(html.includes("–"), false, "Rendered HTML must contain zero en-dashes");
  });

  it("wires all required production RPC endpoints and guest cart token header", () => {
    const html = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
      stripePublishableKey: "pk_test_production_key",
    });

    const requiredEndpoints = [
      "/rpc/catalog.multilingualSearch",
      "/rpc/carts.createOrGet",
      "/rpc/carts.upsertLine",
      "/rpc/carts.applyVoucher",
      "/rpc/customers.register",
      "/rpc/customers.login",
      "/rpc/customers.requestPasswordReset",
      "/rpc/customers.confirmPasswordReset",
      "/rpc/customers.listAddresses",
      "/rpc/customers.saveAddress",
      "/rpc/payments.createIntent",
      "/rpc/checkout.complete",
      "/rpc/customers.listOrders",
      "/rpc/customers.getOrder",
      "/rpc/customers.requestRma",
      "/rpc/customers.listRmaRequests",
      "x-super-guest-token",
    ];
    for (const token of requiredEndpoints) {
      assert.ok(html.includes(token), `Missing required production RPC/header: ${token}`);
    }

    assert.match(html, /id="catalog-max-price"/);
    assert.match(html, /id="catalog-page-size"/);
    assert.match(html, /id="catalog-pagination"/);
    assert.match(html, /id="pdp-detail-modal"/);
    assert.match(html, /id="order-detail-modal"/);
    assert.match(html, /id="customer-address-form"/);
    assert.match(html, /id="password-reset-panel"/);
    assert.match(html, /id="rma-req-line"/);
    assert.equal(html.includes("data-first-line-id"), false);
    assert.match(html, /data-open-pdp="/);
    assert.match(html, /https:\/\/js\.stripe\.com\/v3\//);
    assert.match(html, /pk_test_production_key/);
  });

  it("renders SEO robots.txt, sitemap.xml, and focused product page metadata", () => {
    const robots = renderProductionRobotsTxt("https://shop.example.com/");
    assert.match(robots, /Sitemap: https:\/\/shop\.example\.com\/sitemap\.xml/);
    assert.match(robots, /Disallow: \/admin-spa/);

    const sitemap = renderProductionSitemapXml("https://shop.example.com", ["kronos-field-75"]);
    assert.match(sitemap, /<loc>https:\/\/shop\.example\.com\/products\/kronos-field-75<\/loc>/);

    const focusedHtml = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
      initialProductSlug: "kronos-field-75",
    });
    assert.match(focusedHtml, /<title>Kronos Field 75 CNC Keyboard \| US Flagship<\/title>/);
    assert.match(focusedHtml, /"initialProductSlug":"kronos-field-75"/);
  });

  it("renders lightweight standalone SEO PDP with JSON-LD Product, media gallery, reviews, and valid JS", () => {
    const html = renderStandalonePdpHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      product: SAMPLE_PROJECTIONS[0]!,
      siteOrigin: "https://shop.example.com",
      media: [
        {
          publicUrl: "https://cdn.example.com/field75-1.webp",
          altText: "Kronos Field 75 top view",
        },
        {
          publicUrl: "https://cdn.example.com/field75-2.webp",
          altText: "Kronos Field 75 side profile",
        },
      ],
      reviews: [
        {
          id: "rev_1",
          authorName: "Alice",
          rating: 5,
          title: "Tank build quality",
          body: "Incredible titanium chassis.",
          isVerifiedPurchase: true,
          createdAt: "2027-01-01T00:00:00.000Z",
        },
      ],
    });
    assert.match(html, /application\/ld\+json/);
    assert.match(html, /"@type":"Product"/);
    assert.match(html, /"aggregateRating"/);
    assert.match(html, /rel="canonical" href="https:\/\/shop\.example\.com\/products\/kronos-field-75"/);
    assert.match(html, /Tank build quality/);
    assert.match(html, /Verified Buyer/);
    assert.match(html, /Save to Wishlist/);
    assert.match(html, /cartErr\.status === 404 \|\| cartErr\.status === 401/);
    assert.equal(html.includes("—"), false);
    assert.equal(html.includes("–"), false);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1);
    assert.doesNotThrow(() => new Function(scripts[0]![1]!));
  });

  it("embeds syntactically valid inline JavaScript for PDP, addresses, and order details", () => {
    const html = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
    });
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match && match[1], "Expected inline storefront script");
    // eslint-disable-next-line no-new-func
    assert.doesNotThrow(() => new Function(match[1]));
  });

  it("escapes untrusted HTML and script sequences in product and channel inputs", () => {
    const html = renderProductionStorefrontHtml({
      activeChannel: {
        ...US_CHANNEL,
        name: 'US <script>alert("xss")</script>',
      },
      channels: [US_CHANNEL],
      projections: [
        {
          ...SAMPLE_PROJECTIONS[0]!,
          productName: 'Probe <img src=x onerror=alert(1)>',
          variantsSnapshot: [
            {
              ...SAMPLE_PROJECTIONS[0]!.variantsSnapshot[0]!,
              effectivePrice: 99_999_999_999_999n,
            },
          ],
        },
      ],
    });

    assert.equal(html.includes('<script>alert("xss")</script>'), false);
    assert.equal(html.includes("<img src=x onerror=alert(1)>"), false);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /\$999999999999\.99/);
    assert.match(html, /entry && entry\.order \? entry\.order : entry/);
  });

  it("renders Schema.org Product JSON-LD on PDP and modular multi-route storefront pages with valid JS and zero em/en-dashes", () => {
    const pdpHtml = renderProductionStorefrontHtml({
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      projections: SAMPLE_PROJECTIONS,
      initialProductSlug: "kronos-field-75",
      activeLocale: "zh-CN",
      supportedLocales: ["en-US", "zh-CN", "de-DE", "ja-JP"],
      siteOrigin: "https://shop.brand.test",
      reviewSummary: { totalCount: 14, averageRating: 4.85 },
    });
    assert.match(pdpHtml, /<script type="application\/ld\+json">/);
    assert.match(pdpHtml, /"@type":"Product"/);
    assert.match(pdpHtml, /"priceCurrency":"USD"/);
    assert.match(pdpHtml, /"ratingValue":4\.85/);
    assert.match(pdpHtml, /hreflang="ja-JP"/);

    const baseOpts = {
      activeChannel: US_CHANNEL,
      channels: [US_CHANNEL, EU_CHANNEL],
      activeLocale: "zh-CN",
      supportedLocales: ["en-US", "zh-CN", "de-DE", "ja-JP"],
      displayCurrency: "EUR",
      displayFxRateMicros: 920_000n,
      availableDisplayCurrencies: ["USD", "EUR", "JPY"],
      siteOrigin: "https://shop.brand.test",
      categories: [{ slug: "keyboards", name: "机械键盘" }],
      freeShippingThresholdMinor: 10_000n,
    };

    const catHtml = renderStorefrontCategoryPageHtml({
      ...baseOpts,
      categorySlug: "keyboards",
      categoryName: "机械键盘",
      products: SAMPLE_PROJECTIONS,
      sortBy: "PRICE_ASC",
    });
    const searchHtml = renderStorefrontSearchPageHtml({
      ...baseOpts,
      queryText: "Kronos",
      totalCount: 2,
      products: SAMPLE_PROJECTIONS,
    });
    const checkoutHtml = renderStorefrontCheckoutPageHtml(baseOpts);
    const lookupHtml = renderStorefrontOrderLookupPageHtml({
      ...baseOpts,
      initialOrderRef: "SE-US-20261229-ABC123",
    });
    const accountHtml = renderStorefrontAccountPageHtml(baseOpts);

    for (const html of [catHtml, searchHtml, checkoutHtml, lookupHtml, accountHtml]) {
      assert.match(html, /^<!doctype html>/i);
      assert.match(html, /<html lang="zh-CN">/);
      assert.match(html, /hreflang="de-DE"/);
      assert.match(html, /data-currency-switch="EUR"/);
      assert.equal(html.includes("—"), false);
      assert.equal(html.includes("–"), false);
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      if (scriptMatch?.[1]) {
        assert.doesNotThrow(() => new Function(scriptMatch[1]!));
      }
    }
    assert.match(catHtml, /€322\.92/);
    assert.match(checkoutHtml, /\/rpc\/shipping\.quoteRates/);
    assert.match(checkoutHtml, /\/rpc\/giftCards\.checkBalance/);
    assert.match(checkoutHtml, /\/rpc\/payments\.createIntent/);
    assert.match(accountHtml, /\/rpc\/loyalty\.redeemToStoreCredit/);
    assert.match(accountHtml, /\/rpc\/customers\.listOrderTracking/);
    assert.match(accountHtml, /\/rpc\/subscriptions\.listMine/);
    assert.match(accountHtml, /id="subscriptions-card"/);
    assert.match(accountHtml, /\/rpc\/invoices\.listMine/);
    assert.match(accountHtml, /\/api\/customer\/invoices\//);
    assert.match(accountHtml, /id="invoices-card"/);
    assert.match(lookupHtml, /\/rpc\/orders\.lookupGuest/);
    assert.match(lookupHtml, /\/rpc\/customers\.claimGuestOrder/);
    assert.match(accountHtml, /\/rpc\/wishlist\.list/);
    assert.match(accountHtml, /\/rpc\/customers\.exportGdprData/);
    assert.match(accountHtml, /\/rpc\/customers\.anonymizeGdprAccount/);
    assert.match(accountHtml, /super_prod_customer_session/);
    assert.match(checkoutHtml, /super_prod_cart:/);
    assert.match(checkoutHtml, /super_prod_customer_session/);
  });
});
