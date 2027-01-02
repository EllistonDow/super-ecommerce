/**
 * Lightweight Standalone SEO Product Detail Page (`GET /products/:slug`).
 *
 * Strictly zero-demo and calls live production RPC endpoints only:
 * - `POST /rpc/carts.createOrGet`
 * - `POST /rpc/carts.upsertLine`
 * - `POST /rpc/wishlist.add`
 * - `POST /rpc/reviews.submit`
 *
 * Features:
 * - Complete SEO metadata: `<title>`, `<meta name="description">`, canonical link,
 *   OpenGraph tags, and Schema.org JSON-LD `Product` with offers & aggregateRating
 * - Media gallery (from Core `media_assets` metadata) + clean fallback visual
 * - Variant switcher matrix, BigInt-exact pricing, cart add (shared localStorage key)
 * - Wishlist save button and verified customer reviews with submission form
 */

import type {
  CatalogChannelProjectionRecord,
  ChannelRecord,
  VariantProjectionSnapshot,
} from "@super-ecommerce/db";
import {
  escapeHtml,
  formatMoney,
  STOREFRONT_ESCAPE_HTML_SCRIPT,
  STOREFRONT_SHARED_CSS,
} from "./pdp-checkout-rma.ts";

export interface StandalonePdpMediaItem {
  readonly assetId?: string;
  readonly publicUrl: string;
  readonly altText?: string;
}

export interface StandalonePdpReviewItem {
  readonly id: string;
  readonly authorName: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly isVerifiedPurchase: boolean;
  readonly createdAt: string;
}

export interface StandalonePdpReviewSummary {
  readonly totalCount: number;
  readonly verifiedCount: number;
  readonly averageRating: number;
}

export interface StandalonePdpRenderInput {
  readonly activeChannel: ChannelRecord;
  readonly channels: readonly ChannelRecord[];
  readonly product: CatalogChannelProjectionRecord;
  readonly media?: readonly StandalonePdpMediaItem[];
  readonly reviews?: readonly StandalonePdpReviewItem[];
  readonly reviewSummary?: StandalonePdpReviewSummary;
  readonly siteOrigin?: string;
  readonly activeLocale?: string;
  readonly supportedLocales?: readonly string[];
}

const HIDDEN_PDP_ATTRS = new Set([
  "saleor_variant_id",
  "saleor_product_id",
  "source_container",
  "variant_id",
  "product_id",
  "external_id",
  "sync_id",
  "pim_export_id",
]);

function formatPriceMinor(minor: bigint | number | string, currencyCode: string): string {
  const value = BigInt(minor);
  const decimals = currencyCode === "JPY" ? 0 : currencyCode === "KWD" ? 3 : 2;
  if (
    decimals === 2 &&
    value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return formatMoney(value, currencyCode);
  }
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const symbol =
    currencyCode === "EUR"
      ? "€"
      : currencyCode === "GBP"
        ? "£"
        : currencyCode === "JPY"
          ? "¥"
          : currencyCode === "USD"
            ? "$"
            : `${currencyCode} `;
  if (decimals === 0) return `${sign}${symbol}${abs.toString()}`;
  const scale = 10n ** BigInt(decimals);
  return `${sign}${symbol}${(abs / scale).toString()}.${(abs % scale).toString().padStart(decimals, "0")}`;
}

