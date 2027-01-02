/**
 * Production Storefront SSR View (`@super-ecommerce/storefront`):
 *
 * Strictly uses live production RPC endpoints:
 * - `POST /rpc/catalog.multilingualSearch`
 * - `POST /rpc/carts.createOrGet`
 * - `POST /rpc/carts.upsertLine`
 * - `POST /rpc/carts.applyVoucher`
 * - `POST /rpc/customers.register`
 * - `POST /rpc/customers.login`
 * - `POST /rpc/customers.requestPasswordReset`
 * - `POST /rpc/customers.confirmPasswordReset`
 * - `POST /rpc/customers.listAddresses`
 * - `POST /rpc/customers.saveAddress`
 * - `POST /rpc/customers.listOrders`
 * - `POST /rpc/customers.getOrder`
 * - `POST /rpc/customers.requestRma`
 * - `POST /rpc/customers.listRmaRequests`
 * - `POST /rpc/payments.createIntent`
 * - `POST /rpc/checkout.complete`
 *
 * Strict compliance:
 * - Cold Luxury palette (#F8FAFC / #FFFFFF / #090D16 / #2563EB) via `STOREFRONT_SHARED_CSS`
 * - Zero em-dashes and zero en-dashes anywhere in rendered HTML
 * - Zero calls to any demo endpoints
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
import { buildProductJsonLd } from "./components/shell.ts";

export interface ProductionStorefrontRenderInput {
  readonly activeChannel: ChannelRecord;
  readonly channels: readonly ChannelRecord[];
  readonly projections: readonly CatalogChannelProjectionRecord[];
  readonly stripePublishableKey?: string;
  readonly initialProductSlug?: string;
  readonly activeLocale?: string;
  readonly supportedLocales?: readonly string[];
  readonly siteOrigin?: string;
  readonly reviewSummary?: { readonly totalCount: number; readonly averageRating: number };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderProductionRobotsTxt(origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return [
    "User-agent: *",
    "Allow: /",
    "Allow: /products/",
    "Disallow: /admin-spa",
    "Disallow: /api/",
    "Disallow: /rpc/",
    `Sitemap: ${base}/sitemap.xml`,
    "",
  ].join("\n");
}

export function renderProductionSitemapXml(
  origin: string,
  productSlugs: readonly string[],
  locales?: readonly string[]
): string {
  const base = origin.replace(/\/+$/, "");
  const uniqueLocales = locales
    ? [...new Set(locales.map((l) => l.trim()).filter(Boolean))]
    : [];

  if (uniqueLocales.length <= 1) {
    const urls = [
      `${base}/`,
      ...productSlugs.map((slug) => `${base}/products/${encodeURIComponent(slug)}`),
    ];
    const entries = urls
      .map((loc) => `  <url><loc>${escapeXml(loc)}</loc></url>`)
      .join("\n");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
  }

  const paths = ["/", ...productSlugs.map((slug) => `/products/${encodeURIComponent(slug)}`)];
  const entries: string[] = [];
  for (const path of paths) {
    const suffix = path === "/" ? "/" : path;
    const alternates = uniqueLocales
      .map(
        (loc) =>
          `    <xhtml:link rel="alternate" hreflang="${escapeXml(loc)}" href="${escapeXml(`${base}/${encodeURIComponent(loc)}${suffix}`)}" />`
      )
      .join("\n");
    for (const loc of uniqueLocales) {
      entries.push(
        `  <url>\n    <loc>${escapeXml(`${base}/${encodeURIComponent(loc)}${suffix}`)}</loc>\n${alternates}\n  </url>`
      );
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${entries.join("\n")}\n</urlset>\n`;
}

const PRODUCTION_STOREFRONT_CSS = `
  ${STOREFRONT_SHARED_CSS}

  .prod-banner {
    background: var(--bg-elevated);
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-card);
    padding: 20px 24px;
    margin-bottom: 24px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }

  .prod-title {
    font-size: 1.45rem;
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.2;
  }

  .prod-subtitle {
    font-size: 0.875rem;
    color: var(--text-secondary);
    margin-top: 4px;
  }

  .search-toolbar {
    background: var(--bg-elevated);
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-card);
    padding: 16px 20px;
    margin-bottom: 24px;
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 12px;
  }

  .search-field-wrap {
    flex: 1 1 280px;
    min-width: 0;
  }

  .field-label {
    display: block;
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--text-secondary);
    margin-bottom: 5px;
    letter-spacing: 0.02em;
  }

  .checkbox-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    background: var(--bg-primary);
    font-size: 0.82rem;
    color: var(--text-secondary);
    cursor: pointer;
    user-select: none;
  }

  .storefront-layout {
    display: grid;
    grid-template-columns: minmax(0, 1.45fr) minmax(320px, 0.85fr);
    gap: 28px;
    align-items: start;
  }

  .catalog-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(270px, 1fr));
    gap: 18px;
  }

  .product-tile {
    background: var(--bg-elevated);
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-card);
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  .product-tile-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
  }

  .product-title {
    font-size: 1rem;
    font-weight: 650;
    letter-spacing: -0.015em;
    color: var(--text-primary);
  }

  .product-sku {
    font-size: 0.74rem;
    color: var(--text-muted);
    margin-top: 3px;
  }

  .product-price {
    font-size: 1.05rem;
    font-weight: 700;
    color: var(--text-primary);
    white-space: nowrap;
  }

  .attr-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .attr-chip {
    font-size: 0.72rem;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--bg-subtle);
    color: var(--text-secondary);
    border: 1px solid var(--border-hairline);
  }

  .workbench-column {
    display: flex;
    flex-direction: column;
    gap: 20px;
    min-width: 0;
  }

  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }

  .panel-title {
    font-size: 1rem;
    font-weight: 700;
    letter-spacing: -0.015em;
  }

  .tab-group {
    display: inline-flex;
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    padding: 2px;
    background: var(--bg-subtle);
    gap: 2px;
  }

  .tab-btn {
    border: none;
    background: transparent;
    color: var(--text-secondary);
    padding: 5px 11px;
    border-radius: 6px;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .tab-btn.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
    box-shadow: 0 1px 2px rgba(9, 13, 22, 0.06);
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
    gap: 8px;
  }

  .status-banner {
    padding: 10px 12px;
    border-radius: var(--radius-btn);
    font-size: 0.8rem;
    border: 1px solid var(--border-hairline);
    background: var(--bg-subtle);
    color: var(--text-secondary);
  }

  .status-banner.error {
    background: #FEF2F2;
    border-color: #FECACA;
    color: #B91C1C;
  }

  .status-banner.success {
    background: var(--success-soft);
    border-color: rgba(5, 150, 105, 0.3);
    color: var(--success);
  }

  .status-banner.info {
    background: var(--accent-soft);
    border-color: rgba(37, 99, 235, 0.25);
    color: var(--accent);
  }

  .cart-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(9, 13, 22, 0.42);
    z-index: 45;
    display: none;
  }

  .cart-backdrop.open {
    display: block;
  }

  .cart-drawer {
    position: fixed;
    top: 0;
    right: 0;
    height: 100vh;
    width: min(440px, 100vw);
    background: var(--bg-elevated);
    border-left: 1px solid var(--border-hairline);
    z-index: 50;
    display: flex;
    flex-direction: column;
    transform: translateX(100%);
    transition: transform 220ms var(--ease-out-strong);
    box-shadow: -12px 0 36px rgba(9, 13, 22, 0.12);
  }

  .cart-drawer.open {
    transform: translateX(0);
  }

  .cart-drawer-head {
    padding: 18px 20px;
    border-bottom: 1px solid var(--border-hairline);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .cart-drawer-body {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .cart-drawer-foot {
    padding: 16px 20px;
    border-top: 1px solid var(--border-hairline);
    background: var(--bg-primary);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .cart-line-item {
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    padding: 12px;
    background: var(--bg-primary);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .qty-controls {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .qty-btn {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    border: 1px solid var(--border-hairline);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-weight: 700;
    cursor: pointer;
  }

  .quote-box {
    border: 1px solid rgba(37, 99, 235, 0.25);
    background: var(--accent-soft);
    border-radius: var(--radius-btn);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 0.8rem;
  }

  .order-card {
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    padding: 12px;
    background: var(--bg-primary);
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 0.8rem;
  }

  .address-card {
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    padding: 10px 12px;
    background: var(--bg-primary);
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 0.78rem;
  }

  .card-actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px;
  }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(9, 13, 22, 0.48);
    backdrop-filter: blur(2px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    z-index: 90;
  }

  .modal-dialog {
    width: min(680px, 100%);
    max-height: 88vh;
    overflow-y: auto;
    background: var(--bg-elevated);
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-card);
    padding: 22px 24px;
    box-shadow: 0 24px 64px rgba(9, 13, 22, 0.24);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .variant-matrix {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8rem;
  }

  .variant-matrix th,
  .variant-matrix td {
    text-align: left;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border-hairline);
    vertical-align: middle;
  }

  .variant-matrix th {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
    background: var(--bg-primary);
  }

  .two-col-form {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .address-grid-span-2 {
    grid-column: span 2;
  }

  .stripe-mount-box {
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    padding: 12px;
    background: var(--bg-primary);
    min-height: 52px;
  }

  .muted-note {
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .hidden {
    display: none !important;
  }

  @media (max-width: 1024px) {
    .storefront-layout {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .cart-drawer {
      transition: none !important;
    }
  }
`;

function formatBigIntMinorUnits(
  minorUnits: bigint | number | string,
  currencyCode: string
): string {
  const value = BigInt(minorUnits);
  if (
    currencyCode !== "JPY" &&
    currencyCode !== "KWD" &&
    value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return formatMoney(value, currencyCode);
  }
  const decimals = currencyCode === "JPY" ? 0 : currencyCode === "KWD" ? 3 : 2;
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
  if (decimals === 0) {
    return `${sign}${symbol}${abs.toString()}`;
  }
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(decimals, "0");
  return `${sign}${symbol}${whole.toString()}.${frac}`;
}

function serializeBootJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    typeof v === "bigint" ? v.toString() : v
  )
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function resolveCardVariants(
  projection: CatalogChannelProjectionRecord
): readonly VariantProjectionSnapshot[] {
  if (projection.variantsSnapshot.length > 0) {
    return projection.variantsSnapshot;
  }
  return [
    {
      variantId: projection.productId,
      sku: projection.productSlug.toUpperCase(),
      name: "Standard Edition",
      effectivePrice: projection.minEffectivePrice,
      availableQuantity: projection.totalAvailableQty,
      isInStock: projection.isInStock,
      attributes: {},
    },
  ];
}

function renderProductCardHtml(
  projection: CatalogChannelProjectionRecord
): string {
  const variants = resolveCardVariants(projection);
  const firstVariant = variants[0]!;
  const priceMinor = BigInt(firstVariant.effectivePrice);
  const formattedPrice = formatBigIntMinorUnits(
    priceMinor,
    projection.currencyCode
  );
  const stockBadge = firstVariant.isInStock && firstVariant.availableQuantity > 0
    ? `<span class="badge-pill badge-green" data-stock-badge>In Stock (${firstVariant.availableQuantity})</span>`
    : `<span class="badge-pill badge-warn" data-stock-badge>Out of Stock</span>`;

  const HIDDEN_CARD_ATTRS = new Set([
    "saleor_variant_id",
    "saleor_product_id",
    "source_container",
    "variant_id",
    "product_id",
    "external_id",
    "sync_id",
    "pim_export_id",
  ]);
  const formatAttrChipValues = (values: readonly unknown[]): string => {
    const list = values.map(String).filter(Boolean);
    if (list.length <= 2) return list.join(", ");
    return `${list.slice(0, 2).join(", ")} +${list.length - 2}`;
  };
  const attrChips = Object.entries(projection.mergedAttributes)
    .filter(([key]) => !HIDDEN_CARD_ATTRS.has(key.toLowerCase()))
    .slice(0, 4)
    .map(
      ([key, values]) =>
        `<span class="attr-chip mono-meta">${escapeHtml(key)}: ${escapeHtml(formatAttrChipValues(values))}</span>`
    )
    .join("");

  const selectId = `variant-select-${escapeHtml(projection.productId)}`;
  const variantOptionsHtml = variants
    .map((variant) => {
      const vPriceMinor = BigInt(variant.effectivePrice);
      const vFormattedPrice = formatBigIntMinorUnits(
        vPriceMinor,
        projection.currencyCode
      );
      const stockLabel =
        variant.isInStock && variant.availableQuantity > 0
          ? `${variant.availableQuantity} avail`
          : "Out of stock";
      return `<option value="${escapeHtml(variant.variantId)}" data-sku="${escapeHtml(variant.sku)}" data-variant-name="${escapeHtml(variant.name)}" data-price-minor="${vPriceMinor.toString()}" data-available-qty="${variant.availableQuantity}" data-in-stock="${variant.isInStock ? "true" : "false"}">${escapeHtml(variant.name)} (${escapeHtml(variant.sku)}) | ${escapeHtml(vFormattedPrice)} | ${escapeHtml(stockLabel)}</option>`;
    })
    .join("");

  return `
    <article class="product-tile" data-product-card data-product-id="${escapeHtml(projection.productId)}" data-product-slug="${escapeHtml(projection.productSlug)}" data-currency="${escapeHtml(projection.currencyCode)}">
      <div class="product-tile-head">
        <div>
          <h3 class="product-title">
            <a href="/products/${encodeURIComponent(projection.productSlug)}?channel=${encodeURIComponent(projection.channelSlug)}" style="color: inherit; text-decoration: none;">${escapeHtml(projection.productName)}</a>
          </h3>
          <p class="product-sku" data-variant-sku>SKU: ${escapeHtml(firstVariant.sku)}</p>
        </div>
        <span class="product-price" data-variant-price>${escapeHtml(formattedPrice)}</span>
      </div>
      <div class="row-between">
        ${stockBadge}
        <span class="mono-meta muted-note">${escapeHtml(projection.currencyCode)}</span>
      </div>
      ${attrChips ? `<div class="attr-row">${attrChips}</div>` : ""}
      <div>
        <label class="field-label" for="${selectId}">Variant Selection</label>
        <select id="${selectId}" class="field-select" data-variant-select>
          ${variantOptionsHtml}
        </select>
      </div>
      <div class="card-actions">
        <button type="button"
                class="btn-primary btn-press"
                data-add-to-cart
                data-product-title="${escapeHtml(projection.productName)}"${firstVariant.isInStock && firstVariant.availableQuantity > 0 ? "" : " disabled"}>
          Add to Cart
        </button>
        <button type="button"
                class="btn-secondary btn-press"
                data-open-pdp="${escapeHtml(projection.productId)}">
          Details
        </button>
      </div>
    </article>`;
}

export function renderProductionStorefrontHtml(
  input: ProductionStorefrontRenderInput
): string {
  const { activeChannel, channels, projections, stripePublishableKey, initialProductSlug } = input;
  const normalizedStripeKey = stripePublishableKey?.trim() || "";
  const focusedProduct = initialProductSlug
    ? projections.find((p) => p.productSlug === initialProductSlug)
    : undefined;
  const pageTitle = focusedProduct
    ? `${focusedProduct.productName} | ${activeChannel.name}`
    : `${activeChannel.name} | Production Storefront`;
  const pageDescription = focusedProduct
    ? `${focusedProduct.productName} (${focusedProduct.currencyCode}) in ${activeChannel.name}.`
    : `Shop published products in ${activeChannel.name}.`;

  const channelSwitcherHtml = channels
    .map(
      (ch) => `
      <a href="/?channel=${encodeURIComponent(ch.slug)}"
         data-channel-slug="${escapeHtml(ch.slug)}"
         class="channel-pill ${ch.slug === activeChannel.slug ? "active" : ""}">
        <span>${escapeHtml(ch.slug.toUpperCase())}</span>
        <span class="mono-meta">${escapeHtml(ch.currencyCode)} / ${ch.taxInclusionMode === "TAX_INCLUSIVE" ? "VAT Incl." : "Tax Excl."}</span>
      </a>`
    )
    .join("");

  const productCardsHtml =
    projections.length > 0
      ? projections.map((p) => renderProductCardHtml(p)).join("")
      : `<div class="surface-card"><p class="muted-note">No published products match this channel yet.</p></div>`;

  const bootPayload = serializeBootJson({
    activeChannel: {
      slug: activeChannel.slug,
      name: activeChannel.name,
      currencyCode: activeChannel.currencyCode,
      taxInclusionMode: activeChannel.taxInclusionMode,
    },
    stripePublishableKey: normalizedStripeKey || null,
    initialProductSlug: focusedProduct?.productSlug ?? null,
    initialProjections: projections.map((p) => ({
      channelSlug: p.channelSlug,
      productId: p.productId,
      productSlug: p.productSlug,
      productName: p.productName,
      currencyCode: p.currencyCode,
      minEffectivePrice: BigInt(p.minEffectivePrice).toString(),
      maxEffectivePrice: BigInt(p.maxEffectivePrice).toString(),
      isInStock: p.isInStock,
      totalAvailableQty: p.totalAvailableQty,
      mergedAttributes: p.mergedAttributes,
      variantsSnapshot: resolveCardVariants(p).map((v) => ({
        variantId: v.variantId,
        sku: v.sku,
        name: v.name,
        effectivePrice: BigInt(v.effectivePrice).toString(),
        compareAtAmount:
          v.compareAtAmount !== undefined
            ? BigInt(v.compareAtAmount).toString()
            : undefined,
        availableQuantity: v.availableQuantity,
        isInStock: v.isInStock,
        attributes: v.attributes,
      })),
    })),
  });

  const stripeScriptTag = normalizedStripeKey
    ? `<script src="https://js.stripe.com/v3/" defer></script>`
    : "";
  const htmlLang = input.activeLocale?.trim() || activeChannel.defaultLocale || "en";
  const supportedLocales =
    input.supportedLocales && input.supportedLocales.length > 0
      ? input.supportedLocales
      : (activeChannel.supportedLocales ?? []);
  const siteBase = (input.siteOrigin ?? "").replace(/\/+$/, "");
  const canonicalPath = focusedProduct
    ? `/products/${encodeURIComponent(focusedProduct.productSlug)}`
    : "/";
  const hreflangTags =
    supportedLocales.length > 1
      ? supportedLocales
          .map((loc) => {
            const href = `${siteBase}/${encodeURIComponent(loc)}${canonicalPath}`;
            return `<link rel="alternate" hreflang="${escapeHtml(loc)}" href="${escapeHtml(href)}" />`;
          })
          .join("\n  ")
      : "";
  const productJsonLdTag = focusedProduct
    ? `<script type="application/ld+json">${JSON.stringify(
        buildProductJsonLd({
          product: focusedProduct,
          canonicalUrl: `${siteBase}${canonicalPath}`,
          reviewSummary: input.reviewSummary,
        })
      ).replace(/</g, "\\u003c")}</script>`
    : "";

  return `<!doctype html>
<html lang="${escapeHtml(htmlLang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDescription)}" />
  ${hreflangTags}
  ${productJsonLdTag}
  <style>${PRODUCTION_STOREFRONT_CSS}</style>
  ${stripeScriptTag}
</head>
<body>
  <header class="top-nav">
    <div class="nav-inner">
      <a href="/?channel=${encodeURIComponent(activeChannel.slug)}" class="brand-mark">
        <span>KRONOS // STOREFRONT</span>
      </a>
      <nav class="channel-switcher" aria-label="Channel Switcher">
        ${channelSwitcherHtml}
      </nav>
      <div class="nav-links">
        <span id="nav-customer-badge" class="badge-pill badge-blue hidden"></span>
        <button type="button" id="open-cart-drawer-btn" class="btn-primary btn-press" aria-controls="cart-drawer" aria-expanded="false">
          Cart (<span id="nav-cart-count">0</span>)
        </button>
      </div>
    </div>
  </header>

  <main class="page-shell">
    <section class="prod-banner" aria-label="Active Channel Summary">
      <div>
        <h1 class="prod-title">${escapeHtml(activeChannel.name)}</h1>
        <p class="prod-subtitle">
          Channel <span class="mono-meta">${escapeHtml(activeChannel.slug)}</span> |
          Currency <span class="mono-meta">${escapeHtml(activeChannel.currencyCode)}</span> |
          Tax Mode <span class="mono-meta">${escapeHtml(activeChannel.taxInclusionMode)}</span>
        </p>
      </div>
      <div class="row-between" style="flex-wrap: wrap; gap: 8px;">
        <nav aria-label="Storefront quick links" style="display: inline-flex; flex-wrap: wrap; gap: 8px;">
          <a href="/search" class="btn-secondary btn-press" style="text-decoration: none; padding: 6px 10px; font-size: 0.78rem;">Search</a>
          <a href="/checkout" class="btn-secondary btn-press" style="text-decoration: none; padding: 6px 10px; font-size: 0.78rem;">Checkout</a>
          <a href="/orders/lookup" class="btn-secondary btn-press" style="text-decoration: none; padding: 6px 10px; font-size: 0.78rem;">Track Order</a>
          <a href="/account" class="btn-secondary btn-press" style="text-decoration: none; padding: 6px 10px; font-size: 0.78rem;">Account</a>
        </nav>
        <span class="badge-pill badge-blue">Live Production RPC</span>
        <span class="badge-pill badge-green">${projections.length} Catalog Items</span>
      </div>
    </section>

    <form id="catalog-search-form" class="search-toolbar" role="search" aria-label="Hybrid Catalog Search">
      <div class="search-field-wrap">
        <label class="field-label" for="catalog-search-input">Live Hybrid Catalog Search (BM25 + Semantic RRF)</label>
        <input id="catalog-search-input"
               class="field-input"
               type="search"
               name="queryText"
               placeholder="Search by product name, SKU, material, or attribute..."
               autocomplete="off" />
      </div>
      <label class="checkbox-pill">
        <input id="catalog-in-stock-only" type="checkbox" name="inStockOnly" />
        <span>In stock only</span>
      </label>
      <div>
        <label className="field-label" for="catalog-max-price">Max Price</label>
        <input id="catalog-max-price"
               class="field-input"
               type="text"
               inputmode="decimal"
               placeholder="Any"
               style="width: 112px;" />
      </div>
      <div>
        <label class="field-label" for="catalog-page-size">Per Page</label>
        <select id="catalog-page-size" class="field-select" style="min-width: 84px;">
          <option value="12">12</option>
          <option value="24" selected>24</option>
          <option value="48">48</option>
        </select>
      </div>
      <div>
        <label class="field-label" for="catalog-sort-select">Sort</label>
        <select id="catalog-sort-select" class="field-select" style="min-width: 148px;">
          <option value="RELEVANCE">Relevance</option>
          <option value="NEWEST">Newest</option>
          <option value="PRICE_ASC">Price: Low to High</option>
          <option value="PRICE_DESC">Price: High to Low</option>
        </select>
      </div>
      <button type="submit" class="btn-primary btn-press">Search</button>
      <button type="button" id="catalog-search-clear" class="btn-secondary btn-press">Reset</button>
      <div id="catalog-search-status" class="muted-note" aria-live="polite" style="width: 100%;">
        Showing ${projections.length} published products for ${escapeHtml(activeChannel.slug)}.
      </div>
    </form>

    <div class="storefront-layout">
      <section aria-label="Product Catalog">
        <div id="catalog-products-grid" class="catalog-grid">
          ${productCardsHtml}
        </div>
        <div id="catalog-pagination" class="row-between" style="margin-top: 18px; padding: 12px 16px; border: 1px solid var(--border-hairline); border-radius: var(--radius-card); background: var(--bg-elevated);" hidden>
          <button type="button" id="catalog-prev-page" class="btn-secondary btn-press" disabled>Previous</button>
          <span id="catalog-page-label" class="muted-note mono-meta">Page 1</span>
          <button type="button" id="catalog-next-page" class="btn-secondary btn-press" disabled>Next</button>
        </div>
      </section>

      <div class="workbench-column">
        <section id="customer-account-panel" class="surface-card" aria-label="Customer Account and Order History">
          <div class="panel-header">
            <h2 class="panel-title">Customer Account</h2>
            <div id="auth-mode-tabs" class="tab-group" role="tablist" aria-label="Authentication Mode">
              <button type="button" role="tab" aria-selected="true" class="tab-btn active" data-auth-tab="login">Sign In</button>
              <button type="button" role="tab" aria-selected="false" class="tab-btn" data-auth-tab="register">Register</button>
            </div>
          </div>

          <div id="auth-status-banner" class="status-banner hidden" aria-live="polite"></div>

          <form id="customer-login-form" class="stack-sm" novalidate>
            <div>
              <label class="field-label" for="login-email">Email</label>
              <input id="login-email" class="field-input" type="email" autocomplete="email" required />
            </div>
            <div>
              <label class="field-label" for="login-password">Password</label>
              <input id="login-password" class="field-input" type="password" autocomplete="current-password" required />
            </div>
            <button type="submit" class="btn-primary btn-press">Sign In</button>
            <div class="row-between">
              <p class="muted-note">Guest cart items merge automatically when you sign in.</p>
              <button type="button" id="toggle-reset-form-btn" class="btn-secondary btn-press" style="padding: 4px 8px; font-size: 0.72rem;">Forgot Password?</button>
            </div>
          </form>

          <div id="password-reset-panel" class="stack-sm hidden" style="margin-top: 8px; border-top: 1px solid var(--border-hairline); padding-top: 10px;">
            <form id="password-reset-request-form" class="stack-sm" novalidate>
              <div>
                <label class="field-label" for="reset-email">Account Email</label>
                <input id="reset-email" class="field-input" type="email" autocomplete="email" required />
              </div>
              <button type="submit" class="btn-secondary btn-press">Send Reset Link</button>
            </form>
            <form id="password-reset-confirm-form" class="stack-sm" novalidate>
              <div>
                <label class="field-label" for="reset-token">Reset Token</label>
                <input id="reset-token" class="field-input mono-meta" type="text" autocomplete="off" required />
              </div>
              <div>
                <label class="field-label" for="reset-new-password">New Password (min 8 chars)</label>
                <input id="reset-new-password" class="field-input" type="password" autocomplete="new-password" minlength="8" required />
              </div>
              <button type="submit" class="btn-primary btn-press">Reset Password</button>
            </form>
          </div>

          <form id="customer-register-form" class="stack-sm hidden" novalidate>
            <div>
              <label class="field-label" for="register-fullname">Full Name</label>
              <input id="register-fullname" class="field-input" type="text" autocomplete="name" required />
            </div>
            <div>
              <label class="field-label" for="register-email">Email</label>
              <input id="register-email" class="field-input" type="email" autocomplete="email" required />
            </div>
            <div>
              <label class="field-label" for="register-password">Password (min 8 chars)</label>
              <input id="register-password" class="field-input" type="password" autocomplete="new-password" minlength="8" required />
            </div>
            <button type="submit" class="btn-primary btn-press">Create Account</button>
            <p class="muted-note">Guest cart items merge into your new account automatically.</p>
          </form>

          <div id="customer-signed-in-view" class="stack-sm hidden">
            <div class="row-between">
              <div>
                <div id="signed-in-name" style="font-weight: 650; font-size: 0.92rem;"></div>
                <div id="signed-in-email" class="muted-note mono-meta"></div>
              </div>
              <button type="button" id="customer-logout-btn" class="btn-secondary btn-press">Sign Out</button>
            </div>

            <hr style="border: none; border-top: 1px solid var(--border-hairline); margin: 4px 0;" />

            <div class="row-between">
              <h3 class="panel-title" style="font-size: 0.92rem;">My Orders</h3>
              <button type="button" id="refresh-orders-btn" class="btn-secondary btn-press" style="padding: 6px 10px; font-size: 0.76rem;">Refresh Orders</button>
            </div>
            <div id="customer-orders-list" class="stack-sm" aria-live="polite">
              <p class="muted-note">No orders loaded yet.</p>
            </div>
            <div id="customer-orders-pagination" class="row-between hidden">
              <button type="button" id="orders-prev-btn" class="btn-secondary btn-press" style="padding: 6px 10px; font-size: 0.76rem;" disabled>Previous</button>
              <button type="button" id="orders-next-btn" class="btn-secondary btn-press" style="padding: 6px 10px; font-size: 0.76rem;" disabled>Next</button>
            </div>

            <hr style="border: none; border-top: 1px solid var(--border-hairline); margin: 4px 0;" />

            <div class="row-between">
              <h3 class="panel-title" style="font-size: 0.92rem;">Saved Addresses</h3>
              <button type="button" id="toggle-address-form-btn" class="btn-secondary btn-press" style="padding: 6px 10px; font-size: 0.76rem;">Add Address</button>
            </div>
            <div id="customer-addresses-list" class="stack-sm" aria-live="polite">
              <p class="muted-note">No saved addresses yet.</p>
            </div>
            <form id="customer-address-form" class="stack-sm hidden" novalidate>
              <input type="hidden" id="addr-id" value="" />
              <div class="two-col-form">
                <div>
                  <label class="field-label" for="addr-label">Label</label>
                  <input id="addr-label" class="field-input" type="text" placeholder="Home / HQ" />
                </div>
                <div>
                  <label class="field-label" for="addr-recipient">Recipient</label>
                  <input id="addr-recipient" class="field-input" type="text" required />
                </div>
                <div class="address-grid-span-2">
                  <label class="field-label" for="addr-line1">Address Line 1</label>
                  <input id="addr-line1" class="field-input" type="text" required />
                </div>
                <div class="address-grid-span-2">
                  <label class="field-label" for="addr-line2">Address Line 2 (Optional)</label>
                  <input id="addr-line2" class="field-input" type="text" />
                </div>
                <div>
                  <label class="field-label" for="addr-city">City</label>
                  <input id="addr-city" class="field-input" type="text" required />
                </div>
                <div>
                  <label class="field-label" for="addr-postal">Postal Code</label>
                  <input id="addr-postal" class="field-input" type="text" required />
                </div>
                <div>
                  <label class="field-label" for="addr-country">Country (ISO-2)</label>
                  <input id="addr-country" class="field-input mono-meta" type="text" maxlength="2" value="US" required />
                </div>
                <div>
                  <label class="field-label" for="addr-phone">Phone (Optional)</label>
                  <input id="addr-phone" class="field-input" type="tel" />
                </div>
              </div>
              <label class="checkbox-pill">
                <input id="addr-default" type="checkbox" checked />
                <span>Set as default shipping address</span>
              </label>
              <div style="display: flex; gap: 8px;">
                <button type="submit" class="btn-primary btn-press">Save Address</button>
                <button type="button" id="cancel-address-form-btn" class="btn-secondary btn-press">Cancel</button>
              </div>
            </form>
          </div>
        </section>

        <section id="production-checkout-panel" class="surface-card" aria-label="Production Checkout">
          <div class="panel-header">
            <h2 class="panel-title">Production Checkout</h2>
            <span class="badge-pill badge-blue">Server-Authoritative</span>
          </div>

          <div id="checkout-status-banner" class="status-banner hidden" aria-live="polite"></div>

          <div class="stack-sm">
            <p class="muted-note">
              Prepares a frozen server quote and Stripe PaymentIntent from your active cart. Sign in above before starting checkout.
            </p>
            <button type="button" id="checkout-prepare-btn" class="btn-primary btn-press">
              Prepare Quote &amp; Payment Intent
            </button>

            <div id="checkout-quote-box" class="quote-box hidden" aria-live="polite">
              <div class="row-between">
                <strong>Frozen Quote</strong>
                <span id="quote-currency-badge" class="badge-pill badge-blue"></span>
              </div>
              <div class="row-between">
                <span>Checkout ID</span>
                <span id="quote-checkout-id" class="mono-meta"></span>
              </div>
              <div class="row-between">
                <span>PaymentIntent ID</span>
                <span id="quote-intent-id" class="mono-meta"></span>
              </div>
              <div class="row-between">
                <span>Subtotal</span>
                <span id="quote-subtotal" class="mono-meta"></span>
              </div>
              <div class="row-between">
                <span>Discounts</span>
                <span id="quote-discount" class="mono-meta"></span>
              </div>
              <div class="row-between">
                <span>Tax</span>
                <span id="quote-tax" class="mono-meta"></span>
              </div>
              <div class="row-between">
                <span>Shipping</span>
                <span id="quote-shipping" class="mono-meta"></span>
              </div>
              <div class="row-between" style="font-weight: 700; border-top: 1px solid rgba(37, 99, 235, 0.2); padding-top: 6px;">
                <span>Authoritative Total</span>
                <span id="quote-total" class="mono-meta"></span>
              </div>
              <div class="row-between">
                <span>Quote Expires</span>
                <span id="quote-expires-at" class="mono-meta"></span>
              </div>
            </div>

            <div id="stripe-element-wrapper" class="stack-sm hidden">
              <div id="stripe-payment-element" class="stripe-mount-box"></div>
              <div id="stripe-client-status" class="status-banner info" aria-live="polite"></div>
              <button type="button" id="checkout-complete-btn" class="btn-primary btn-press">
                Confirm &amp; Complete Checkout
              </button>
            </div>

            <div id="checkout-order-confirmation" class="status-banner success hidden" aria-live="polite"></div>
          </div>
        </section>
      </div>
    </div>
  </main>

  <div id="cart-backdrop" class="cart-backdrop" aria-hidden="true"></div>
  <aside id="cart-drawer" class="cart-drawer" role="dialog" aria-modal="true" aria-label="Persistent Cart Drawer">
    <div class="cart-drawer-head">
      <div>
        <h2 class="panel-title">Your Cart</h2>
        <div id="cart-meta-label" class="muted-note mono-meta">Not initialized</div>
      </div>
      <button type="button" id="close-cart-drawer-btn" class="btn-secondary btn-press" aria-label="Close cart drawer">Close</button>
    </div>

    <div class="cart-drawer-body">
      <div id="cart-status-banner" class="status-banner hidden" aria-live="polite"></div>
      <div id="cart-lines-list" class="stack-sm">
        <p class="muted-note">Your cart is empty. Add a product variant to begin.</p>
      </div>

      <form id="voucher-form" class="stack-sm" style="margin-top: auto;">
        <label class="field-label" for="voucher-code-input">Voucher Code (Optional)</label>
        <div style="display: flex; gap: 8px;">
          <input id="voucher-code-input" class="field-input" type="text" placeholder="Enter voucher code" autocomplete="off" />
          <button type="submit" class="btn-secondary btn-press">Apply</button>
        </div>
      </form>
    </div>

    <div class="cart-drawer-foot">
      <div class="stack-sm" style="font-size: 0.84rem;">
        <div class="row-between">
          <span>Subtotal</span>
          <span id="cart-subtotal-val" class="mono-meta">$0.00</span>
        </div>
        <div class="row-between">
          <span>Discount</span>
          <span id="cart-discount-val" class="mono-meta">$0.00</span>
        </div>
        <div class="row-between">
          <span>Tax</span>
          <span id="cart-tax-val" class="mono-meta">$0.00</span>
        </div>
        <div class="row-between" style="font-weight: 700; font-size: 0.95rem; border-top: 1px solid var(--border-hairline); padding-top: 8px;">
          <span>Total</span>
          <span id="cart-total-val" class="mono-meta">$0.00</span>
        </div>
      </div>
      <button type="button" id="cart-go-checkout-btn" class="btn-primary btn-press">Proceed to Production Checkout</button>
    </div>
  </aside>

  <div id="pdp-detail-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="pdp-modal-title">
    <div class="modal-dialog">
      <div class="panel-header" style="margin-bottom: 0;">
        <div>
          <h2 id="pdp-modal-title" class="panel-title">Product Details</h2>
          <p id="pdp-modal-slug" class="muted-note mono-meta"></p>
        </div>
        <button type="button" id="close-pdp-modal-btn" class="btn-secondary btn-press">Close</button>
      </div>
      <div id="pdp-modal-attrs" class="attr-row"></div>
      <div id="pdp-modal-variants"></div>
    </div>
  </div>

  <div id="order-detail-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="order-modal-title">
    <div class="modal-dialog">
      <div class="panel-header" style="margin-bottom: 0;">
        <div>
          <h2 id="order-modal-title" class="panel-title">Order Details</h2>
          <p id="order-modal-meta" class="muted-note mono-meta"></p>
        </div>
        <button type="button" id="close-order-modal-btn" class="btn-secondary btn-press">Close</button>
      </div>
      <div id="order-modal-body" class="stack-sm"></div>
    </div>
  </div>

  <script id="production-storefront-boot" type="application/json">${bootPayload}</script>
  <script>
  (function () {
    ${STOREFRONT_ESCAPE_HTML_SCRIPT}

    var bootEl = document.getElementById("production-storefront-boot");
    var BOOT = bootEl ? JSON.parse(bootEl.textContent || "{}") : {};
    var CHANNEL = BOOT.activeChannel || { slug: "us-retail", name: "Storefront", currencyCode: "USD", taxInclusionMode: "TAX_EXCLUSIVE" };
    var STRIPE_KEY = BOOT.stripePublishableKey || null;
    var INITIAL_PROJECTIONS = Array.isArray(BOOT.initialProjections) ? BOOT.initialProjections : [];

    var STORAGE_KEYS = {
      cart: "super_prod_cart:" + CHANNEL.slug,
      session: "super_prod_customer_session"
    };

    var state = {
      cart: null,
      cartId: null,
      guestToken: null,
      sessionToken: null,
      customer: null,
      ordersPage: null,
      activeQuote: null,
      idempotencyKey: null,
      stripe: null,
      stripeElements: null,
      mountedClientSecret: null
    };

    function safeJsonParse(raw) {
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch (_err) {
        return null;
      }
    }

    function readStorage(key) {
      try {
        return window.localStorage ? safeJsonParse(window.localStorage.getItem(key)) : null;
      } catch (_err) {
        return null;
      }
    }

    function writeStorage(key, value) {
      try {
        if (!window.localStorage) return;
        if (value === null || value === undefined) {
          window.localStorage.removeItem(key);
        } else {
          window.localStorage.setItem(key, JSON.stringify(value));
        }
      } catch (_err) {
        // Ignore storage quota or restricted context errors
      }
    }

    function toBigIntSafe(raw) {
      if (typeof raw === "bigint") return raw;
      if (typeof raw === "number") return BigInt(Math.trunc(raw));
      if (typeof raw === "string") {
        var cleaned = raw.trim().replace(/n$/i, "");
        if (/^-?\\d+$/.test(cleaned)) return BigInt(cleaned);
      }
      return 0n;
    }

    function formatMinorBigInt(rawMinor, currencyCode) {
      var code = currencyCode || CHANNEL.currencyCode || "USD";
      var val = toBigIntSafe(rawMinor);
      var decimals = code === "JPY" ? 0 : code === "KWD" ? 3 : 2;
      var sign = val < 0n ? "-" : "";
      var abs = val < 0n ? -val : val;
      var symbol = code === "EUR" ? "€" : code === "GBP" ? "£" : code === "JPY" ? "¥" : code === "USD" ? "$" : code + " ";
      if (decimals === 0) return sign + symbol + abs.toString();
      var div = 10n ** BigInt(decimals);
      var whole = abs / div;
      var frac = (abs % div).toString().padStart(decimals, "0");
      return sign + symbol + whole.toString() + "." + frac;
    }

    function newIdempotencyKey() {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return "chk_" + window.crypto.randomUUID();
      }
      return "chk_" + Date.now() + "_" + Math.random().toString(16).slice(2, 12);
    }

    function setBanner(elId, message, variant) {
      var el = document.getElementById(elId);
      if (!el) return;
      if (!message) {
        el.textContent = "";
        el.className = "status-banner hidden";
        return;
      }
      el.textContent = message;
      el.className = "status-banner " + (variant || "info");
    }

    async function rpcPost(path, payload, options) {
      var opts = options || {};
      var headers = { "content-type": "application/json" };
      if (opts.useAuth && state.sessionToken) {
        headers["authorization"] = "Bearer " + state.sessionToken;
      }
      if (opts.guestToken) {
        headers["x-super-guest-token"] = opts.guestToken;
      }
      var res = await fetch(path, {
        method: "POST",
        headers: headers,
        body: JSON.stringify(payload || {})
      });
      var data = await res.json().catch(function () {
        return { ok: false, error: "Invalid JSON response from server" };
      });
      if (!res.ok || data.ok === false) {
        var err = new Error(data.error || ("Request failed with status " + res.status));
        err.status = res.status;
        err.payload = data;
        throw err;
      }
      return data.data;
    }

    function persistCartState(cart) {
      state.cart = cart || null;
      state.cartId = cart && cart.cartId ? cart.cartId : null;
      if (cart && cart.customerId) {
        state.guestToken = null;
      } else if (cart && cart.guestToken) {
        state.guestToken = cart.guestToken;
      }
      if (state.cartId) {
        writeStorage(STORAGE_KEYS.cart, {
          cartId: state.cartId,
          guestToken: state.guestToken || null
        });
      } else {
        writeStorage(STORAGE_KEYS.cart, null);
      }
    }

    function persistSessionState(sessionToken, customer) {
      state.sessionToken = sessionToken || null;
      state.customer = customer || null;
      if (state.sessionToken && state.customer) {
        writeStorage(STORAGE_KEYS.session, {
          sessionToken: state.sessionToken,
          customer: state.customer
        });
      } else {
        writeStorage(STORAGE_KEYS.session, null);
      }
    }

    function invalidateQuoteOnCartChange() {
      state.activeQuote = null;
      state.idempotencyKey = newIdempotencyKey();
      state.mountedClientSecret = null;
      state.stripeElements = null;
      var quoteBox = document.getElementById("checkout-quote-box");
      var stripeWrap = document.getElementById("stripe-element-wrapper");
      if (quoteBox) quoteBox.classList.add("hidden");
      if (stripeWrap) stripeWrap.classList.add("hidden");
    }

    async function ensureActiveCart() {
      if (state.cart && state.cart.status === "ACTIVE" && state.cartId) {
        if (state.sessionToken && state.cart.customerId) return state.cart;
        if (!state.sessionToken && state.guestToken && !state.cart.customerId) return state.cart;
      }

      var basePayload = {
        channelSlug: CHANNEL.slug,
        currencyCode: CHANNEL.currencyCode,
        taxMode: CHANNEL.taxInclusionMode
      };

      if (state.cartId) {
        try {
          var existing = await rpcPost("/rpc/carts.createOrGet", {
            cartId: state.cartId,
            channelSlug: CHANNEL.slug,
            currencyCode: CHANNEL.currencyCode,
            taxMode: CHANNEL.taxInclusionMode
          }, {
            useAuth: Boolean(state.sessionToken),
            guestToken: !state.sessionToken ? state.guestToken : null
          });
          persistCartState(existing);
          renderCartDrawer();
          return existing;
        } catch (err) {
          if (err && (err.status === 404 || err.status === 401)) {
            state.cartId = null;
            state.guestToken = null;
            writeStorage(STORAGE_KEYS.cart, null);
          } else {
            throw err;
          }
        }
      }

      var created = await rpcPost("/rpc/carts.createOrGet", basePayload, {
        useAuth: Boolean(state.sessionToken)
      });
      persistCartState(created);
      renderCartDrawer();
      return created;
    }

    var HIDDEN_ATTRS = {
      saleor_variant_id: true,
      saleor_product_id: true,
      source_container: true,
      variant_id: true,
      product_id: true,
      external_id: true,
      sync_id: true,
      pim_export_id: true
    };
    function formatChipValues(values) {
      var list = Array.isArray(values) ? values.map(String).filter(Boolean) : [String(values)];
      if (list.length <= 2) return list.join(", ");
      return list.slice(0, 2).join(", ") + " +" + (list.length - 2);
    }
    function resolveSubtotalMinor(pricing) {
      if (!pricing) return "0";
      if (pricing.subtotalNetAmount !== undefined && pricing.subtotalNetAmount !== null) {
        return pricing.subtotalNetAmount;
      }
      if (pricing.merchandiseGrossAmount !== undefined && pricing.merchandiseGrossAmount !== null) {
        return pricing.merchandiseGrossAmount;
      }
      var totalNet = toBigIntSafe(pricing.totalNetAmount || "0");
      var shipNet = toBigIntSafe(pricing.shippingNetAmount || "0");
      return (totalNet >= shipNet ? totalNet - shipNet : totalNet).toString();
    }
    function resolveDiscountMinor(pricing) {
      if (!pricing) return "0";
      if (pricing.totalDiscountAmount !== undefined && pricing.totalDiscountAmount !== null) {
        return pricing.totalDiscountAmount;
      }
      var disc = toBigIntSafe(pricing.shippingDiscountAmount || "0");
      var lines = Array.isArray(pricing.lines) ? pricing.lines : [];
      for (var i = 0; i < lines.length; i++) {
        disc += toBigIntSafe(lines[i].lineDiscountAmount || "0");
        disc += toBigIntSafe(lines[i].allocatedOrderDiscountAmount || "0");
      }
      return disc.toString();
    }

    var catalogById = {};
    INITIAL_PROJECTIONS.forEach(function (p) { catalogById[p.productId] = p; });

    function renderCatalogCards(projections) {
      projections.forEach(function (p) { if (p && p.productId) catalogById[p.productId] = p; });
      var grid = document.getElementById("catalog-products-grid");
      if (!grid) return;
      if (!projections || projections.length === 0) {
        grid.innerHTML = '<div class="surface-card"><p class="muted-note">No published products matched your search.</p></div>';
        return;
      }

      grid.innerHTML = projections.map(function (p) {
        var variants = Array.isArray(p.variantsSnapshot) && p.variantsSnapshot.length > 0
          ? p.variantsSnapshot
          : [{
              variantId: p.productId,
              sku: String(p.productSlug || "").toUpperCase(),
              name: "Standard Edition",
              effectivePrice: p.minEffectivePrice,
              availableQuantity: p.totalAvailableQty,
              isInStock: p.isInStock,
              attributes: {}
            }];
        var first = variants[0];
        var inStock = Boolean(first.isInStock) && Number(first.availableQuantity) > 0;
        var badgeHtml = inStock
          ? '<span class="badge-pill badge-green" data-stock-badge>In Stock (' + Number(first.availableQuantity) + ")</span>"
          : '<span class="badge-pill badge-warn" data-stock-badge>Out of Stock</span>';

        var attrsHtml = Object.entries(p.mergedAttributes || {})
          .filter(function (entry) { return !HIDDEN_ATTRS[String(entry[0]).toLowerCase()]; })
          .slice(0, 4)
          .map(function (entry) {
            return '<span class="attr-chip mono-meta">' + escapeHtml(entry[0]) + ": " + escapeHtml(formatChipValues(entry[1] || [])) + "</span>";
          }).join("");

        var optionsHtml = variants.map(function (v) {
          var vInStock = Boolean(v.isInStock) && Number(v.availableQuantity) > 0;
          var label = v.name + " (" + v.sku + ") | " + formatMinorBigInt(v.effectivePrice, p.currencyCode) + " | " + (vInStock ? (v.availableQuantity + " avail") : "Out of stock");
          return '<option value="' + escapeHtml(v.variantId) + '" data-sku="' + escapeHtml(v.sku) + '" data-variant-name="' + escapeHtml(v.name) + '" data-price-minor="' + escapeHtml(toBigIntSafe(v.effectivePrice).toString()) + '" data-available-qty="' + Number(v.availableQuantity) + '" data-in-stock="' + (v.isInStock ? "true" : "false") + '">' + escapeHtml(label) + "</option>";
        }).join("");

        var selectId = "variant-select-" + escapeHtml(p.productId);
        return '<article class="product-tile" data-product-card data-product-id="' + escapeHtml(p.productId) + '" data-product-slug="' + escapeHtml(p.productSlug) + '" data-currency="' + escapeHtml(p.currencyCode) + '">' +
          '<div class="product-tile-head">' +
            '<div>' +
              '<h3 class="product-title"><a href="/products/' + encodeURIComponent(p.productSlug) + '?channel=' + encodeURIComponent(p.channelSlug || CHANNEL.slug) + '" style="color: inherit; text-decoration: none;">' + escapeHtml(p.productName) + "</a></h3>" +
              '<p class="product-sku" data-variant-sku>SKU: ' + escapeHtml(first.sku) + "</p>" +
            "</div>" +
            '<span class="product-price" data-variant-price>' + escapeHtml(formatMinorBigInt(first.effectivePrice, p.currencyCode)) + "</span>" +
          "</div>" +
          '<div class="row-between">' +
            badgeHtml +
            '<span class="mono-meta muted-note">' + escapeHtml(p.currencyCode) + "</span>" +
          "</div>" +
          (attrsHtml ? '<div class="attr-row">' + attrsHtml + "</div>" : "") +
          "<div>" +
            '<label class="field-label" for="' + selectId + '">Variant Selection</label>' +
            '<select id="' + selectId + '" class="field-select" data-variant-select>' + optionsHtml + "</select>" +
          "</div>" +
          '<div class="card-actions">' +
            '<button type="button" class="btn-primary btn-press" data-add-to-cart data-product-title="' + escapeHtml(p.productName) + '"' + (inStock ? "" : " disabled") + ">Add to Cart</button>" +
            '<button type="button" class="btn-secondary btn-press" data-open-pdp="' + escapeHtml(p.productId) + '">Details</button>' +
          "</div>" +
        "</article>";
      }).join("");
    }

    function openCartDrawer() {
      var drawer = document.getElementById("cart-drawer");
      var backdrop = document.getElementById("cart-backdrop");
      var toggle = document.getElementById("open-cart-drawer-btn");
      if (drawer) drawer.classList.add("open");
      if (backdrop) backdrop.classList.add("open");
      if (toggle) toggle.setAttribute("aria-expanded", "true");
    }

    function closeCartDrawer() {
      var drawer = document.getElementById("cart-drawer");
      var backdrop = document.getElementById("cart-backdrop");
      var toggle = document.getElementById("open-cart-drawer-btn");
      if (drawer) drawer.classList.remove("open");
      if (backdrop) backdrop.classList.remove("open");
      if (toggle) toggle.setAttribute("aria-expanded", "false");
    }

    function renderCartDrawer() {
      var cart = state.cart;
      var countEl = document.getElementById("nav-cart-count");
      var metaEl = document.getElementById("cart-meta-label");
      var linesEl = document.getElementById("cart-lines-list");
      var subEl = document.getElementById("cart-subtotal-val");
      var discEl = document.getElementById("cart-discount-val");
      var taxEl = document.getElementById("cart-tax-val");
      var totalEl = document.getElementById("cart-total-val");
      var voucherInput = document.getElementById("voucher-code-input");

      var lines = cart && Array.isArray(cart.lines) ? cart.lines : [];
      var totalQty = lines.reduce(function (sum, line) { return sum + Number(line.quantity || 0); }, 0);
      if (countEl) countEl.textContent = String(totalQty);

      if (!cart || !cart.cartId) {
        if (metaEl) metaEl.textContent = "Not initialized";
        if (linesEl) linesEl.innerHTML = '<p class="muted-note">Your cart is empty. Add a product variant to begin.</p>';
        if (subEl) subEl.textContent = formatMinorBigInt(0, CHANNEL.currencyCode);
        if (discEl) discEl.textContent = formatMinorBigInt(0, CHANNEL.currencyCode);
        if (taxEl) taxEl.textContent = formatMinorBigInt(0, CHANNEL.currencyCode);
        if (totalEl) totalEl.textContent = formatMinorBigInt(0, CHANNEL.currencyCode);
        return;
      }

      if (metaEl) {
        metaEl.textContent = (cart.customerId ? "Member Cart: " : "Guest Cart: ") + cart.cartId;
      }
      if (voucherInput && cart.voucherCode && !voucherInput.value) {
        voucherInput.value = cart.voucherCode;
      }

      if (lines.length === 0) {
        if (linesEl) linesEl.innerHTML = '<p class="muted-note">Your cart is empty. Add a product variant to begin.</p>';
      } else if (linesEl) {
        linesEl.innerHTML = lines.map(function (line) {
          var linePricing = cart.pricing && Array.isArray(cart.pricing.lines)
            ? cart.pricing.lines.find(function (pl) { return pl.variantId === line.variantId || pl.lineId === line.lineId; })
            : null;
          var lineGross = linePricing && linePricing.grossAmount !== undefined
            ? linePricing.grossAmount
            : (toBigIntSafe(line.baseUnitPrice) * BigInt(line.quantity || 1)).toString();
          return '<div class="cart-line-item" data-cart-variant="' + escapeHtml(line.variantId) + '">' +
            '<div class="row-between">' +
              '<strong style="font-size: 0.86rem;">' + escapeHtml(line.title) + "</strong>" +
              '<span class="mono-meta" style="font-weight: 700;">' + escapeHtml(formatMinorBigInt(lineGross, cart.currencyCode)) + "</span>" +
            "</div>" +
            '<div class="row-between muted-note">' +
              '<span class="mono-meta">SKU: ' + escapeHtml(line.sku) + " | " + escapeHtml(formatMinorBigInt(line.baseUnitPrice, cart.currencyCode)) + " ea</span>" +
              '<div class="qty-controls">' +
                '<button type="button" class="qty-btn" data-cart-dec="' + escapeHtml(line.variantId) + '" aria-label="Decrease quantity">-</button>' +
                '<span class="mono-meta" style="min-width: 22px; text-align: center;">' + Number(line.quantity) + "</span>" +
                '<button type="button" class="qty-btn" data-cart-inc="' + escapeHtml(line.variantId) + '" aria-label="Increase quantity">+</button>' +
                '<button type="button" class="btn-secondary" style="padding: 3px 8px; font-size: 0.72rem;" data-cart-rem="' + escapeHtml(line.variantId) + '">Remove</button>' +
              "</div>" +
            "</div>" +
          "</div>";
        }).join("");
      }

      var pricing = cart.pricing || {};
      var subVal = resolveSubtotalMinor(pricing);
      var discVal = resolveDiscountMinor(pricing);
      var taxVal = pricing.totalTaxAmount || "0";
      var totalVal = pricing.totalGrossAmount || "0";

      if (subEl) subEl.textContent = formatMinorBigInt(subVal, cart.currencyCode);
      if (discEl) discEl.textContent = formatMinorBigInt(discVal, cart.currencyCode);
      if (taxEl) taxEl.textContent = formatMinorBigInt(taxVal, cart.currencyCode);
      if (totalEl) totalEl.textContent = formatMinorBigInt(totalVal, cart.currencyCode);
    }

    async function upsertCartQuantity(lineSpec, nextQty) {
      var cart = await ensureActiveCart();
      var updated = await rpcPost("/rpc/carts.upsertLine", {
        cartId: cart.cartId,
        variantId: lineSpec.variantId,
        sku: lineSpec.sku,
        title: lineSpec.title,
        quantity: nextQty,
        baseUnitPrice: toBigIntSafe(lineSpec.baseUnitPrice).toString(),
        taxRateBps: Number(lineSpec.taxRateBps || 0)
      }, {
        useAuth: Boolean(state.sessionToken),
        guestToken: !state.sessionToken ? state.guestToken : null
      });
      persistCartState(updated);
      invalidateQuoteOnCartChange();
      renderCartDrawer();
      return updated;
    }

    function renderAuthPanel() {
      var tabs = document.getElementById("auth-mode-tabs");
      var loginForm = document.getElementById("customer-login-form");
      var regForm = document.getElementById("customer-register-form");
      var signedInView = document.getElementById("customer-signed-in-view");
      var navBadge = document.getElementById("nav-customer-badge");
      var nameEl = document.getElementById("signed-in-name");
      var emailEl = document.getElementById("signed-in-email");

      var signedIn = Boolean(state.sessionToken && state.customer);
      if (tabs) tabs.classList.toggle("hidden", signedIn);
      if (signedInView) signedInView.classList.toggle("hidden", !signedIn);
      if (signedIn) {
        if (loginForm) loginForm.classList.add("hidden");
        if (regForm) regForm.classList.add("hidden");
        if (nameEl) nameEl.textContent = state.customer.fullName || state.customer.email;
        if (emailEl) emailEl.textContent = state.customer.email;
        if (navBadge) {
          navBadge.textContent = state.customer.fullName || state.customer.email;
          navBadge.classList.remove("hidden");
        }
      } else {
        var activeTab = document.querySelector("[data-auth-tab].active");
        var mode = activeTab ? activeTab.getAttribute("data-auth-tab") : "login";
        if (loginForm) loginForm.classList.toggle("hidden", mode !== "login");
        if (regForm) regForm.classList.toggle("hidden", mode !== "register");
        if (navBadge) {
          navBadge.textContent = "";
          navBadge.classList.add("hidden");
        }
      }
    }

    function renderOrdersList(page) {
      state.ordersPage = page || null;
      var listEl = document.getElementById("customer-orders-list");
      var pagEl = document.getElementById("customer-orders-pagination");
      var prevBtn = document.getElementById("orders-prev-btn");
      var nextBtn = document.getElementById("orders-next-btn");
      if (!listEl) return;

      var items = page && Array.isArray(page.items) ? page.items : [];
      if (items.length === 0) {
        listEl.innerHTML = '<p class="muted-note">No orders placed under this customer account yet.</p>';
        if (pagEl) pagEl.classList.add("hidden");
        return;
      }

      listEl.innerHTML = items.map(function (entry) {
        var order = entry && entry.order ? entry.order : entry;
        var fulfillmentStatus = (entry && entry.fulfillmentStatus) || order.fulfillmentStatus || "UNFULFILLED";
        var gross = order.pricing && order.pricing.totalGrossAmount !== undefined
          ? order.pricing.totalGrossAmount
          : order.paymentCapturedAmount || "0";
        var lineCount = order.pricing && Array.isArray(order.pricing.lines) ? order.pricing.lines.length : 0;
        return '<div class="order-card">' +
          '<div class="row-between">' +
            '<strong class="mono-meta">' + escapeHtml(order.orderId) + "</strong>" +
            '<span class="mono-meta" style="font-weight: 700;">' + escapeHtml(formatMinorBigInt(gross, order.currencyCode)) + "</span>" +
          "</div>" +
          '<div class="row-between muted-note">' +
            '<span>' + escapeHtml(order.paymentStatus) + " / " + escapeHtml(fulfillmentStatus) + "</span>" +
            '<span>' + lineCount + " item(s)</span>" +
          "</div>" +
          '<div class="row-between">' +
            '<div class="muted-note mono-meta">' + escapeHtml(order.createdAt) + "</div>" +
            '<button type="button" class="btn-secondary btn-press" style="padding: 4px 8px; font-size: 0.72rem;" data-open-order="' + escapeHtml(order.orderId) + '">View Details</button>' +
          "</div>" +
        "</div>";
      }).join("");

      if (pagEl && prevBtn && nextBtn) {
        var showPag = Boolean(page.hasPrev || page.hasMore);
        pagEl.classList.toggle("hidden", !showPag);
        prevBtn.disabled = !page.hasPrev;
        nextBtn.disabled = !page.hasMore;
      }
    }

    async function loadCustomerOrders(cursor, direction) {
      if (!state.sessionToken) return;
      var payload = { limit: 5 };
      if (cursor) {
        payload.cursor = cursor;
        payload.direction = direction || "next";
      }
      var page = await rpcPost("/rpc/customers.listOrders", payload, { useAuth: true });
      renderOrdersList(page);
    }

    function renderAddressesList(addresses) {
      var listEl = document.getElementById("customer-addresses-list");
      if (!listEl) return;
      var items = Array.isArray(addresses) ? addresses : [];
      state.addresses = items;
      if (items.length === 0) {
        listEl.innerHTML = '<p class="muted-note">No saved addresses yet.</p>';
        return;
      }
      listEl.innerHTML = items.map(function (addr) {
        return '<div class="address-card">' +
          '<div class="row-between">' +
            '<strong>' + escapeHtml(addr.label || "Address") + "</strong>" +
            (addr.isDefaultShipping ? '<span class="badge-pill badge-green">Default</span>' : "") +
          "</div>" +
          '<div>' + escapeHtml(addr.recipientName) + "</div>" +
          '<div class="muted-note">' + escapeHtml(addr.line1) + (addr.line2 ? ", " + escapeHtml(addr.line2) : "") + "</div>" +
          '<div class="muted-note">' + escapeHtml(addr.city) + ", " + escapeHtml(addr.postalCode) + " " + escapeHtml(addr.countryCode) + "</div>" +
          '<div style="margin-top: 4px;">' +
            '<button type="button" class="btn-secondary btn-press" style="padding: 3px 8px; font-size: 0.72rem;" data-edit-address="' + escapeHtml(addr.addressId) + '">Edit</button>' +
          "</div>" +
        "</div>";
      }).join("");
    }

    async function loadCustomerAddresses() {
      if (!state.sessionToken) return;
      var addresses = await rpcPost("/rpc/customers.listAddresses", {}, { useAuth: true });
      renderAddressesList(addresses);
    }

    function openPdpModal(productId) {
      var prod = catalogById[productId];
      var modal = document.getElementById("pdp-detail-modal");
      if (!prod || !modal) return;
      document.getElementById("pdp-modal-title").textContent = prod.productName || prod.productSlug;
      document.getElementById("pdp-modal-slug").textContent = "Slug: " + prod.productSlug + " | Channel: " + prod.channelSlug;
      var attrsEl = document.getElementById("pdp-modal-attrs");
      var attrs = prod.mergedAttributes || {};
      attrsEl.innerHTML = Object.keys(attrs)
        .filter(function (key) { return !HIDDEN_ATTRS[String(key).toLowerCase()]; })
        .map(function (key) {
          return '<span class="attr-chip mono-meta">' + escapeHtml(key) + ": " + escapeHtml(formatChipValues(attrs[key])) + "</span>";
        }).join("");
      var variants = Array.isArray(prod.variantsSnapshot) ? prod.variantsSnapshot : [];
      var variantsEl = document.getElementById("pdp-modal-variants");
      if (variants.length === 0) {
        variantsEl.innerHTML = '<p class="muted-note">No published variants available.</p>';
      } else {
        var rows = variants.map(function (v) {
          var canBuy = Boolean(v.isInStock && Number(v.availableQuantity) > 0);
          var compareHtml = v.compareAtAmount !== undefined
            ? ' <span class="muted-note" style="text-decoration: line-through;">' + escapeHtml(formatMinorBigInt(v.compareAtAmount, prod.currencyCode)) + "</span>"
            : "";
          return "<tr>" +
            '<td class="mono-meta">' + escapeHtml(v.sku) + "</td>" +
            "<td>" + escapeHtml(v.name) + "</td>" +
            '<td class="mono-meta">' + escapeHtml(formatMinorBigInt(v.effectivePrice, prod.currencyCode)) + compareHtml + "</td>" +
            '<td>' + (canBuy ? '<span class="badge-pill badge-green">' + Number(v.availableQuantity) + " avail</span>" : '<span class="badge-pill badge-warn">Out of stock</span>') + "</td>" +
            '<td><button type="button" class="btn-primary btn-press" style="padding: 5px 10px; font-size: 0.74rem;" data-pdp-add-variant="' + escapeHtml(v.variantId) + '" data-pdp-sku="' + escapeHtml(v.sku) + '" data-pdp-price="' + escapeHtml(toBigIntSafe(v.effectivePrice).toString()) + '" data-pdp-title="' + escapeHtml((prod.productName || "") + " - " + (v.name || "")) + '"' + (canBuy ? "" : " disabled") + ">Add</button></td>" +
          "</tr>";
        }).join("");
        variantsEl.innerHTML = '<table class="variant-matrix"><thead><tr><th>SKU</th><th>Variant</th><th>Price</th><th>Stock</th><th></th></tr></thead><tbody>' + rows + "</tbody></table>";
      }
      modal.classList.remove("hidden");
    }

    async function openOrderDetailModal(orderId) {
      var modal = document.getElementById("order-detail-modal");
      var bodyEl = document.getElementById("order-modal-body");
      var metaEl = document.getElementById("order-modal-meta");
      if (!modal || !bodyEl || !metaEl || !state.sessionToken) return;
      document.getElementById("order-modal-title").textContent = "Order " + orderId;
      metaEl.textContent = "Loading order details...";
      bodyEl.innerHTML = '<p class="muted-note">Fetching server-authoritative order snapshot...</p>';
      modal.classList.remove("hidden");
      try {
        var found = await rpcPost("/rpc/customers.getOrder", { orderId: orderId }, { useAuth: true });
        var allRequests = await rpcPost("/rpc/customers.listRmaRequests", {}, { useAuth: true }).catch(function () { return []; });
        var orderRequests = Array.isArray(allRequests)
          ? allRequests.filter(function (req) { return req.orderId === orderId; })
          : [];
        var order = found && found.order ? found.order : found;
        var pricing = order.pricing || {};
        var currency = order.currencyCode || pricing.currencyCode || CHANNEL.currencyCode;
        var returnsList = Array.isArray(found && found.returns) ? found.returns : [];
        metaEl.textContent = order.paymentStatus + " / " + (found.fulfillmentStatus || order.fulfillmentStatus || "UNFULFILLED") + " | " + order.createdAt;
        var linesHtml = (Array.isArray(pricing.lines) ? pricing.lines : []).map(function (line) {
          return "<tr>" +
            '<td class="mono-meta">' + escapeHtml(line.variantId) + "</td>" +
            '<td class="mono-meta">' + Number(line.quantity) + "</td>" +
            '<td class="mono-meta">' + escapeHtml(formatMinorBigInt(line.totalGrossAmount || line.totalNetAmount || "0", currency)) + "</td>" +
          "</tr>";
        }).join("");
        var shipmentsHtml = (Array.isArray(order.shipments) ? order.shipments : []).map(function (s) {
          return '<div class="row-between muted-note"><span class="mono-meta">' + escapeHtml(s.warehouseId) + " / " + escapeHtml(s.variantId) + '</span><span class="mono-meta">qty ' + Number(s.quantity) + "</span></div>";
        }).join("");
        var returnsHtml = returnsList.length > 0
          ? returnsList.map(function (ret) {
              return '<div class="row-between muted-note"><span class="mono-meta">' + escapeHtml(ret.returnId || ret.id || "RMA") + " (" + escapeHtml(ret.status || "PROCESSED") + ')</span><span class="mono-meta">' + escapeHtml(formatMinorBigInt(ret.totalRefundGrossAmount || ret.refundAmount || "0", currency)) + "</span></div>";
            }).join("")
          : '<p class="muted-note">No returns recorded for this order.</p>';
        var requestsHtml = orderRequests.length > 0
          ? orderRequests.map(function (req) {
              return '<div class="row-between muted-note"><span class="mono-meta">' + escapeHtml(req.requestId) + " (" + escapeHtml(req.requestType) + ' / ' + escapeHtml(req.status) + ')</span><span>' + escapeHtml(req.reason) + "</span></div>";
            }).join("")
          : '<p class="muted-note">No open self-service requests for this order.</p>';
        var pricingLines = Array.isArray(pricing.lines) ? pricing.lines : [];
        var lineOptionsHtml = pricingLines.map(function (line) {
          var lid = line.lineId || line.variantId;
          var qty = Math.max(1, Number(line.quantity || 1));
          return '<option value="' + escapeHtml(lid) + '" data-max-qty="' + qty + '">' +
            escapeHtml(line.variantId) + " (max " + qty + ")</option>";
        }).join("");
        var defaultMaxQty = pricingLines[0] ? Math.max(1, Number(pricingLines[0].quantity || 1)) : 1;
        bodyEl.innerHTML =
          '<div class="quote-box">' +
            '<div class="row-between"><span>Subtotal</span><span class="mono-meta">' + escapeHtml(formatMinorBigInt(resolveSubtotalMinor(pricing), currency)) + "</span></div>" +
            '<div class="row-between"><span>Discounts</span><span class="mono-meta">' + escapeHtml(formatMinorBigInt(resolveDiscountMinor(pricing), currency)) + "</span></div>" +
            '<div class="row-between"><span>Tax</span><span class="mono-meta">' + escapeHtml(formatMinorBigInt(pricing.totalTaxAmount || "0", currency)) + "</span></div>" +
            '<div class="row-between"><span>Shipping</span><span class="mono-meta">' + escapeHtml(formatMinorBigInt(pricing.shippingGrossAmount || pricing.shippingNetAmount || "0", currency)) + "</span></div>" +
            '<div class="row-between" style="font-weight:700;"><span>Total Captured</span><span class="mono-meta">' + escapeHtml(formatMinorBigInt(order.paymentCapturedAmount || pricing.totalGrossAmount || "0", currency)) + "</span></div>" +
          "</div>" +
          '<div><h3 class="panel-title" style="font-size:0.86rem; margin-bottom:6px;">Line Items</h3>' +
            '<table class="variant-matrix"><thead><tr><th>SKU / Variant</th><th>Qty</th><th>Total</th></tr></thead><tbody>' + (linesHtml || '<tr><td colspan="3" class="muted-note">No line items.</td></tr>') + "</tbody></table>" +
          "</div>" +
          '<div><h3 class="panel-title" style="font-size:0.86rem; margin-bottom:6px;">Warehouse Allocation Splits</h3>' + (shipmentsHtml || '<p class="muted-note">Pending allocation details.</p>') + "</div>" +
          '<div><h3 class="panel-title" style="font-size:0.86rem; margin-bottom:6px;">Returns &amp; Refunds (RMA)</h3>' + returnsHtml + "</div>" +
          '<div><h3 class="panel-title" style="font-size:0.86rem; margin-bottom:6px;">Self-Service Requests</h3>' + requestsHtml +
            '<form id="order-rma-request-form" class="stack-sm" style="margin-top:8px;" data-order-id="' + escapeHtml(orderId) + '">' +
              '<div class="two-col-form">' +
                '<div><label class="field-label" for="rma-req-type">Request Type</label>' +
                  '<select id="rma-req-type" class="field-select"><option value="RETURN">Return Item</option><option value="CANCEL">Cancel Order</option></select></div>' +
                '<div><label class="field-label" for="rma-req-qty">Quantity</label>' +
                  '<input id="rma-req-qty" class="field-input" type="number" min="1" max="' + defaultMaxQty + '" value="1" /></div>' +
                '<div class="address-grid-span-2" id="rma-req-line-wrap"><label class="field-label" for="rma-req-line">Order Line</label>' +
                  '<select id="rma-req-line" class="field-select">' + (lineOptionsHtml || '<option value="">No lines available</option>') + '</select></div>' +
              '</div>' +
              '<div><label class="field-label" for="rma-req-reason">Reason</label>' +
                '<input id="rma-req-reason" class="field-input" type="text" placeholder="Describe reason for cancellation or return..." required /></div>' +
              '<button type="submit" class="btn-secondary btn-press">Submit Request</button>' +
              '<div id="rma-req-status" class="muted-note" aria-live="polite"></div>' +
            '</form>' +
          "</div>";
        var rmaForm = document.getElementById("order-rma-request-form");
        var rmaTypeSelect = document.getElementById("rma-req-type");
        var rmaLineSelect = document.getElementById("rma-req-line");
        var rmaLineWrap = document.getElementById("rma-req-line-wrap");
        var rmaQtyInput = document.getElementById("rma-req-qty");
        function syncRmaLineBounds() {
          var isReturn = !rmaTypeSelect || rmaTypeSelect.value === "RETURN";
          if (rmaLineWrap) rmaLineWrap.classList.toggle("hidden", !isReturn);
          if (rmaQtyInput) {
            rmaQtyInput.disabled = !isReturn;
            if (isReturn && rmaLineSelect && rmaLineSelect.options[rmaLineSelect.selectedIndex]) {
              var maxQ = Number(rmaLineSelect.options[rmaLineSelect.selectedIndex].getAttribute("data-max-qty") || "1");
              rmaQtyInput.max = String(maxQ);
              if (Number(rmaQtyInput.value || "1") > maxQ) rmaQtyInput.value = String(maxQ);
            }
          }
        }
        if (rmaTypeSelect) rmaTypeSelect.addEventListener("change", syncRmaLineBounds);
        if (rmaLineSelect) rmaLineSelect.addEventListener("change", syncRmaLineBounds);
        syncRmaLineBounds();
        if (rmaForm) {
          rmaForm.addEventListener("submit", async function (e) {
            e.preventDefault();
            var reqStatus = document.getElementById("rma-req-status");
            var reqType = rmaTypeSelect ? rmaTypeSelect.value : "RETURN";
            var qtyVal = Number(rmaQtyInput ? rmaQtyInput.value : "1");
            var reasonVal = document.getElementById("rma-req-reason").value.trim();
            var lineIdVal = rmaLineSelect ? rmaLineSelect.value : "";
            try {
              var reqPayload = {
                orderId: orderId,
                requestType: reqType,
                reason: reasonVal
              };
              if (reqType === "RETURN") {
                if (!lineIdVal) throw new Error("Select a valid order line to return.");
                var opt = rmaLineSelect.options[rmaLineSelect.selectedIndex];
                var maxQty = opt ? Number(opt.getAttribute("data-max-qty") || "1") : 1;
                if (!Number.isInteger(qtyVal) || qtyVal < 1 || qtyVal > maxQty) {
                  throw new Error("Return quantity must be between 1 and " + maxQty + ".");
                }
                reqPayload.lines = [{ lineId: lineIdVal, quantity: qtyVal, condition: "RESELLABLE" }];
              }
              await rpcPost("/rpc/customers.requestRma", reqPayload, { useAuth: true });
              if (reqStatus) reqStatus.textContent = "Request submitted successfully.";
              await openOrderDetailModal(orderId);
            } catch (err) {
              if (reqStatus) reqStatus.textContent = err.message || "Could not submit request.";
            }
          });
        }
      } catch (err) {
        metaEl.textContent = "Error";
        bodyEl.innerHTML = '<div class="status-banner error">' + escapeHtml(err.message || "Could not load order details") + "</div>";
      }
    }

    function renderQuotePanel(quote) {
      state.activeQuote = quote;
      var box = document.getElementById("checkout-quote-box");
      var wrap = document.getElementById("stripe-element-wrapper");
      if (!box || !wrap || !quote) return;

      var pricing = quote.pricing || {};
      var currency = quote.currencyCode || pricing.currencyCode || CHANNEL.currencyCode;
      document.getElementById("quote-currency-badge").textContent = currency;
      document.getElementById("quote-checkout-id").textContent = quote.checkoutId;
      document.getElementById("quote-intent-id").textContent = quote.paymentIntentId;
      document.getElementById("quote-subtotal").textContent = formatMinorBigInt(resolveSubtotalMinor(pricing), currency);
      document.getElementById("quote-discount").textContent = formatMinorBigInt(resolveDiscountMinor(pricing), currency);
      document.getElementById("quote-tax").textContent = formatMinorBigInt(pricing.totalTaxAmount || "0", currency);
      document.getElementById("quote-shipping").textContent = formatMinorBigInt(pricing.shippingGrossAmount || pricing.shippingNetAmount || "0", currency);
      document.getElementById("quote-total").textContent = formatMinorBigInt(quote.amount || pricing.totalGrossAmount || "0", currency);
      document.getElementById("quote-expires-at").textContent = quote.expiresAt || "";

      box.classList.remove("hidden");
      wrap.classList.remove("hidden");

      var stripeMount = document.getElementById("stripe-payment-element");
      var stripeStatus = document.getElementById("stripe-client-status");
      if (STRIPE_KEY && typeof window.Stripe === "function" && quote.clientSecret) {
        if (state.mountedClientSecret !== quote.clientSecret) {
          state.stripe = window.Stripe(STRIPE_KEY);
          state.stripeElements = state.stripe.elements({ clientSecret: quote.clientSecret });
          if (stripeMount) {
            stripeMount.innerHTML = "";
            var paymentElement = state.stripeElements.create("payment");
            paymentElement.mount(stripeMount);
          }
          state.mountedClientSecret = quote.clientSecret;
        }
        if (stripeStatus) {
          stripeStatus.textContent = "Stripe Payment Element ready. Enter payment details and confirm checkout.";
        }
      } else {
        if (stripeMount) {
          stripeMount.innerHTML = '<p class="muted-note">Stripe Payment Element unavailable (publishable key not configured on this view).</p>';
        }
        if (stripeStatus) {
          stripeStatus.textContent = "Client confirmation status: PaymentIntent prepared (" + quote.paymentIntentId + "). Complete once payment is authorized.";
        }
      }
    }

    // Event delegation for catalog variant selectors and Add to Cart
    document.addEventListener("change", function (event) {
      var target = event.target;
      if (!target || !target.matches("[data-variant-select]")) return;
      var card = target.closest("[data-product-card]");
      if (!card) return;
      var opt = target.options[target.selectedIndex];
      if (!opt) return;

      var currency = card.getAttribute("data-currency") || CHANNEL.currencyCode;
      var sku = opt.getAttribute("data-sku") || "";
      var priceMinor = opt.getAttribute("data-price-minor") || "0";
      var qty = Number(opt.getAttribute("data-available-qty") || "0");
      var inStock = opt.getAttribute("data-in-stock") === "true" && qty > 0;

      var skuEl = card.querySelector("[data-variant-sku]");
      var priceEl = card.querySelector("[data-variant-price]");
      var badgeEl = card.querySelector("[data-stock-badge]");
      var addBtn = card.querySelector("[data-add-to-cart]");

      if (skuEl) skuEl.textContent = "SKU: " + sku;
      if (priceEl) priceEl.textContent = formatMinorBigInt(priceMinor, currency);
      if (badgeEl) {
        badgeEl.textContent = inStock ? ("In Stock (" + qty + ")") : "Out of Stock";
        badgeEl.className = "badge-pill " + (inStock ? "badge-green" : "badge-warn");
      }
      if (addBtn) addBtn.disabled = !inStock;
    });

    document.addEventListener("click", async function (event) {
      var target = event.target;
      if (!target) return;

      var addBtn = target.closest("[data-add-to-cart]");
      if (addBtn) {
        var card = addBtn.closest("[data-product-card]");
        var select = card ? card.querySelector("[data-variant-select]") : null;
        var opt = select ? select.options[select.selectedIndex] : null;
        if (!opt) return;
        addBtn.disabled = true;
        setBanner("cart-status-banner", "", "info");
        try {
          var cart = await ensureActiveCart();
          var variantId = opt.value;
          var existingLine = (cart.lines || []).find(function (l) { return l.variantId === variantId; });
          var nextQty = (existingLine ? Number(existingLine.quantity) : 0) + 1;
          var title = addBtn.getAttribute("data-product-title") + " - " + (opt.getAttribute("data-variant-name") || "");
          await upsertCartQuantity({
            variantId: variantId,
            sku: opt.getAttribute("data-sku") || variantId,
            title: title,
            baseUnitPrice: opt.getAttribute("data-price-minor") || "0",
            taxRateBps: 0
          }, nextQty);
          openCartDrawer();
        } catch (err) {
          setBanner("cart-status-banner", err.message || "Failed to add item to cart", "error");
          openCartDrawer();
        } finally {
          addBtn.disabled = false;
        }
        return;
      }

      var decBtn = target.closest("[data-cart-dec]");
      var incBtn = target.closest("[data-cart-inc]");
      var remBtn = target.closest("[data-cart-rem]");
      if (decBtn || incBtn || remBtn) {
        var vid = (decBtn || incBtn || remBtn).getAttribute(decBtn ? "data-cart-dec" : incBtn ? "data-cart-inc" : "data-cart-rem");
        var currentLine = state.cart && Array.isArray(state.cart.lines)
          ? state.cart.lines.find(function (l) { return l.variantId === vid; })
          : null;
        if (!currentLine) return;
        var qty = remBtn ? 0 : (incBtn ? Number(currentLine.quantity) + 1 : Math.max(0, Number(currentLine.quantity) - 1));
        try {
          setBanner("cart-status-banner", "", "info");
          await upsertCartQuantity(currentLine, qty);
        } catch (err) {
          setBanner("cart-status-banner", err.message || "Could not update cart line", "error");
        }
        return;
      }

      var openPdpBtn = target.closest("[data-open-pdp]");
      if (openPdpBtn) {
        openPdpModal(openPdpBtn.getAttribute("data-open-pdp"));
        return;
      }

      var pdpAddBtn = target.closest("[data-pdp-add-variant]");
      if (pdpAddBtn) {
        pdpAddBtn.disabled = true;
        try {
          var pdpCart = await ensureActiveCart();
          var pdpVid = pdpAddBtn.getAttribute("data-pdp-add-variant");
          var pdpExisting = (pdpCart.lines || []).find(function (l) { return l.variantId === pdpVid; });
          var pdpNextQty = (pdpExisting ? Number(pdpExisting.quantity) : 0) + 1;
          await upsertCartQuantity({
            variantId: pdpVid,
            sku: pdpAddBtn.getAttribute("data-pdp-sku") || pdpVid,
            title: pdpAddBtn.getAttribute("data-pdp-title") || pdpVid,
            baseUnitPrice: pdpAddBtn.getAttribute("data-pdp-price") || "0",
            taxRateBps: 0
          }, pdpNextQty);
          var pdpModalEl = document.getElementById("pdp-detail-modal");
          if (pdpModalEl) pdpModalEl.classList.add("hidden");
          openCartDrawer();
        } catch (err) {
          setBanner("cart-status-banner", err.message || "Failed to add variant to cart", "error");
          openCartDrawer();
        } finally {
          pdpAddBtn.disabled = false;
        }
        return;
      }

      var openOrderBtn = target.closest("[data-open-order]");
      if (openOrderBtn) {
        openOrderDetailModal(openOrderBtn.getAttribute("data-open-order"));
        return;
      }

      var editAddrBtn = target.closest("[data-edit-address]");
      if (editAddrBtn) {
        var addrId = editAddrBtn.getAttribute("data-edit-address");
        var foundAddr = (state.addresses || []).find(function (a) { return a.addressId === addrId; });
        if (foundAddr) {
          document.getElementById("addr-id").value = foundAddr.addressId || "";
          document.getElementById("addr-label").value = foundAddr.label || "";
          document.getElementById("addr-recipient").value = foundAddr.recipientName || "";
          document.getElementById("addr-line1").value = foundAddr.line1 || "";
          document.getElementById("addr-line2").value = foundAddr.line2 || "";
          document.getElementById("addr-city").value = foundAddr.city || "";
          document.getElementById("addr-postal").value = foundAddr.postalCode || "";
          document.getElementById("addr-country").value = foundAddr.countryCode || "US";
          document.getElementById("addr-phone").value = foundAddr.phone || "";
          document.getElementById("addr-default").checked = Boolean(foundAddr.isDefaultShipping);
          document.getElementById("customer-address-form").classList.remove("hidden");
        }
        return;
      }

      var authTab = target.closest("[data-auth-tab]");
      if (authTab) {
        document.querySelectorAll("[data-auth-tab]").forEach(function (btn) {
          var active = btn === authTab;
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-selected", active ? "true" : "false");
        });
        renderAuthPanel();
      }
    });

    // Search & server-side pagination controls
    var searchForm = document.getElementById("catalog-search-form");
    var searchInput = document.getElementById("catalog-search-input");
    var inStockCheck = document.getElementById("catalog-in-stock-only");
    var maxPriceInput = document.getElementById("catalog-max-price");
    var pageSizeSelect = document.getElementById("catalog-page-size");
    var sortSelect = document.getElementById("catalog-sort-select");
    var clearSearchBtn = document.getElementById("catalog-search-clear");
    var paginationBar = document.getElementById("catalog-pagination");
    var prevPageBtn = document.getElementById("catalog-prev-page");
    var nextPageBtn = document.getElementById("catalog-next-page");
    var pageLabelEl = document.getElementById("catalog-page-label");
    var currentOffset = 0;

    function parseMajorToMinorString(raw, currencyCode) {
      var trimmed = String(raw || "").trim();
      if (!trimmed) return undefined;
      if (!/^\\d+(?:\\.\\d+)?$/.test(trimmed)) return undefined;
      var code = String(currencyCode || "USD").toUpperCase();
      var exp = code === "JPY" || code === "KRW" || code === "VND" ? 0 : (code === "KWD" || code === "BHD" || code === "OMR" ? 3 : 2);
      var parts = trimmed.split(".");
      var whole = parts[0] || "0";
      var frac = (parts[1] || "").slice(0, exp);
      while (frac.length < exp) frac += "0";
      return BigInt(whole + frac).toString();
    }

    function updatePaginationUi(totalCount, limit, offset) {
      if (!paginationBar || !prevPageBtn || !nextPageBtn || !pageLabelEl) return;
      var total = Number(totalCount || 0);
      var pageSize = Math.max(1, Number(limit || 24));
      var totalPages = Math.max(1, Math.ceil(total / pageSize));
      var currentPage = Math.floor(Math.max(0, offset) / pageSize) + 1;
      paginationBar.hidden = total <= pageSize;
      prevPageBtn.disabled = offset <= 0;
      nextPageBtn.disabled = offset + pageSize >= total;
      pageLabelEl.textContent = "Page " + currentPage + " of " + totalPages + " (" + total + " total)";
    }

    async function runHybridSearch(nextOffset) {
      var q = searchInput ? searchInput.value.trim() : "";
      var inStockOnly = Boolean(inStockCheck && inStockCheck.checked);
      var maxPriceAmount = maxPriceInput ? parseMajorToMinorString(maxPriceInput.value, CHANNEL.currencyCode) : undefined;
      var limit = pageSizeSelect ? Math.max(1, Number(pageSizeSelect.value) || 24) : 24;
      var sortBy = sortSelect ? sortSelect.value : "RELEVANCE";
      var offset = typeof nextOffset === "number" && nextOffset >= 0 ? nextOffset : 0;
      currentOffset = offset;
      var statusEl = document.getElementById("catalog-search-status");
      if (statusEl) {
        statusEl.className = "muted-note";
        statusEl.textContent = "Searching catalog...";
      }
      try {
        var report = await rpcPost("/rpc/catalog.multilingualSearch", {
          channelSlug: CHANNEL.slug,
          queryText: q || undefined,
          inStockOnly: inStockOnly,
          maxPriceAmount: maxPriceAmount,
          sortBy: sortBy,
          limit: limit,
          offset: offset
        });
        var hits = Array.isArray(report && report.hits) ? report.hits : [];
        var total = Number(report && report.totalCount !== undefined ? report.totalCount : hits.length);
        renderCatalogCards(hits.map(function (h) { return h.projection; }));
        updatePaginationUi(total, limit, offset);
        if (statusEl) {
          statusEl.className = "muted-note";
          statusEl.textContent = "Showing " + hits.length + " of " + total + " matching product(s) in " + Math.round(Number(report.latencyUs || 0)) + " us.";
        }
      } catch (err) {
        if (statusEl) {
          statusEl.className = "muted-note";
          statusEl.textContent = "Search failed: " + (err.message || "Unknown error");
        }
      }
    }

    if (searchForm) {
      searchForm.addEventListener("submit", function (e) {
        e.preventDefault();
        runHybridSearch(0);
      });
    }
    if (sortSelect) {
      sortSelect.addEventListener("change", function () {
        runHybridSearch(0);
      });
    }
    if (pageSizeSelect) {
      pageSizeSelect.addEventListener("change", function () {
        runHybridSearch(0);
      });
    }
    if (prevPageBtn) {
      prevPageBtn.addEventListener("click", function () {
        var limit = pageSizeSelect ? Math.max(1, Number(pageSizeSelect.value) || 24) : 24;
        runHybridSearch(Math.max(0, currentOffset - limit));
      });
    }
    if (nextPageBtn) {
      nextPageBtn.addEventListener("click", function () {
        var limit = pageSizeSelect ? Math.max(1, Number(pageSizeSelect.value) || 24) : 24;
        runHybridSearch(currentOffset + limit);
      });
    }
    if (clearSearchBtn) {
      clearSearchBtn.addEventListener("click", function () {
        if (searchInput) searchInput.value = "";
        if (inStockCheck) inStockCheck.checked = false;
        if (maxPriceInput) maxPriceInput.value = "";
        if (pageSizeSelect) pageSizeSelect.value = "24";
        if (sortSelect) sortSelect.value = "RELEVANCE";
        currentOffset = 0;
        renderCatalogCards(INITIAL_PROJECTIONS);
        if (paginationBar) paginationBar.hidden = true;
        var statusEl = document.getElementById("catalog-search-status");
        if (statusEl) {
          statusEl.className = "muted-note";
          statusEl.textContent = "Showing " + INITIAL_PROJECTIONS.length + " published products for " + CHANNEL.slug + ".";
        }
      });
    }

    // Modal close & Escape key handlers
    var pdpModal = document.getElementById("pdp-detail-modal");
    var closePdpBtn = document.getElementById("close-pdp-modal-btn");
    var orderModal = document.getElementById("order-detail-modal");
    var closeOrderBtn = document.getElementById("close-order-modal-btn");
    if (closePdpBtn && pdpModal) {
      closePdpBtn.addEventListener("click", function () { pdpModal.classList.add("hidden"); });
    }
    if (pdpModal) {
      pdpModal.addEventListener("click", function (e) { if (e.target === pdpModal) pdpModal.classList.add("hidden"); });
    }
    if (closeOrderBtn && orderModal) {
      closeOrderBtn.addEventListener("click", function () { orderModal.classList.add("hidden"); });
    }
    if (orderModal) {
      orderModal.addEventListener("click", function (e) { if (e.target === orderModal) orderModal.classList.add("hidden"); });
    }
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (pdpModal) pdpModal.classList.add("hidden");
        if (orderModal) orderModal.classList.add("hidden");
        closeCartDrawer();
      }
    });

    // Password reset toggle & submission
    var toggleResetBtn = document.getElementById("toggle-reset-form-btn");
    var resetPanel = document.getElementById("password-reset-panel");
    var resetReqForm = document.getElementById("password-reset-request-form");
    var resetConfirmForm = document.getElementById("password-reset-confirm-form");
    if (toggleResetBtn && resetPanel) {
      toggleResetBtn.addEventListener("click", function () {
        resetPanel.classList.toggle("hidden");
      });
    }
    if (resetReqForm) {
      resetReqForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        var emailVal = document.getElementById("reset-email").value.trim();
        try {
          await rpcPost("/rpc/customers.requestPasswordReset", { email: emailVal });
          setBanner("auth-status-banner", "If that account exists, a password reset instruction has been queued.", "info");
        } catch (err) {
          setBanner("auth-status-banner", err.message || "Could not request password reset", "error");
        }
      });
    }
    if (resetConfirmForm) {
      resetConfirmForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        var tokenVal = document.getElementById("reset-token").value.trim();
        var newPassVal = document.getElementById("reset-new-password").value;
        try {
          await rpcPost("/rpc/customers.confirmPasswordReset", { token: tokenVal, newPassword: newPassVal });
          setBanner("auth-status-banner", "Password updated. You can sign in now.", "success");
          if (resetPanel) resetPanel.classList.add("hidden");
        } catch (err) {
          setBanner("auth-status-banner", err.message || "Could not reset password", "error");
        }
      });
    }

    // Address book form handlers
    var toggleAddressBtn = document.getElementById("toggle-address-form-btn");
    var cancelAddressBtn = document.getElementById("cancel-address-form-btn");
    var addressForm = document.getElementById("customer-address-form");
    if (toggleAddressBtn && addressForm) {
      toggleAddressBtn.addEventListener("click", function () {
        document.getElementById("addr-id").value = "";
        addressForm.reset();
        document.getElementById("addr-country").value = CHANNEL.slug.indexOf("eu") === 0 ? "DE" : "US";
        document.getElementById("addr-default").checked = true;
        addressForm.classList.toggle("hidden");
      });
    }
    if (cancelAddressBtn && addressForm) {
      cancelAddressBtn.addEventListener("click", function () {
        addressForm.classList.add("hidden");
      });
    }
    if (addressForm) {
      addressForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        if (!state.sessionToken) return;
        setBanner("auth-status-banner", "", "info");
        var payload = {
          label: document.getElementById("addr-label").value.trim() || "Shipping",
          recipientName: document.getElementById("addr-recipient").value.trim(),
          line1: document.getElementById("addr-line1").value.trim(),
          line2: document.getElementById("addr-line2").value.trim() || undefined,
          city: document.getElementById("addr-city").value.trim(),
          postalCode: document.getElementById("addr-postal").value.trim(),
          countryCode: document.getElementById("addr-country").value.trim().toUpperCase(),
          phone: document.getElementById("addr-phone").value.trim() || undefined,
          isDefaultShipping: Boolean(document.getElementById("addr-default").checked)
        };
        var existingId = document.getElementById("addr-id").value.trim();
        if (existingId) payload.addressId = existingId;
        try {
          await rpcPost("/rpc/customers.saveAddress", payload, { useAuth: true });
          addressForm.classList.add("hidden");
          await loadCustomerAddresses();
          setBanner("auth-status-banner", "Shipping address saved.", "success");
        } catch (err) {
          setBanner("auth-status-banner", err.message || "Could not save address", "error");
        }
      });
    }

    // Drawer open/close
    var openCartBtn = document.getElementById("open-cart-drawer-btn");
    var closeCartBtn = document.getElementById("close-cart-drawer-btn");
    var cartBackdrop = document.getElementById("cart-backdrop");
    var goCheckoutBtn = document.getElementById("cart-go-checkout-btn");

    if (openCartBtn) openCartBtn.addEventListener("click", openCartDrawer);
    if (closeCartBtn) closeCartBtn.addEventListener("click", closeCartDrawer);
    if (cartBackdrop) cartBackdrop.addEventListener("click", closeCartDrawer);
    if (goCheckoutBtn) {
      goCheckoutBtn.addEventListener("click", function () {
        closeCartDrawer();
        var panel = document.getElementById("production-checkout-panel");
        if (panel && typeof panel.scrollIntoView === "function") {
          panel.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
    }

    // Voucher application
    var voucherForm = document.getElementById("voucher-form");
    if (voucherForm) {
      voucherForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        var input = document.getElementById("voucher-code-input");
        var code = input ? input.value.trim() : "";
        setBanner("cart-status-banner", "", "info");
        try {
          var cart = await ensureActiveCart();
          var updated = await rpcPost("/rpc/carts.applyVoucher", {
            cartId: cart.cartId,
            voucherCode: code || null
          }, {
            useAuth: Boolean(state.sessionToken),
            guestToken: !state.sessionToken ? state.guestToken : null
          });
          persistCartState(updated);
          invalidateQuoteOnCartChange();
          renderCartDrawer();
          setBanner("cart-status-banner", code ? ("Voucher applied: " + code) : "Voucher cleared", "success");
        } catch (err) {
          setBanner("cart-status-banner", err.message || "Could not apply voucher", "error");
        }
      });
    }

    // Customer Auth: Login & Register (with atomic guest-to-member cart merge)
    async function authenticateWithMerge(endpoint, payload) {
      var hasGuest = Boolean(state.cartId && state.guestToken && !(state.cart && state.cart.customerId));
      var body = Object.assign({}, payload);
      if (hasGuest) {
        body.guestCartId = state.cartId;
      }
      try {
        return await rpcPost(endpoint, body, {
          guestToken: hasGuest ? state.guestToken : null
        });
      } catch (err) {
        if (hasGuest && err && err.status === 404) {
          state.cartId = null;
          state.guestToken = null;
          writeStorage(STORAGE_KEYS.cart, null);
          delete body.guestCartId;
          return await rpcPost(endpoint, body);
        }
        throw err;
      }
    }

    var loginForm = document.getElementById("customer-login-form");
    if (loginForm) {
      loginForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        setBanner("auth-status-banner", "", "info");
        var email = document.getElementById("login-email").value.trim();
        var password = document.getElementById("login-password").value;
        try {
          var data = await authenticateWithMerge("/rpc/customers.login", {
            email: email,
            password: password
          });
          if (!data || !data.ok || !data.sessionToken) {
            throw new Error("Invalid email or password");
          }
          persistSessionState(data.sessionToken, data.customer);
          if (data.mergedCart) {
            persistCartState(data.mergedCart);
            renderCartDrawer();
          } else {
            state.cart = null;
            state.cartId = null;
            await ensureActiveCart();
          }
          renderAuthPanel();
          setBanner("auth-status-banner", "Signed in as " + (data.customer.fullName || data.customer.email) + (data.mergedCart ? " (guest cart merged)." : "."), "success");
          await Promise.all([loadCustomerOrders(), loadCustomerAddresses()]);
        } catch (err) {
          setBanner("auth-status-banner", err.message || "Sign in failed", "error");
        }
      });
    }

    var regForm = document.getElementById("customer-register-form");
    if (regForm) {
      regForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        setBanner("auth-status-banner", "", "info");
        var fullName = document.getElementById("register-fullname").value.trim();
        var email = document.getElementById("register-email").value.trim();
        var password = document.getElementById("register-password").value;
        try {
          var data = await authenticateWithMerge("/rpc/customers.register", {
            fullName: fullName,
            email: email,
            password: password,
            defaultChannelSlug: CHANNEL.slug,
            currencyCode: CHANNEL.currencyCode
          });
          persistSessionState(data.sessionToken, data.customer);
          if (data.mergedCart) {
            persistCartState(data.mergedCart);
            renderCartDrawer();
          } else {
            state.cart = null;
            state.cartId = null;
            await ensureActiveCart();
          }
          renderAuthPanel();
          setBanner("auth-status-banner", "Account created for " + (data.customer.fullName || data.customer.email) + (data.mergedCart ? " (guest cart merged)." : "."), "success");
          await Promise.all([loadCustomerOrders(), loadCustomerAddresses()]);
        } catch (err) {
          setBanner("auth-status-banner", err.message || "Registration failed", "error");
        }
      });
    }

    var logoutBtn = document.getElementById("customer-logout-btn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", function () {
        persistSessionState(null, null);
        persistCartState(null);
        invalidateQuoteOnCartChange();
        renderAuthPanel();
        renderCartDrawer();
        renderOrdersList(null);
        renderAddressesList([]);
        setBanner("auth-status-banner", "Signed out.", "info");
      });
    }

    var refreshOrdersBtn = document.getElementById("refresh-orders-btn");
    var prevOrdersBtn = document.getElementById("orders-prev-btn");
    var nextOrdersBtn = document.getElementById("orders-next-btn");
    if (refreshOrdersBtn) {
      refreshOrdersBtn.addEventListener("click", function () {
        loadCustomerOrders().catch(function (err) {
          setBanner("auth-status-banner", err.message || "Could not load orders", "error");
        });
      });
    }
    if (prevOrdersBtn) {
      prevOrdersBtn.addEventListener("click", function () {
        if (state.ordersPage && state.ordersPage.prevCursor) {
          loadCustomerOrders(state.ordersPage.prevCursor, "prev").catch(function () {});
        }
      });
    }
    if (nextOrdersBtn) {
      nextOrdersBtn.addEventListener("click", function () {
        if (state.ordersPage && state.ordersPage.nextCursor) {
          loadCustomerOrders(state.ordersPage.nextCursor, "next").catch(function () {});
        }
      });
    }

    // Production Checkout: createIntent -> Stripe Payment Element -> checkout.complete
    var prepareBtn = document.getElementById("checkout-prepare-btn");
    var completeBtn = document.getElementById("checkout-complete-btn");

    if (prepareBtn) {
      prepareBtn.addEventListener("click", async function () {
        setBanner("checkout-status-banner", "", "info");
        var orderConf = document.getElementById("checkout-order-confirmation");
        if (orderConf) orderConf.classList.add("hidden");

        if (!state.sessionToken) {
          setBanner("checkout-status-banner", "Please sign in or register before starting production checkout.", "error");
          return;
        }
        try {
          var cart = await ensureActiveCart();
          if (!cart.lines || cart.lines.length === 0) {
            setBanner("checkout-status-banner", "Add at least one item to your cart before preparing checkout.", "error");
            return;
          }
          if (!state.idempotencyKey) {
            state.idempotencyKey = newIdempotencyKey();
          }
          prepareBtn.disabled = true;
          var quote = await rpcPost("/rpc/payments.createIntent", {
            cartId: cart.cartId,
            idempotencyKey: state.idempotencyKey
          }, { useAuth: true });
          renderQuotePanel(quote);
          setBanner("checkout-status-banner", "Server-authoritative quote locked until " + quote.expiresAt + ".", "info");
        } catch (err) {
          setBanner("checkout-status-banner", err.message || "Could not prepare payment intent", "error");
        } finally {
          prepareBtn.disabled = false;
        }
      });
    }

    if (completeBtn) {
      completeBtn.addEventListener("click", async function () {
        if (!state.activeQuote || !state.sessionToken) {
          setBanner("checkout-status-banner", "Prepare a quote while signed in first.", "error");
          return;
        }
        completeBtn.disabled = true;
        setBanner("checkout-status-banner", "Authorizing and completing checkout...", "info");
        try {
          if (STRIPE_KEY && state.stripe && state.stripeElements) {
            var confirmResult = await state.stripe.confirmPayment({
              elements: state.stripeElements,
              redirect: "if_required"
            });
            if (confirmResult.error) {
              throw new Error(confirmResult.error.message || "Stripe payment authorization failed");
            }
          }

          var order = await rpcPost("/rpc/checkout.complete", {
            checkoutId: state.activeQuote.checkoutId,
            paymentIntentId: state.activeQuote.paymentIntentId
          }, { useAuth: true });

          var confEl = document.getElementById("checkout-order-confirmation");
          if (confEl) {
            confEl.textContent = "Order " + order.orderId + " confirmed! Captured " + formatMinorBigInt(order.paymentCapturedAmount || order.pricing.totalGrossAmount, order.currencyCode) + " (" + order.paymentStatus + ").";
            confEl.className = "status-banner success";
          }
          setBanner("checkout-status-banner", "Checkout completed successfully.", "success");

          // Reset completed cart & quote state
          persistCartState(null);
          invalidateQuoteOnCartChange();
          renderCartDrawer();
          await loadCustomerOrders().catch(function () {});
        } catch (err) {
          setBanner("checkout-status-banner", err.message || "Checkout completion failed", "error");
        } finally {
          completeBtn.disabled = false;
        }
      });
    }

    // Hydrate persisted state on boot
    function hydrateOnBoot() {
      var savedSession = readStorage(STORAGE_KEYS.session);
      if (savedSession && savedSession.sessionToken && savedSession.customer) {
        state.sessionToken = savedSession.sessionToken;
        state.customer = savedSession.customer;
      }
      var savedCart = readStorage(STORAGE_KEYS.cart);
      if (savedCart && savedCart.cartId) {
        state.cartId = savedCart.cartId;
        state.guestToken = savedCart.guestToken || null;
      }
      state.idempotencyKey = newIdempotencyKey();
      renderAuthPanel();
      renderCartDrawer();

      if (state.cartId || state.sessionToken) {
        ensureActiveCart().catch(function () {});
      }
      if (state.sessionToken) {
        loadCustomerOrders().catch(function () {});
        loadCustomerAddresses().catch(function () {});
      }
      if (BOOT.initialProductSlug) {
        var matched = INITIAL_PROJECTIONS.find(function (p) { return p.productSlug === BOOT.initialProductSlug; });
        if (matched) openPdpModal(matched.productId);
      }
    }

    hydrateOnBoot();
  })();
  </script>
</body>
</html>`;
}
