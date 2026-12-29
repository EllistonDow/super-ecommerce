/**
 * Modular Storefront Layout Shell, International SEO (`hreflang` & Schema.org JSON-LD),
 * Category Navigation Bar, Language Switcher & Free-Shipping Progress Banner
 * (`apps/storefront/src/components/shell.ts`).
 */

import type { CatalogChannelProjectionRecord, ChannelRecord } from "@super-ecommerce/db";
import { escapeHtml, STOREFRONT_SHARED_CSS } from "../pdp-checkout-rma.ts";
import { formatBigIntMoney, getStorefrontMessages } from "../i18n/messages.ts";

export interface StorefrontNavCategory {
  readonly slug: string;
  readonly name: string;
}

export interface StorefrontShellOptions {
  readonly title: string;
  readonly description?: string;
  readonly activeChannel: ChannelRecord;
  readonly channels: readonly ChannelRecord[];
  readonly activeLocale: string;
  readonly supportedLocales: readonly string[];
  readonly displayCurrency?: string;
  readonly availableDisplayCurrencies?: readonly string[];
  readonly siteOrigin?: string;
  readonly canonicalPath: string;
  readonly categories?: readonly StorefrontNavCategory[];
  readonly freeShippingThresholdMinor?: bigint | null;
  readonly jsonLd?: Record<string, unknown> | null;
  readonly bodyHtml: string;
  readonly inlineScript?: string;
}

function safeJsonLdScript(data: Record<string, unknown>): string {
  const serialized = JSON.stringify(data).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">${serialized}</script>`;
}

/**
 * Builds canonical Schema.org `Product` + `Offer` + optional `AggregateRating` JSON-LD
 * for PDP search-engine rich snippets.
 */
export function buildProductJsonLd(params: {
  readonly product: CatalogChannelProjectionRecord;
  readonly canonicalUrl: string;
  readonly imageUrl?: string;
  readonly reviewSummary?: { readonly totalCount: number; readonly averageRating: number };
}): Record<string, unknown> {
  const firstVariant = params.product.variantsSnapshot[0];
  const priceDecimal =
    params.product.currencyCode.toUpperCase() === "JPY"
      ? params.product.minEffectivePrice.toString()
      : `${(params.product.minEffectivePrice / 100n).toString()}.${(params.product.minEffectivePrice % 100n).toString().padStart(2, "0")}`;

  const schema: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: params.product.productName,
    sku: firstVariant?.sku ?? params.product.productSlug.toUpperCase(),
    url: params.canonicalUrl,
    ...(params.imageUrl ? { image: [params.imageUrl] } : {}),
    offers: {
      "@type": "Offer",
      url: params.canonicalUrl,
      priceCurrency: params.product.currencyCode,
      price: priceDecimal,
      availability: params.product.isInStock
        ? "https://schema.org/InStock"
        : "https://schema.org/OutOfStock",
    },
  };

  if (params.reviewSummary && params.reviewSummary.totalCount > 0) {
    schema["aggregateRating"] = {
      "@type": "AggregateRating",
      ratingValue: params.reviewSummary.averageRating,
      reviewCount: params.reviewSummary.totalCount,
    };
  }
  return schema;
}

const MODULAR_SHELL_CSS = `
  ${STOREFRONT_SHARED_CSS}

  .sf-free-ship-bar {
    background: #090D16;
    color: #F8FAFC;
    text-align: center;
    font-size: 0.78rem;
    font-weight: 600;
    padding: 8px 16px;
    letter-spacing: 0.02em;
  }

  .sf-subnav {
    border-bottom: 1px solid var(--border-hairline);
    background: var(--bg-elevated);
  }

  .sf-subnav-inner {
    max-width: 1320px;
    margin: 0 auto;
    padding: 10px 20px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 18px;
  }

  .sf-cat-links, .sf-locale-links {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .sf-pill {
    display: inline-flex;
    align-items: center;
    padding: 5px 11px;
    border-radius: 999px;
    border: 1px solid var(--border-hairline);
    background: var(--bg-primary);
    color: var(--text-secondary);
    text-decoration: none;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .sf-pill.active, .sf-pill:hover {
    border-color: var(--accent);
    color: var(--accent);
    background: var(--accent-soft);
  }

  .sf-container {
    max-width: 1320px;
    margin: 0 auto;
    padding: 24px 20px 64px;
  }

  .sf-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 20px;
  }

  .sf-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-card);
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .sf-form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 12px;
  }

  .sf-input, .sf-select {
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-btn);
    background: var(--bg-primary);
    color: var(--text-primary);
    font-size: 0.88rem;
  }

  .sf-label {
    display: block;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--text-secondary);
    margin-bottom: 4px;
  }

  .sf-badge {
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 0.72rem;
    font-weight: 700;
    background: var(--accent-soft);
    color: var(--accent);
  }

  .sf-badge-out {
    background: #FEE2E2;
    color: #991B1B;
  }

  .sf-status {
    padding: 12px 14px;
    border-radius: var(--radius-btn);
    background: var(--accent-soft);
    border: 1px solid rgba(37, 99, 235, 0.25);
    font-size: 0.86rem;
    margin-top: 12px;
  }

  .sf-footer {
    border-top: 1px solid var(--border-hairline);
    padding: 24px 20px;
    text-align: center;
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  @media (max-width: 640px) {
    .sf-container { padding: 16px 14px 48px; }
    .sf-subnav-inner { padding: 8px 14px; }
    .sf-grid { grid-template-columns: 1fr; }
  }
`;