function toMajorDecimalString(minor: bigint | number | string, currencyCode: string): string {
  const value = BigInt(minor);
  const decimals = currencyCode === "JPY" ? 0 : currencyCode === "KWD" ? 3 : 2;
  if (decimals === 0) return value.toString();
  const scale = 10n ** BigInt(decimals);
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${(abs / scale).toString()}.${(abs % scale).toString().padStart(decimals, "0")}`;
}

function serializeSafeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function resolveVariants(product: CatalogChannelProjectionRecord): readonly VariantProjectionSnapshot[] {
  if (product.variantsSnapshot.length > 0) return product.variantsSnapshot;
  return [
    {
      variantId: product.productId,
      sku: product.productSlug.toUpperCase(),
      name: "Default",
      effectivePrice: product.minEffectivePrice,
      availableQuantity: product.totalAvailableQty,
      isInStock: product.isInStock,
      attributes: {},
    },
  ];
}

const STANDALONE_PDP_CSS = `
  ${STOREFRONT_SHARED_CSS}

  .breadcrumb {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 0.82rem;
    color: var(--text-muted);
    margin-bottom: 18px;
  }

  .breadcrumb a {
    color: var(--text-secondary);
    text-decoration: none;
  }

  .breadcrumb a:hover {
    color: var(--accent);
    text-decoration: underline;
  }

  .pdp-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
    gap: 28px;
    align-items: start;
  }

  .pdp-hero-media {
    width: 100%;
    aspect-ratio: 4 / 3;
    border-radius: var(--radius-card);
    border: 1px solid var(--border-hairline);
    background: var(--bg-elevated);
    display: grid;
    place-items: center;
    overflow: hidden;
  }

  .pdp-hero-media img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .pdp-thumb-row {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 12px;
  }

  .pdp-thumb {
    width: 72px;
    height: 54px;
    padding: 0;
    border-radius: var(--radius-btn);
    border: 1px solid var(--border-hairline);
    background: var(--bg-elevated);
    overflow: hidden;
    cursor: pointer;
  }

  .pdp-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .pdp-thumb.active {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.25);
  }

  .pdp-media-placeholder {
    text-align: center;
    padding: 24px;
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .pdp-title {
    font-size: clamp(1.5rem, 2.4vw, 2rem);
    font-weight: 750;
    letter-spacing: -0.025em;
    line-height: 1.15;
    margin: 0;
  }

  .pdp-price {
    font-size: 1.45rem;
    font-weight: 700;
    color: var(--text-primary);
  }

  .pdp-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 8px;
  }

  .pdp-section {
    margin-top: 28px;
  }

  .variant-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.85rem;
  }

  .variant-table th,
  .variant-table td {
    text-align: left;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border-hairline);
  }

  .variant-table th {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
    background: var(--bg-primary);
  }

  .review-card {
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    padding: 14px 16px;
    background: var(--bg-primary);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .stars {
    color: #b45309;
    font-weight: 600;
    letter-spacing: 0.06em;
    font-size: 0.82rem;
  }

  .two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  .stack-sm {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .row-between {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
    flex-wrap: wrap;
  }

  .panel-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 700;
  }

  .field-label {
    display: block;
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-secondary);
    margin-bottom: 5px;
  }

  .attr-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .attr-chip {
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--bg-subtle);
    border: 1px solid var(--border-hairline);
    color: var(--text-secondary);
    font-size: 0.72rem;
  }

  .status-banner {
    padding: 10px 12px;
    border-radius: var(--radius-btn);
    border: 1px solid var(--border-hairline);
    font-size: 0.84rem;
    background: var(--bg-subtle);
    color: var(--text-primary);
  }

  .status-banner.success {
    background: var(--success-soft);
    border-color: rgba(5, 150, 105, 0.35);
    color: var(--success);
  }

  .status-banner.error {
    background: #fef2f2;
    border-color: #fecaca;
    color: #b91c1c;
  }

  .status-banner.info {
    background: var(--accent-soft);
    border-color: rgba(37, 99, 235, 0.28);
    color: var(--accent);
  }

  .muted-note {
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .hidden {
    display: none !important;
  }

  @media (max-width: 900px) {
    .pdp-grid,
    .two-col {
      grid-template-columns: minmax(0, 1fr);
    }
  }
`;

export function renderStandalonePdpHtml(input: StandalonePdpRenderInput): string {
  const { activeChannel, channels, product, siteOrigin, activeLocale, supportedLocales } = input;
  const media = (input.media ?? []).filter((m) => m.publicUrl);
  const reviews = input.reviews ?? [];
  const summary = input.reviewSummary ?? {
    totalCount: reviews.length,
    verifiedCount: reviews.filter((r) => r.isVerifiedPurchase).length,
    averageRating:
      reviews.length > 0
        ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10
        : 0,
  };
  const variants = resolveVariants(product);
  const firstVariant = variants[0]!;
  const canonicalOrigin = (siteOrigin ?? "").replace(/\/+$/, "");
  const canonicalUrl = canonicalOrigin
    ? `${canonicalOrigin}/products/${encodeURIComponent(product.productSlug)}`
    : `/products/${encodeURIComponent(product.productSlug)}`;

  const hreflangLinksHtml = (supportedLocales && supportedLocales.length > 0
    ? supportedLocales
    : []
  )
    .map((loc) => {
      const href = canonicalOrigin
        ? `${canonicalOrigin}/${encodeURIComponent(loc)}/products/${encodeURIComponent(product.productSlug)}`
        : `/${encodeURIComponent(loc)}/products/${encodeURIComponent(product.productSlug)}`;
      return `<link rel="alternate" hreflang="${escapeHtml(loc)}" href="${escapeHtml(href)}" />`;
    })
    .join("\n  ");

  const description = `${product.productName} (${activeChannel.name}, ${product.currencyCode}). ${
    variants.length
  } variant(s) available.`;

  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.productName,
    sku: firstVariant.sku,
    url: canonicalUrl,
    image: media.map((m) => m.publicUrl),
    offers: variants.map((v) => ({
      "@type": "Offer",
      sku: v.sku,
      priceCurrency: product.currencyCode,
      price: toMajorDecimalString(v.effectivePrice, product.currencyCode),
      availability:
        v.isInStock && v.availableQuantity > 0
          ? "https://schema.org/InStock"
          : "https://schema.org/OutOfStock",
      url: canonicalUrl,
    })),
  };
  if (summary.totalCount > 0) {
    jsonLd["aggregateRating"] = {
      "@type": "AggregateRating",
      ratingValue: summary.averageRating,
      reviewCount: summary.totalCount,
    };
  }

  const attrChips = Object.entries(product.mergedAttributes ?? {})
    .filter(([key]) => !HIDDEN_PDP_ATTRS.has(key.toLowerCase()))
    .slice(0, 8)
    .map(([key, vals]) => {
      const list = vals.map(String).filter(Boolean);
      const display = list.length <= 2 ? list.join(", ") : `${list.slice(0, 2).join(", ")} +${list.length - 2}`;
      return `<span class="attr-chip mono-meta">${escapeHtml(key)}: ${escapeHtml(display)}</span>`;
    })
    .join("");

  const heroMediaHtml =
    media.length > 0
      ? `<img id="pdp-main-img" src="${escapeHtml(media[0]!.publicUrl)}" alt="${escapeHtml(
          media[0]!.altText || product.productName
        )}" />`
      : `<div class="pdp-media-placeholder">
          <div class="mono-meta" style="font-weight: 600;">${escapeHtml(firstVariant.sku)}</div>
          <div>${escapeHtml(product.productName)}</div>
        </div>`;

  const thumbsHtml =
    media.length > 1
      ? `<div class="pdp-thumb-row">${media
          .map(
            (item, idx) =>
              `<button type="button" class="pdp-thumb${idx === 0 ? " active" : ""}" data-thumb-src="${escapeHtml(
                item.publicUrl
              )}" data-thumb-alt="${escapeHtml(item.altText || product.productName)}" aria-label="View image ${
                idx + 1
              }">
                <img src="${escapeHtml(item.publicUrl)}" alt="${escapeHtml(
                  item.altText || product.productName
                )}" />
              </button>`
          )
          .join("")}</div>`
      : "";

  const variantOptionsHtml = variants
    .map((v) => {
      const avail = v.isInStock && v.availableQuantity > 0 ? `${v.availableQuantity} avail` : "Out of stock";
      return `<option value="${escapeHtml(v.variantId)}" data-sku="${escapeHtml(
        v.sku
      )}" data-variant-name="${escapeHtml(v.name)}" data-price-minor="${BigInt(
        v.effectivePrice
      ).toString()}" data-in-stock="${v.isInStock && v.availableQuantity > 0 ? "true" : "false"}">${escapeHtml(
        v.name
      )} (${escapeHtml(v.sku)}) | ${escapeHtml(formatPriceMinor(v.effectivePrice, product.currencyCode))} | ${escapeHtml(
        avail
      )}</option>`;
    })
    .join("");

  const variantRowsHtml = variants
    .map((v) => {
      const inStock = v.isInStock && v.availableQuantity > 0;
      const compareHtml =
        v.compareAtAmount !== undefined
          ? ` <span class="muted-note" style="text-decoration: line-through;">${escapeHtml(
              formatPriceMinor(v.compareAtAmount, product.currencyCode)
            )}</span>`
          : "";
      return `<tr>
        <td class="mono-meta">${escapeHtml(v.sku)}</td>
        <td>${escapeHtml(v.name)}</td>
        <td class="mono-meta">${escapeHtml(formatPriceMinor(v.effectivePrice, product.currencyCode))}${compareHtml}</td>
        <td>${
          inStock
            ? `<span class="badge-pill badge-green">${v.availableQuantity} avail</span>`
            : `<span class="badge-pill badge-warn">Out of stock</span>`
        }</td>
      </tr>`;
    })
    .join("");

  const reviewsHtml =
    reviews.length > 0
      ? reviews
          .map(
            (rev) => `<article class="review-card">
              <div class="row-between">
                <strong>${escapeHtml(rev.title)}</strong>
                <span class="stars">${"★".repeat(Math.max(1, Math.min(5, rev.rating)))} (${rev.rating}/5)</span>
              </div>
              <div class="muted-note">
                ${escapeHtml(rev.authorName)}${rev.isVerifiedPurchase ? " | Verified Buyer" : ""} | ${escapeHtml(rev.createdAt)}
              </div>
              <p style="margin: 0; font-size: 0.88rem;">${escapeHtml(rev.body)}</p>
            </article>`
          )
          .join("")
      : `<p class="muted-note">No published customer reviews yet. Be the first to share feedback.</p>`;

  const channelLinksHtml = channels
    .map(
      (ch) =>
        `<a href="/products/${encodeURIComponent(product.productSlug)}?channel=${encodeURIComponent(
          ch.slug
        )}" class="channel-pill ${ch.slug === activeChannel.slug ? "active" : ""}">
          <span>${escapeHtml(ch.slug.toUpperCase())}</span>
          <span class="mono-meta">${escapeHtml(ch.currencyCode)}</span>
        </a>`
    )
    .join("");

  const bootJson = serializeSafeScriptJson({
    channelSlug: activeChannel.slug,
    currencyCode: product.currencyCode,
    productId: product.productId,
    productName: product.productName,
    productSlug: product.productSlug,
  });

  return `<!doctype html>
<html lang="${escapeHtml(activeLocale ?? "en")}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(product.productName)} | ${escapeHtml(activeChannel.name)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />
  ${hreflangLinksHtml}
  <meta property="og:type" content="product" />
  <meta property="og:title" content="${escapeHtml(product.productName)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
  <style>${STANDALONE_PDP_CSS}</style>
  <script type="application/ld+json">${serializeSafeScriptJson(jsonLd)}</script>
</head>
<body>
  <header class="top-nav">
    <div class="nav-inner">
      <a href="/?channel=${encodeURIComponent(activeChannel.slug)}" class="brand-mark">
        <span>KRONOS // STOREFRONT</span>
      </a>
      <nav class="channel-switcher" aria-label="Channel Switcher">
        ${channelLinksHtml}
      </nav>
      <div class="nav-links">
        <a href="/?channel=${encodeURIComponent(activeChannel.slug)}" class="btn-secondary btn-press" style="text-decoration: none;">
          Back to Catalog
        </a>
      </div>
    </div>
  </header>

  <main class="page-shell">
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href="/?channel=${encodeURIComponent(activeChannel.slug)}">Home</a>
      <span>/</span>
      <span>${escapeHtml(activeChannel.name)}</span>
      <span>/</span>
      <span aria-current="page">${escapeHtml(product.productName)}</span>
    </nav>

    <section class="surface-card">
      <div class="pdp-grid">
        <div>
          <div class="pdp-hero-media">${heroMediaHtml}</div>
          ${thumbsHtml}
        </div>
        <div class="stack-sm">
          <div class="row-between">
            <span class="badge-pill badge-blue mono-meta" id="pdp-sku-badge">${escapeHtml(firstVariant.sku)}</span>
            <span class="badge-pill ${firstVariant.isInStock && firstVariant.availableQuantity > 0 ? "badge-green" : "badge-warn"}" id="pdp-stock-badge">
              ${firstVariant.isInStock && firstVariant.availableQuantity > 0 ? `In Stock (${firstVariant.availableQuantity})` : "Out of Stock"}
            </span>
          </div>
          <h1 class="pdp-title">${escapeHtml(product.productName)}</h1>
          <div class="pdp-price mono-meta" id="pdp-price-display">${escapeHtml(formatPriceMinor(firstVariant.effectivePrice, product.currencyCode))}</div>
          ${
            summary.totalCount > 0
              ? `<div class="muted-note"><span class="stars">${"★".repeat(Math.max(1, Math.min(5, Math.round(summary.averageRating))))}</span> ${summary.averageRating.toFixed(1)} / 5 (${summary.totalCount} review${summary.totalCount === 1 ? "" : "s"})</div>`
              : `<div class="muted-note">No reviews yet</div>`
          }
          ${attrChips ? `<div class="attr-row">${attrChips}</div>` : ""}

          <div>
            <label class="field-label" for="pdp-variant-select">Select Variant</label>
            <select id="pdp-variant-select" class="field-select">
              ${variantOptionsHtml}
            </select>
          </div>

          <div class="pdp-actions">
            <button type="button" id="pdp-add-to-cart-btn" class="btn-primary btn-press"${firstVariant.isInStock && firstVariant.availableQuantity > 0 ? "" : " disabled"}>
              Add to Cart
            </button>
            <button type="button" id="pdp-wishlist-btn" class="btn-secondary btn-press">
              Save to Wishlist
            </button>
          </div>
          <div id="pdp-action-status" class="status-banner hidden" aria-live="polite"></div>
        </div>
      </div>
    </section>

    <section class="surface-card pdp-section" aria-label="Variant Matrix">
      <h2 class="panel-title" style="margin-bottom: 12px;">Available Variants</h2>
      <div style="overflow-x: auto;">
        <table class="variant-table">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Variant</th>
              <th>Price</th>
              <th>Availability</th>
            </tr>
          </thead>
          <tbody>
            ${variantRowsHtml}
          </tbody>
        </table>
      </div>
    </section>

    <section class="surface-card pdp-section" aria-label="Customer Reviews">
      <div class="panel-header">
        <h2 class="panel-title">Customer Reviews (${summary.totalCount})</h2>
        ${summary.totalCount > 0 ? `<span class="badge-pill badge-green">${summary.averageRating.toFixed(1)} avg</span>` : ""}
      </div>
      <div class="stack-sm" id="pdp-reviews-list">${reviewsHtml}</div>

      <form id="pdp-review-form" class="stack-sm" style="margin-top: 18px; border-top: 1px solid var(--border-hairline); padding-top: 16px;">
        <h3 class="panel-title" style="font-size: 0.96rem;">Write a Review</h3>
        <div class="two-col">
          <div>
            <label class="field-label" for="rev-rating">Rating</label>
            <select id="rev-rating" class="field-select">
              <option value="5">5 Stars</option>
              <option value="4">4 Stars</option>
              <option value="3">3 Stars</option>
              <option value="2">2 Stars</option>
              <option value="1">1 Star</option>
            </select>
          </div>
          <div>
            <label class="field-label" for="rev-title">Title</label>
            <input id="rev-title" class="field-input" type="text" required placeholder="Headline summary" />
          </div>
        </div>
        <div>
          <label class="field-label" for="rev-body">Review</label>
          <textarea id="rev-body" class="field-input" rows="3" required placeholder="Share your experience with this product..."></textarea>
        </div>
        <div>
          <button type="submit" class="btn-secondary btn-press">Submit Review</button>
        </div>
        <div id="rev-status" class="status-banner hidden" aria-live="polite"></div>
      </form>
    </section>
  </main>

  <script id="pdp-boot" type="application/json">${bootJson}</script>
  <script>
  (function () {
    ${STOREFRONT_ESCAPE_HTML_SCRIPT}
    var bootEl = document.getElementById("pdp-boot");
    var BOOT = bootEl ? JSON.parse(bootEl.textContent || "{}") : {};
    var CART_KEY = "super_prod_cart:" + BOOT.channelSlug;
    var SESSION_KEY = "super_prod_customer_session";

    function readJson(key) {
      try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
    }
    function writeJson(key, val) {
      try { if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
    }
    function showBanner(id, msg, tone) {
      var el = document.getElementById(id);
      if (!el) return;
      el.textContent = msg;
      el.className = "status-banner " + (tone || "info");
    }
    async function rpcPost(path, payload, opts) {
      var headers = { "content-type": "application/json" };
      var session = readJson(SESSION_KEY);
      if (opts && opts.useAuth && session && session.sessionToken) {
        headers["authorization"] = "Bearer " + session.sessionToken;
      }
      if (opts && opts.guestToken) {
        headers["x-super-guest-token"] = opts.guestToken;
      }
      var res = await fetch(path, { method: "POST", headers: headers, body: JSON.stringify(payload || {}) });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || data.ok === false) {
        var err = new Error(data.error || ("Request failed with HTTP " + res.status));
        err.status = res.status;
        throw err;
      }
      return data.data !== undefined ? data.data : data;
    }

    document.querySelectorAll("[data-thumb-src]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var img = document.getElementById("pdp-main-img");
        if (img) {
          img.src = btn.getAttribute("data-thumb-src") || "";
          img.alt = btn.getAttribute("data-thumb-alt") || "";
        }
        document.querySelectorAll("[data-thumb-src]").forEach(function (b) { b.classList.toggle("active", b === btn); });
      });
    });

    var selectEl = document.getElementById("pdp-variant-select");
    var addBtn = document.getElementById("pdp-add-to-cart-btn");
    var skuBadge = document.getElementById("pdp-sku-badge");
    var priceEl = document.getElementById("pdp-price-display");
    var stockBadge = document.getElementById("pdp-stock-badge");
    if (selectEl) {
      selectEl.addEventListener("change", function () {
        var opt = selectEl.options[selectEl.selectedIndex];
        if (!opt) return;
        if (skuBadge) skuBadge.textContent = opt.getAttribute("data-sku") || "";
        if (addBtn) addBtn.disabled = opt.getAttribute("data-in-stock") !== "true";
        if (priceEl) {
          var rawMinor = opt.getAttribute("data-price-minor") || "0";
          var parts = (opt.textContent || "").split("|");
          if (parts.length >= 2) priceEl.textContent = parts[1].trim();
          else priceEl.textContent = rawMinor;
        }
        if (stockBadge) {
          var inStock = opt.getAttribute("data-in-stock") === "true";
          stockBadge.className = "badge-pill " + (inStock ? "badge-green" : "badge-warn");
          stockBadge.textContent = inStock ? "In Stock" : "Out of Stock";
        }
      });
    }

    if (addBtn && selectEl) {
      addBtn.addEventListener("click", async function () {
        var opt = selectEl.options[selectEl.selectedIndex];
        if (!opt) return;
        addBtn.disabled = true;
        try {
          var session = readJson(SESSION_KEY);
          var savedCart = readJson(CART_KEY) || {};
          var isAuth = Boolean(session && session.sessionToken);
          var cart = null;
          if (savedCart.cartId) {
            try {
              cart = await rpcPost("/rpc/carts.createOrGet", {
                cartId: savedCart.cartId,
                channelSlug: BOOT.channelSlug,
                currencyCode: BOOT.currencyCode
              }, { useAuth: isAuth, guestToken: !isAuth ? savedCart.guestToken : null });
            } catch (cartErr) {
              if (cartErr && (cartErr.status === 404 || cartErr.status === 401)) {
                writeJson(CART_KEY, null);
                savedCart = {};
              } else {
                throw cartErr;
              }
            }
          }
          if (!cart) {
            cart = await rpcPost("/rpc/carts.createOrGet", {
              channelSlug: BOOT.channelSlug,
              currencyCode: BOOT.currencyCode
            }, { useAuth: isAuth });
          }
          var guestToken = cart.guestToken || savedCart.guestToken || null;
          writeJson(CART_KEY, { cartId: cart.cartId, guestToken: guestToken });
          var existingLine = (cart.lines || []).find(function (l) { return l.variantId === opt.value; });
          var nextQty = (existingLine ? Number(existingLine.quantity) : 0) + 1;
          await rpcPost("/rpc/carts.upsertLine", {
            cartId: cart.cartId,
            variantId: opt.value,
            sku: opt.getAttribute("data-sku") || opt.value,
            title: BOOT.productName + " - " + (opt.getAttribute("data-variant-name") || ""),
            quantity: nextQty,
            baseUnitPrice: opt.getAttribute("data-price-minor") || "0",
            taxRateBps: 0
          }, { useAuth: isAuth, guestToken: !isAuth ? guestToken : null });
          showBanner("pdp-action-status", "Added to cart. Return to catalog to open cart and checkout.", "success");
        } catch (err) {
          showBanner("pdp-action-status", err.message || "Could not add item to cart.", "error");
        } finally {
          addBtn.disabled = opt.getAttribute("data-in-stock") !== "true";
        }
      });
    }

    var wishBtn = document.getElementById("pdp-wishlist-btn");
    if (wishBtn && selectEl) {
      wishBtn.addEventListener("click", async function () {
        var session = readJson(SESSION_KEY);
        if (!session || !session.sessionToken) {
          showBanner("pdp-action-status", "Sign in on the catalog storefront to save items to your wishlist.", "info");
          return;
        }
        try {
          await rpcPost("/rpc/wishlist.add", {
            productId: BOOT.productId,
            variantId: selectEl.value,
            channelSlug: BOOT.channelSlug
          }, { useAuth: true });
          showBanner("pdp-action-status", "Saved to your wishlist.", "success");
        } catch (err) {
          showBanner("pdp-action-status", err.message || "Could not save to wishlist.", "error");
        }
      });
    }

    var revForm = document.getElementById("pdp-review-form");
    if (revForm) {
      revForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        var session = readJson(SESSION_KEY);
        if (!session || !session.sessionToken) {
          showBanner("rev-status", "Sign in on the catalog storefront before submitting a review.", "info");
          return;
        }
        try {
          await rpcPost("/rpc/reviews.submit", {
            productId: BOOT.productId,
            rating: Number(document.getElementById("rev-rating").value || "5"),
            title: document.getElementById("rev-title").value.trim(),
            body: document.getElementById("rev-body").value.trim()
          }, { useAuth: true });
          showBanner("rev-status", "Review submitted. Refresh to view it.", "success");
          revForm.reset();
        } catch (err) {
          showBanner("rev-status", err.message || "Could not submit review.", "error");
        }
      });
    }
  })();
  </script>
</body>
</html>`;
}