export function renderStorefrontShell(opts: StorefrontShellOptions): string {
  const t = getStorefrontMessages(opts.activeLocale);
  const localePrefix = `/${encodeURIComponent(opts.activeLocale)}`;
  const activeCurrency = (opts.displayCurrency || opts.activeChannel.currencyCode).toUpperCase();
  const currencySuffix =
    activeCurrency !== opts.activeChannel.currencyCode.toUpperCase()
      ? `&currency=${encodeURIComponent(activeCurrency)}`
      : "";
  const channelQuery = `?channel=${encodeURIComponent(opts.activeChannel.slug)}${currencySuffix}`;
  const origin = (opts.siteOrigin ?? "").replace(/\/+$/, "");

  const hreflangLinks = opts.supportedLocales
    .map((loc) => {
      const href = `${origin}/${encodeURIComponent(loc)}${opts.canonicalPath}`;
      return `<link rel="alternate" hreflang="${escapeHtml(loc)}" href="${escapeHtml(href)}" />`;
    })
    .join("\n  ");

  const localeSwitchLinks = opts.supportedLocales
    .map((loc) => {
      const active = loc.toLowerCase() === opts.activeLocale.toLowerCase();
      return `<a class="sf-pill ${active ? "active" : ""}" href="/${encodeURIComponent(loc)}${opts.canonicalPath}${channelQuery}">${escapeHtml(loc)}</a>`;
    })
    .join("");

  const currencyChoices =
    opts.availableDisplayCurrencies && opts.availableDisplayCurrencies.length > 1
      ? opts.availableDisplayCurrencies
      : [];
  const currencySwitchLinks = currencyChoices
    .map((cur) => {
      const code = cur.toUpperCase();
      const active = code === activeCurrency;
      const href = `${localePrefix}${opts.canonicalPath}?channel=${encodeURIComponent(opts.activeChannel.slug)}&currency=${encodeURIComponent(code)}`;
      return `<a class="sf-pill ${active ? "active" : ""}" data-currency-switch="${escapeHtml(code)}" href="${href}">${escapeHtml(code)}</a>`;
    })
    .join("");

  const categoryLinks = (opts.categories ?? [])
    .slice(0, 8)
    .map(
      (cat) =>
        `<a class="sf-pill" href="${localePrefix}/c/${encodeURIComponent(cat.slug)}${channelQuery}">${escapeHtml(cat.name)}</a>`
    )
    .join("");

  const freeShipBanner =
    opts.freeShippingThresholdMinor && opts.freeShippingThresholdMinor > 0n
      ? `<div class="sf-free-ship-bar">${escapeHtml(
          t.freeShippingRemaining.replace(
            "{amount}",
            formatBigIntMoney(opts.freeShippingThresholdMinor, opts.activeChannel.currencyCode)
          )
        )}</div>`
      : "";

  return `<!doctype html>
<html lang="${escapeHtml(opts.activeLocale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)} | ${escapeHtml(opts.activeChannel.name)}</title>
  ${opts.description ? `<meta name="description" content="${escapeHtml(opts.description)}" />` : ""}
  ${hreflangLinks}
  ${opts.jsonLd ? safeJsonLdScript(opts.jsonLd) : ""}
  <style>${MODULAR_SHELL_CSS}</style>
</head>
<body>
  ${freeShipBanner}
  <header class="top-nav">
    <div class="nav-inner">
      <a class="brand-mark" href="${localePrefix}/${channelQuery}">KRONOS HARDWARE</a>
      <nav class="nav-links" aria-label="Primary Storefront Navigation">
        <a class="sf-pill" href="${localePrefix}/${channelQuery}">${escapeHtml(t.navHome)}</a>
        <a class="sf-pill" href="${localePrefix}/search${channelQuery}">${escapeHtml(t.navSearch)}</a>
        <a class="sf-pill" href="${localePrefix}/checkout${channelQuery}">${escapeHtml(t.navCheckout)}</a>
        <a class="sf-pill" href="${localePrefix}/orders/lookup${channelQuery}">${escapeHtml(t.navTrackOrder)}</a>
        <a class="sf-pill" href="${localePrefix}/account${channelQuery}">${escapeHtml(t.navAccount)}</a>
      </nav>
    </div>
  </header>
  <div class="sf-subnav">
    <div class="sf-subnav-inner">
      <nav class="sf-cat-links" aria-label="Product Categories">
        ${categoryLinks}
      </nav>
      <div class="sf-locale-links" aria-label="Locale and Currency Switcher">
        ${currencySwitchLinks ? `<span class="mono-meta" style="font-size:0.72rem;color:var(--text-muted);">${escapeHtml(t.currencyLabel)}:</span>${currencySwitchLinks}` : ""}
        ${localeSwitchLinks}
      </div>
    </div>
  </div>
  <main class="sf-container">
    ${opts.bodyHtml}
  </main>
  <footer class="sf-footer">
    KRONOS HARDWARE · ${escapeHtml(opts.activeChannel.name)} (${escapeHtml(opts.activeChannel.currencyCode)}) · ${escapeHtml(opts.activeLocale)}
  </footer>
  ${opts.inlineScript ? `<script>${opts.inlineScript}</script>` : ""}
</body>
</html>`;
}
