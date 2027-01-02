/**
 * Modular Multi-Route B2C Storefront SSR Pages (`apps/storefront/src/pages/multi-route-pages.ts`):
 * 1. `renderStorefrontCategoryPageHtml`    -> `/:locale/c/:categorySlug`
 * 2. `renderStorefrontSearchPageHtml`      -> `/:locale/search`
 * 3. `renderStorefrontCheckoutPageHtml`    -> `/:locale/checkout` (Guest + Member 3-step checkout)
 * 4. `renderStorefrontOrderLookupPageHtml` -> `/:locale/orders/lookup` (Signed guest lookup + Claim)
 * 5. `renderStorefrontAccountPageHtml`     -> `/:locale/account` (Orders + Wishlist + GDPR export/anonymize)
 */

import type { CatalogChannelProjectionRecord, ChannelRecord } from "@super-ecommerce/db";
import { escapeHtml } from "../pdp-checkout-rma.ts";
import { formatBigIntMoney, getStorefrontMessages } from "../i18n/messages.ts";
import { renderStorefrontShell, type StorefrontNavCategory } from "../components/shell.ts";

export interface StorefrontBasePageInput {
  readonly activeChannel: ChannelRecord;
  readonly channels: readonly ChannelRecord[];
  readonly activeLocale: string;
  readonly supportedLocales: readonly string[];
  readonly displayCurrency?: string;
  readonly displayFxRateMicros?: bigint;
  readonly availableDisplayCurrencies?: readonly string[];
  readonly siteOrigin?: string;
  readonly categories?: readonly StorefrontNavCategory[];
  readonly freeShippingThresholdMinor?: bigint | null;
}

function currencyExponentLocal(code: string): number {
  const c = code.trim().toUpperCase();
  if (c === "JPY" || c === "KRW" || c === "VND" || c === "CLP") return 0;
  if (c === "KWD" || c === "BHD" || c === "OMR" || c === "JOD" || c === "TND") return 3;
  return 2;
}

function convertDisplayMinorBigInt(
  amountMinor: bigint,
  fromCurrency: string,
  toCurrency: string,
  rateMicros: bigint
): bigint {
  const fromExp = currencyExponentLocal(fromCurrency);
  const toExp = currencyExponentLocal(toCurrency);
  const num = amountMinor * rateMicros * 10n ** BigInt(toExp);
  const den = 1_000_000n * 10n ** BigInt(fromExp);
  return (num + den / 2n) / den;
}

function renderProductCards(
  products: readonly CatalogChannelProjectionRecord[],
  locale: string,
  channelSlug: string,
  fx?: { readonly displayCurrency?: string; readonly displayFxRateMicros?: bigint }
): string {
  const t = getStorefrontMessages(locale);
  if (products.length === 0) {
    return `<div class="sf-card"><p>${escapeHtml(t.noResults)}</p></div>`;
  }
  return `<div class="sf-grid">${products
    .map((p) => {
      const firstVar = p.variantsSnapshot[0];
      const pdpHref = `/${encodeURIComponent(locale)}/products/${encodeURIComponent(p.productSlug)}?channel=${encodeURIComponent(channelSlug)}`;
      const baseFormatted = formatBigIntMoney(p.minEffectivePrice, p.currencyCode);
      const showFx =
        Boolean(fx?.displayCurrency) &&
        Boolean(fx?.displayFxRateMicros) &&
        fx!.displayCurrency!.toUpperCase() !== p.currencyCode.toUpperCase();
      const fxFormatted = showFx
        ? formatBigIntMoney(
            convertDisplayMinorBigInt(
              p.minEffectivePrice,
              p.currencyCode,
              fx!.displayCurrency!,
              fx!.displayFxRateMicros!
            ),
            fx!.displayCurrency!
          )
        : null;
      return `<article class="sf-card" data-product-slug="${escapeHtml(p.productSlug)}">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <h2 style="font-size:1.02rem;font-weight:700;margin:0;"><a href="${pdpHref}" style="color:inherit;text-decoration:none;">${escapeHtml(p.productName)}</a></h2>
          <div style="text-align:right;">
            <span class="mono-meta" style="font-weight:700;display:block;">${escapeHtml(fxFormatted ?? baseFormatted)}</span>
            ${fxFormatted ? `<span class="mono-meta" style="font-size:0.7rem;color:var(--text-muted);">(${escapeHtml(baseFormatted)})</span>` : ""}
          </div>
        </div>
        <div class="mono-meta" style="font-size:0.76rem;color:var(--text-muted);">
          SKU: ${escapeHtml(firstVar?.sku ?? p.productSlug.toUpperCase())}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:auto;padding-top:8px;">
          <span class="sf-badge ${p.isInStock ? "" : "sf-badge-out"}">${p.isInStock ? `${p.totalAvailableQty} in stock` : escapeHtml(t.outOfStock)}</span>
          <a class="btn-secondary" href="${pdpHref}" style="padding:6px 12px;font-size:0.8rem;">${escapeHtml(t.viewProduct)}</a>
        </div>
      </article>`;
    })
    .join("")}</div>`;
}

export function renderStorefrontCategoryPageHtml(
  input: StorefrontBasePageInput & {
    readonly categorySlug: string;
    readonly categoryName: string;
    readonly products: readonly CatalogChannelProjectionRecord[];
    readonly sortBy?: string;
    readonly inStockOnly?: boolean;
  }
): string {
  const t = getStorefrontMessages(input.activeLocale);
  const canonicalPath = `/c/${encodeURIComponent(input.categorySlug)}`;
  const bodyHtml = `
    <section class="sf-card" style="margin-bottom:20px;">
      <h1 style="font-size:1.5rem;margin:0;">${escapeHtml(input.categoryName)}</h1>
      <form method="get" action="/${encodeURIComponent(input.activeLocale)}${canonicalPath}" class="sf-form-grid" style="align-items:end;margin-top:10px;">
        <input type="hidden" name="channel" value="${escapeHtml(input.activeChannel.slug)}" />
        <div>
          <label class="sf-label" for="cat-sort">${escapeHtml(t.sortLabel)}</label>
          <select id="cat-sort" name="sort" class="sf-select">
            <option value="RELEVANCE"${input.sortBy === "RELEVANCE" ? " selected" : ""}>${escapeHtml(t.sortRelevance)}</option>
            <option value="PRICE_ASC"${input.sortBy === "PRICE_ASC" ? " selected" : ""}>${escapeHtml(t.sortPriceAsc)}</option>
            <option value="PRICE_DESC"${input.sortBy === "PRICE_DESC" ? " selected" : ""}>${escapeHtml(t.sortPriceDesc)}</option>
            <option value="NEWEST"${input.sortBy === "NEWEST" ? " selected" : ""}>${escapeHtml(t.sortNewest)}</option>
          </select>
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;font-size:0.86rem;padding-bottom:8px;">
          <input type="checkbox" name="inStock" value="1"${input.inStockOnly ? " checked" : ""} />
          ${escapeHtml(t.inStockOnly)}
        </label>
        <div>
          <button type="submit" class="btn-primary">${escapeHtml(t.searchSubmit)}</button>
        </div>
      </form>
    </section>
    ${renderProductCards(input.products, input.activeLocale, input.activeChannel.slug, {
      displayCurrency: input.displayCurrency,
      displayFxRateMicros: input.displayFxRateMicros,
    })}
  `;

  return renderStorefrontShell({
    title: input.categoryName,
    description: `${input.categoryName} catalog on ${input.activeChannel.name}`,
    activeChannel: input.activeChannel,
    channels: input.channels,
    activeLocale: input.activeLocale,
    supportedLocales: input.supportedLocales,
    displayCurrency: input.displayCurrency,
    availableDisplayCurrencies: input.availableDisplayCurrencies,
    siteOrigin: input.siteOrigin,
    canonicalPath,
    categories: input.categories,
    freeShippingThresholdMinor: input.freeShippingThresholdMinor,
    bodyHtml,
  });
}

export function renderStorefrontSearchPageHtml(
  input: StorefrontBasePageInput & {
    readonly queryText: string;
    readonly totalCount: number;
    readonly products: readonly CatalogChannelProjectionRecord[];
    readonly sortBy?: string;
    readonly inStockOnly?: boolean;
  }
): string {
  const t = getStorefrontMessages(input.activeLocale);
  const bodyHtml = `
    <section class="sf-card" style="margin-bottom:20px;">
      <h1 style="font-size:1.45rem;margin:0;">${escapeHtml(t.navSearch)}${input.queryText ? `: "${escapeHtml(input.queryText)}"` : ""} (${input.totalCount})</h1>
      <form method="get" action="/${encodeURIComponent(input.activeLocale)}/search" class="sf-form-grid" style="align-items:end;margin-top:10px;">
        <input type="hidden" name="channel" value="${escapeHtml(input.activeChannel.slug)}" />
        <div>
          <label class="sf-label" for="sf-q">${escapeHtml(t.navSearch)}</label>
          <input id="sf-q" name="q" class="sf-input" value="${escapeHtml(input.queryText)}" placeholder="${escapeHtml(t.searchPlaceholder)}" />
        </div>
        <div>
          <label class="sf-label" for="sf-sort">${escapeHtml(t.sortLabel)}</label>
          <select id="sf-sort" name="sort" class="sf-select">
            <option value="RELEVANCE"${input.sortBy === "RELEVANCE" ? " selected" : ""}>${escapeHtml(t.sortRelevance)}</option>
            <option value="PRICE_ASC"${input.sortBy === "PRICE_ASC" ? " selected" : ""}>${escapeHtml(t.sortPriceAsc)}</option>
            <option value="PRICE_DESC"${input.sortBy === "PRICE_DESC" ? " selected" : ""}>${escapeHtml(t.sortPriceDesc)}</option>
            <option value="NEWEST"${input.sortBy === "NEWEST" ? " selected" : ""}>${escapeHtml(t.sortNewest)}</option>
          </select>
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;font-size:0.86rem;padding-bottom:8px;">
          <input type="checkbox" name="inStock" value="1"${input.inStockOnly ? " checked" : ""} />
          ${escapeHtml(t.inStockOnly)}
        </label>
        <div>
          <button type="submit" class="btn-primary">${escapeHtml(t.searchSubmit)}</button>
        </div>
      </form>
    </section>
    ${renderProductCards(input.products, input.activeLocale, input.activeChannel.slug, {
      displayCurrency: input.displayCurrency,
      displayFxRateMicros: input.displayFxRateMicros,
    })}
  `;

  return renderStorefrontShell({
    title: input.queryText ? `${t.navSearch}: ${input.queryText}` : t.navSearch,
    activeChannel: input.activeChannel,
    channels: input.channels,
    activeLocale: input.activeLocale,
    supportedLocales: input.supportedLocales,
    displayCurrency: input.displayCurrency,
    availableDisplayCurrencies: input.availableDisplayCurrencies,
    siteOrigin: input.siteOrigin,
    canonicalPath: "/search",
    categories: input.categories,
    freeShippingThresholdMinor: input.freeShippingThresholdMinor,
    bodyHtml,
  });
}

export function renderStorefrontCheckoutPageHtml(input: StorefrontBasePageInput): string {
  const t = getStorefrontMessages(input.activeLocale);
  const bodyHtml = `
    <h1 style="font-size:1.55rem;margin:0 0 18px;">${escapeHtml(t.checkoutTitle)}</h1>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(310px,1fr));gap:20px;">
      <section class="sf-card" id="checkout-step-1">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.checkoutStepContact)}</h2>
        <div class="sf-form-grid">
          <div>
            <label class="sf-label" for="co-email">${escapeHtml(t.guestEmailLabel)}</label>
            <input id="co-email" class="sf-input" type="email" placeholder="shopper@example.com" required />
          </div>
          <div>
            <label class="sf-label" for="co-name">Recipient Name</label>
            <input id="co-name" class="sf-input" placeholder="Alex Mercer" required />
          </div>
          <div>
            <label class="sf-label" for="co-line1">Address Line 1</label>
            <input id="co-line1" class="sf-input" placeholder="548 Market St" required />
          </div>
          <div>
            <label class="sf-label" for="co-city">City</label>
            <input id="co-city" class="sf-input" placeholder="San Francisco" required />
          </div>
          <div>
            <label class="sf-label" for="co-region">State / Region Code</label>
            <input id="co-region" class="sf-input" placeholder="CA" />
          </div>
          <div>
            <label class="sf-label" for="co-postal">Postal Code</label>
            <input id="co-postal" class="sf-input" placeholder="94107" required />
          </div>
          <div>
            <label class="sf-label" for="co-country">Country Code (ISO-2)</label>
            <input id="co-country" class="sf-input" value="${escapeHtml(input.activeChannel.defaultCountry)}" required />
          </div>
        </div>
      </section>

      <section class="sf-card" id="checkout-step-2">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.checkoutStepShipping)}</h2>
        <button id="co-quote-ship" type="button" class="btn-secondary">${escapeHtml(t.quoteShippingBtn)}</button>
        <div id="co-shipping-options" class="mono-meta" style="font-size:0.82rem;"></div>
        <div style="display:flex;gap:8px;margin-top:8px;">
          <input id="co-voucher" class="sf-input" placeholder="WELCOME15" />
          <button id="co-apply-voucher" type="button" class="btn-secondary">${escapeHtml(t.applyVoucherBtn)}</button>
        </div>
        <div style="display:flex;gap:8px;margin-top:8px;">
          <input id="co-giftcard" class="sf-input" placeholder="GC-XXXX-XXXX-XXXX" aria-label="${escapeHtml(t.giftCardLabel)}" />
          <button id="co-check-giftcard" type="button" class="btn-secondary">${escapeHtml(t.checkGiftCardBtn)}</button>
        </div>
        <div id="co-giftcard-info" class="mono-meta" style="font-size:0.78rem;color:var(--text-secondary);"></div>
        <label style="display:inline-flex;align-items:center;gap:8px;font-size:0.84rem;margin-top:6px;">
          <input id="co-apply-credit" type="checkbox" />
          Apply Member Store Credit Balance
        </label>
        <h2 style="font-size:1.05rem;margin:14px 0 0;">${escapeHtml(t.checkoutStepPayment)}</h2>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button id="co-prepare-btn" type="button" class="btn-primary">${escapeHtml(t.preparePaymentBtn)}</button>
          <button id="co-complete-btn" type="button" class="btn-secondary" disabled>${escapeHtml(t.completeOrderBtn)}</button>
        </div>
        <div id="co-status" class="sf-status" role="status" style="display:none;"></div>
      </section>
    </div>
  `;

  const inlineScript = `
(function() {
  var channelSlug = ${JSON.stringify(input.activeChannel.slug)};
  var currencyCode = ${JSON.stringify(input.activeChannel.currencyCode)};
  var activeQuote = null;
  var selectedShippingCode = "";
  var CART_KEY = "super_prod_cart:" + channelSlug;
  var SESSION_KEY = "super_prod_customer_session";
  function readJson(key) {
    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
  }
  function readCartState() {
    var obj = readJson(CART_KEY);
    if (obj && obj.cartId) return obj;
    var legacyId = localStorage.getItem("super_cart_id:" + channelSlug);
    var legacyGuest = localStorage.getItem("super_guest_token:" + channelSlug);
    return legacyId ? { cartId: legacyId, guestToken: legacyGuest || null } : null;
  }
  function readSessionToken() {
    var obj = readJson(SESSION_KEY);
    if (obj && obj.sessionToken) return obj.sessionToken;
    return localStorage.getItem("super_customer_token") || null;
  }
  function headers() {
    var h = { "content-type": "application/json" };
    var tok = readSessionToken();
    var cart = readCartState();
    if (tok) h["authorization"] = "Bearer " + tok;
    if (!tok && cart && cart.guestToken) h["x-super-guest-token"] = cart.guestToken;
    return h;
  }
  function showStatus(msg) {
    var box = document.getElementById("co-status");
    box.style.display = "block";
    box.textContent = msg;
  }
  function readAddr() {
    return {
      recipientName: document.getElementById("co-name").value.trim(),
      line1: document.getElementById("co-line1").value.trim(),
      city: document.getElementById("co-city").value.trim(),
      regionCode: document.getElementById("co-region").value.trim().toUpperCase(),
      postalCode: document.getElementById("co-postal").value.trim(),
      countryCode: document.getElementById("co-country").value.trim().toUpperCase()
    };
  }
  document.getElementById("co-quote-ship").addEventListener("click", async function() {
    var addr = readAddr();
    var res = await fetch("/rpc/shipping.quoteRates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channelSlug: channelSlug,
        currencyCode: currencyCode,
        destinationCountry: addr.countryCode,
        destinationPostalCode: addr.postalCode,
        totalWeightGrams: 500,
        subtotalNetAmount: "5000"
      })
    });
    var json = await res.json();
    var opts = json.data || [];
    var host = document.getElementById("co-shipping-options");
    if (!opts.length) {
      host.textContent = "Using channel default shipping policy.";
      return;
    }
    selectedShippingCode = opts[0].code;
    host.textContent = opts.map(function(o) {
      return o.code + " (" + o.carrier + " " + o.serviceName + "): " + o.amountMinor + " " + currencyCode;
    }).join(" | ");
  });
  document.getElementById("co-apply-voucher").addEventListener("click", async function() {
    var cart = readCartState();
    var cartId = cart && cart.cartId;
    var code = document.getElementById("co-voucher").value.trim();
    if (!cartId || !code) return showStatus("Open storefront to add items to your cart first.");
    var res = await fetch("/rpc/carts.applyVoucher", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ cartId: cartId, voucherCode: code, guestEmail: document.getElementById("co-email").value.trim() })
    });
    var json = await res.json();
    showStatus(json.ok ? "Voucher applied to cart." : (json.error || "Voucher rejected"));
  });
  document.getElementById("co-check-giftcard").addEventListener("click", async function() {
    var code = document.getElementById("co-giftcard").value.trim();
    if (!code) return;
    var res = await fetch("/rpc/giftCards.checkBalance", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code })
    });
    var json = await res.json();
    var box = document.getElementById("co-giftcard-info");
    if (json.ok && json.data) {
      box.textContent = json.data.code + ": " + json.data.currentBalanceMinor + " " + json.data.currencyCode + (json.data.redeemable ? " (Redeemable)" : " (Inactive/Expired)");
    } else {
      box.textContent = json.error || "Gift card not found";
    }
  });
  document.getElementById("co-prepare-btn").addEventListener("click", async function() {
    var cart = readCartState();
    var cartId = cart && cart.cartId;
    if (!cartId) return showStatus("No active cart found in this browser.");
    var gcCode = document.getElementById("co-giftcard").value.trim();
    var applyCredit = document.getElementById("co-apply-credit").checked;
    var res = await fetch("/rpc/payments.createIntent", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        cartId: cartId,
        idempotencyKey: "co_" + Date.now(),
        guestEmail: document.getElementById("co-email").value.trim(),
        shippingAddress: readAddr(),
        shippingMethodCode: selectedShippingCode || undefined,
        applyStoreCredit: applyCredit,
        giftCardCode: gcCode || undefined
      })
    });
    var json = await res.json();
    if (!json.ok) return showStatus(json.error || "Failed to prepare payment intent");
    activeQuote = json.data;
    document.getElementById("co-complete-btn").disabled = false;
    showStatus("Payment prepared (" + activeQuote.checkoutId + ") for " + activeQuote.amount + " " + activeQuote.currencyCode);
  });
  document.getElementById("co-complete-btn").addEventListener("click", async function() {
    if (!activeQuote) return;
    var res = await fetch("/rpc/checkout.complete", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ checkoutId: activeQuote.checkoutId, paymentIntentId: activeQuote.paymentIntentId })
    });
    var json = await res.json();
    if (!json.ok) return showStatus(json.error || "Checkout completion failed");
    var ord = json.data;
    showStatus("Order confirmed: " + (ord.orderNumber || ord.orderId) + (ord.guestOrderAccessToken ? " | Guest Access Token: " + ord.guestOrderAccessToken : ""));
  });
})();`;

  return renderStorefrontShell({
    title: t.checkoutTitle,
    activeChannel: input.activeChannel,
    channels: input.channels,
    activeLocale: input.activeLocale,
    supportedLocales: input.supportedLocales,
    displayCurrency: input.displayCurrency,
    availableDisplayCurrencies: input.availableDisplayCurrencies,
    siteOrigin: input.siteOrigin,
    canonicalPath: "/checkout",
    categories: input.categories,
    freeShippingThresholdMinor: input.freeShippingThresholdMinor,
    bodyHtml,
    inlineScript,
  });
}

export function renderStorefrontOrderLookupPageHtml(
  input: StorefrontBasePageInput & {
    readonly initialOrderRef?: string;
    readonly initialToken?: string;
  }
): string {
  const t = getStorefrontMessages(input.activeLocale);
  const bodyHtml = `
    <h1 style="font-size:1.55rem;margin:0 0 18px;">${escapeHtml(t.lookupTitle)}</h1>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px;">
      <section class="sf-card">
        <form id="guest-lookup-form" class="sf-form-grid">
          <div>
            <label class="sf-label" for="gl-ref">Order Number or ID</label>
            <input id="gl-ref" class="sf-input" value="${escapeHtml(input.initialOrderRef ?? "")}" placeholder="SE-US-20261229-ABCDEF" required />
          </div>
          <div>
            <label class="sf-label" for="gl-email">Guest Email</label>
            <input id="gl-email" class="sf-input" type="email" placeholder="shopper@example.com" required />
          </div>
          <div style="grid-column:1 / -1;">
            <label class="sf-label" for="gl-token">Signed Access Token</label>
            <input id="gl-token" class="sf-input" value="${escapeHtml(input.initialToken ?? "")}" required />
          </div>
          <div>
            <button type="submit" class="btn-primary">${escapeHtml(t.lookupSubmit)}</button>
          </div>
        </form>
        <div id="gl-timeline" style="margin-top:10px;display:flex;flex-direction:column;gap:8px;"></div>
        <pre id="gl-result" class="mono-meta" style="white-space:pre-wrap;font-size:0.8rem;"></pre>
      </section>

      <section class="sf-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.claimOrderTitle)}</h2>
        <form id="guest-claim-form" class="sf-form-grid">
          <div>
            <label class="sf-label" for="gc-name">Full Name</label>
            <input id="gc-name" class="sf-input" placeholder="Alex Mercer" />
          </div>
          <div>
            <label class="sf-label" for="gc-pass">Password (8+ chars)</label>
            <input id="gc-pass" class="sf-input" type="password" minlength="8" required />
          </div>
          <div style="grid-column:1 / -1;">
            <button type="submit" class="btn-primary">${escapeHtml(t.claimOrderBtn)}</button>
          </div>
        </form>
        <div id="gc-status" class="sf-status" role="status" style="display:none;"></div>
      </section>
    </div>
  `;

  const inlineScript = `
(function() {
  document.getElementById("guest-lookup-form").addEventListener("submit", async function(e) {
    e.preventDefault();
    var res = await fetch("/rpc/orders.lookupGuest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orderRef: document.getElementById("gl-ref").value.trim(),
        email: document.getElementById("gl-email").value.trim(),
        accessToken: document.getElementById("gl-token").value.trim()
      })
    });
    var json = await res.json();
    var tl = document.getElementById("gl-timeline");
    tl.textContent = "";
    if (json.ok && json.data && Array.isArray(json.data.trackingEvents) && json.data.trackingEvents.length) {
      json.data.trackingEvents.forEach(function(ev) {
        var row = document.createElement("div");
        row.className = "sf-status";
        row.textContent = "[" + ev.deliveryStatus + "] " + ev.carrier + " " + ev.trackingNumber + (ev.location ? " (" + ev.location + ")" : "") + " : " + (ev.description || ev.occurredAt);
        tl.appendChild(row);
      });
    }
    document.getElementById("gl-result").textContent = JSON.stringify(json, null, 2);
  });
  document.getElementById("guest-claim-form").addEventListener("submit", async function(e) {
    e.preventDefault();
    var res = await fetch("/rpc/customers.claimGuestOrder", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orderRef: document.getElementById("gl-ref").value.trim(),
        email: document.getElementById("gl-email").value.trim(),
        accessToken: document.getElementById("gl-token").value.trim(),
        fullName: document.getElementById("gc-name").value.trim(),
        password: document.getElementById("gc-pass").value
      })
    });
    var json = await res.json();
    var status = document.getElementById("gc-status");
    status.style.display = "block";
    if (json.ok && json.data && json.data.sessionToken) {
      try {
        localStorage.setItem("super_prod_customer_session", JSON.stringify({
          sessionToken: json.data.sessionToken,
          customer: json.data.customer || null
        }));
      } catch (_) {}
      localStorage.setItem("super_customer_token", json.data.sessionToken);
      status.textContent = "Claimed " + json.data.claimedOrderCount + " order(s). Signed in as " + json.data.customer.email;
    } else {
      status.textContent = json.error || "Could not claim guest order";
    }
  });
})();`;

  return renderStorefrontShell({
    title: t.lookupTitle,
    activeChannel: input.activeChannel,
    channels: input.channels,
    activeLocale: input.activeLocale,
    supportedLocales: input.supportedLocales,
    displayCurrency: input.displayCurrency,
    availableDisplayCurrencies: input.availableDisplayCurrencies,
    siteOrigin: input.siteOrigin,
    canonicalPath: "/orders/lookup",
    categories: input.categories,
    freeShippingThresholdMinor: input.freeShippingThresholdMinor,
    bodyHtml,
    inlineScript,
  });
}

export function renderStorefrontAccountPageHtml(input: StorefrontBasePageInput): string {
  const t = getStorefrontMessages(input.activeLocale);
  const bodyHtml = `
    <h1 style="font-size:1.55rem;margin:0 0 18px;">${escapeHtml(t.accountTitle)}</h1>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px;">
      <section class="sf-card" id="vip-loyalty-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.loyaltyTitle)}</h2>
        <button id="acc-load-loyalty" type="button" class="btn-secondary">Load VIP Tier &amp; Points Ledger</button>
        <div id="acc-loyalty-summary" class="mono-meta" style="font-size:0.84rem;"></div>
        <form id="acc-redeem-form" style="display:flex;gap:8px;margin-top:6px;">
          <input id="acc-redeem-pts" class="sf-input" type="number" min="1" step="1" placeholder="Points (e.g. 1000)" required />
          <button type="submit" class="btn-primary">${escapeHtml(t.redeemPointsBtn)}</button>
        </form>
        <div id="acc-redeem-status" class="sf-status" role="status" style="display:none;"></div>
      </section>

      <section class="sf-card" id="parcel-tracking-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.trackingTimelineTitle)}</h2>
        <form id="acc-track-form" style="display:flex;gap:8px;">
          <input id="acc-track-order-id" class="sf-input" placeholder="Order ID (ord_...)" required />
          <button type="submit" class="btn-secondary">${escapeHtml(t.lookupSubmit)}</button>
        </form>
        <div id="acc-track-timeline" style="display:flex;flex-direction:column;gap:8px;"></div>
      </section>

      <section class="sf-card" id="subscriptions-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.subscriptionsTitle)}</h2>
        <button id="acc-load-subs" type="button" class="btn-secondary">Load My Subscriptions</button>
        <div id="acc-subs-list" style="display:flex;flex-direction:column;gap:8px;"></div>
      </section>

      <section class="sf-card" id="invoices-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.invoicesTitle)}</h2>
        <button id="acc-load-invoices" type="button" class="btn-secondary">${escapeHtml(t.loadInvoicesBtn)}</button>
        <div id="acc-invoices-list" style="display:flex;flex-direction:column;gap:8px;"></div>
        <div id="acc-invoices-status" class="sf-status" role="status" style="display:none;"></div>
      </section>

      <section class="sf-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.wishlistTitle)}</h2>
        <button id="acc-load-wishlist" type="button" class="btn-secondary">Load Wishlist &amp; Orders</button>
        <pre id="acc-wishlist-out" class="mono-meta" style="white-space:pre-wrap;font-size:0.8rem;"></pre>
      </section>

      <section class="sf-card">
        <h2 style="font-size:1.05rem;margin:0;">${escapeHtml(t.gdprTitle)}</h2>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button id="gdpr-export-btn" type="button" class="btn-primary">${escapeHtml(t.gdprExportBtn)}</button>
          <button id="gdpr-delete-btn" type="button" class="btn-secondary">${escapeHtml(t.gdprDeleteBtn)}</button>
        </div>
        <pre id="gdpr-output" class="mono-meta" style="white-space:pre-wrap;font-size:0.78rem;"></pre>
      </section>
    </div>
  `;

  const inlineScript = `
(function() {
  var activeCurrency = ${JSON.stringify(input.activeChannel.currencyCode)};
  function authHeaders() {
    var tok = null;
    try {
      var raw = localStorage.getItem("super_prod_customer_session");
      var parsed = raw ? JSON.parse(raw) : null;
      if (parsed && parsed.sessionToken) tok = parsed.sessionToken;
    } catch (_) {}
    if (!tok) tok = localStorage.getItem("super_customer_token");
    return tok ? { "content-type": "application/json", "authorization": "Bearer " + tok } : { "content-type": "application/json" };
  }
  async function loadLoyalty() {
    var acctRes = await fetch("/rpc/loyalty.getAccount", { method: "POST", headers: authHeaders(), body: "{}" });
    var ledRes = await fetch("/rpc/loyalty.listLedger", { method: "POST", headers: authHeaders(), body: JSON.stringify({ limit: 10 }) });
    var acctJson = await acctRes.json();
    var ledJson = await ledRes.json();
    var box = document.getElementById("acc-loyalty-summary");
    if (!acctJson.ok) {
      box.textContent = acctJson.error || "Sign in to view VIP loyalty tier and points.";
      return;
    }
    var a = acctJson.data;
    var mult = (Number(a.earnMultiplierBps || 10000) / 10000).toFixed(2) + "x";
    box.textContent = "Tier: " + a.tier + " (" + mult + ") | Balance: " + a.pointsBalance + " pts | Lifetime: " + a.lifetimePointsEarned + " pts" + (a.nextTier ? " | " + a.pointsToNextTier + " pts to " + a.nextTier : " | Top VIP Tier") + " | Ledger rows: " + ((ledJson.data && ledJson.data.length) || 0);
  }
  document.getElementById("acc-load-loyalty").addEventListener("click", loadLoyalty);
  document.getElementById("acc-redeem-form").addEventListener("submit", async function(e) {
    e.preventDefault();
    var pts = document.getElementById("acc-redeem-pts").value.trim();
    var res = await fetch("/rpc/loyalty.redeemToStoreCredit", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        pointsToRedeem: pts,
        currencyCode: activeCurrency,
        idempotencyKey: "sf_redeem_" + Date.now()
      })
    });
    var json = await res.json();
    var st = document.getElementById("acc-redeem-status");
    st.style.display = "block";
    if (json.ok && json.data) {
      st.textContent = "Redeemed " + json.data.redeemedPoints + " pts -> +" + json.data.storeCreditAwardedMinor + " " + activeCurrency + " store credit (New credit balance: " + json.data.newStoreCreditBalanceMinor + ")";
      await loadLoyalty();
    } else {
      st.textContent = json.error || "Points redemption failed";
    }
  });
  document.getElementById("acc-track-form").addEventListener("submit", async function(e) {
    e.preventDefault();
    var orderId = document.getElementById("acc-track-order-id").value.trim();
    var res = await fetch("/rpc/customers.listOrderTracking", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ orderId: orderId })
    });
    var json = await res.json();
    var host = document.getElementById("acc-track-timeline");
    host.textContent = "";
    if (!json.ok || !json.data) {
      var errEl = document.createElement("div");
      errEl.className = "sf-status";
      errEl.textContent = json.error || "Order tracking unavailable";
      host.appendChild(errEl);
      return;
    }
    var summary = document.createElement("div");
    summary.className = "mono-meta";
    summary.textContent = "Status: " + json.data.fulfillmentStatus + " | Parcels: " + (json.data.fulfillments || []).length + " | Events: " + (json.data.trackingEvents || []).length;
    host.appendChild(summary);
    (json.data.trackingEvents || []).forEach(function(ev) {
      var row = document.createElement("div");
      row.className = "sf-status";
      row.textContent = "[" + ev.deliveryStatus + "] " + ev.carrier + " " + ev.trackingNumber + (ev.location ? " (" + ev.location + ")" : "") + " : " + (ev.description || ev.occurredAt);
      host.appendChild(row);
    });
  });
  async function loadSubscriptions() {
    var res = await fetch("/rpc/subscriptions.listMine", { method: "POST", headers: authHeaders(), body: "{}" });
    var json = await res.json();
    var host = document.getElementById("acc-subs-list");
    host.textContent = "";
    if (!json.ok || !Array.isArray(json.data)) {
      host.textContent = json.error || "Sign in to manage auto-replenishment subscriptions.";
      return;
    }
    if (!json.data.length) {
      host.textContent = "No active subscriptions yet.";
      return;
    }
    json.data.forEach(function(sub) {
      var card = document.createElement("div");
      card.className = "sf-status";
      var line = document.createElement("div");
      line.className = "mono-meta";
      line.textContent = "[" + sub.status + "] " + sub.productTitle + " x" + sub.quantity + " | Every " + sub.intervalCount + " " + sub.intervalUnit + " | Next: " + sub.nextBillingAt;
      card.appendChild(line);
      var bar = document.createElement("div");
      bar.style.display = "flex";
      bar.style.gap = "6px";
      bar.style.marginTop = "6px";
      var actions = [
        { label: "Skip Next", rpc: "/rpc/subscriptions.skipNext" },
        { label: sub.status === "PAUSED" ? "Resume" : "Pause", rpc: sub.status === "PAUSED" ? "/rpc/subscriptions.resume" : "/rpc/subscriptions.pause" },
        { label: "Cancel", rpc: "/rpc/subscriptions.cancel" }
      ];
      actions.forEach(function(act) {
        if (sub.status === "CANCELLED") return;
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-secondary";
        btn.textContent = act.label;
        btn.addEventListener("click", async function() {
          await fetch(act.rpc, {
            method: "POST",
            headers: authHeaders(),
            body: JSON.stringify({ subscriptionId: sub.subscriptionId })
          });
          await loadSubscriptions();
        });
        bar.appendChild(btn);
      });
      card.appendChild(bar);
      host.appendChild(card);
    });
  }
  document.getElementById("acc-load-subs").addEventListener("click", loadSubscriptions);
  function formatInvoiceMoney(minorRaw, currency) {
    var code = String(currency || activeCurrency).toUpperCase();
    var zeroDec = code === "JPY" || code === "KRW" || code === "VND" || code === "CLP";
    var threeDec = code === "KWD" || code === "BHD" || code === "OMR" || code === "JOD" || code === "TND";
    var decimals = zeroDec ? 0 : (threeDec ? 3 : 2);
    var s = String(minorRaw || "0");
    var neg = s.charAt(0) === "-";
    if (neg) s = s.slice(1);
    s = s.replace(/[^0-9]/g, "") || "0";
    if (decimals === 0) return (neg ? "-" : "") + code + " " + s;
    while (s.length <= decimals) s = "0" + s;
    return (neg ? "-" : "") + code + " " + s.slice(0, s.length - decimals) + "." + s.slice(s.length - decimals);
  }
  async function openInvoicePrint(invoiceId) {
    var st = document.getElementById("acc-invoices-status");
    st.style.display = "none";
    try {
      var res = await fetch("/api/customer/invoices/" + encodeURIComponent(invoiceId) + "/print", {
        method: "GET",
        headers: authHeaders()
      });
      if (!res.ok) {
        st.style.display = "block";
        st.textContent = "Unable to open printable invoice (" + res.status + ").";
        return;
      }
      var html = await res.text();
      var blob = new Blob([html], { type: "text/html;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var win = window.open(url, "_blank", "noopener");
      if (!win) {
        st.style.display = "block";
        st.textContent = "Pop-up blocked. Please allow pop-ups to print this invoice.";
      }
      setTimeout(function() { URL.revokeObjectURL(url); }, 60000);
    } catch (err) {
      st.style.display = "block";
      st.textContent = "Failed to load printable invoice.";
    }
  }
  async function loadInvoices() {
    var st = document.getElementById("acc-invoices-status");
    st.style.display = "none";
    var res = await fetch("/rpc/invoices.listMine", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ limit: 50 })
    });
    var json = await res.json();
    var host = document.getElementById("acc-invoices-list");
    host.textContent = "";
    if (!json.ok || !Array.isArray(json.data)) {
      host.textContent = json.error || "Sign in to view your invoices and credit notes.";
      return;
    }
    if (!json.data.length) {
      host.textContent = "No invoices issued yet.";
      return;
    }
    json.data.forEach(function(inv) {
      var card = document.createElement("div");
      card.className = "sf-status";
      var line = document.createElement("div");
      line.className = "mono-meta";
      var issuedDate = String(inv.issuedAt || "").slice(0, 10);
      line.textContent = "[" + inv.docType + " | " + inv.status + "] " + inv.invoiceNumber + " | " + formatInvoiceMoney(inv.totalGrossAmount, inv.currencyCode) + (issuedDate ? " | " + issuedDate : "");
      card.appendChild(line);
      var bar = document.createElement("div");
      bar.style.display = "flex";
      bar.style.gap = "6px";
      bar.style.marginTop = "6px";
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-secondary";
      btn.textContent = ${JSON.stringify(t.printInvoiceBtn)};
      btn.addEventListener("click", function() { openInvoicePrint(inv.invoiceId); });
      bar.appendChild(btn);
      card.appendChild(bar);
      host.appendChild(card);
    });
  }
  document.getElementById("acc-load-invoices").addEventListener("click", loadInvoices);
  document.getElementById("acc-load-wishlist").addEventListener("click", async function() {
    var wlRes = await fetch("/rpc/wishlist.list", { method: "POST", headers: authHeaders(), body: "{}" });
    var ordRes = await fetch("/rpc/customers.listOrders", { method: "POST", headers: authHeaders(), body: "{}" });
    document.getElementById("acc-wishlist-out").textContent = JSON.stringify({
      wishlist: await wlRes.json(),
      orders: await ordRes.json()
    }, null, 2);
  });
  document.getElementById("gdpr-export-btn").addEventListener("click", async function() {
    var res = await fetch("/rpc/customers.exportGdprData", { method: "POST", headers: authHeaders(), body: "{}" });
    document.getElementById("gdpr-output").textContent = JSON.stringify(await res.json(), null, 2);
  });
  document.getElementById("gdpr-delete-btn").addEventListener("click", async function() {
    var res = await fetch("/rpc/customers.anonymizeGdprAccount", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ reason: "Customer self-service GDPR request" })
    });
    var json = await res.json();
    if (json.ok) {
      localStorage.removeItem("super_prod_customer_session");
      localStorage.removeItem("super_customer_token");
    }
    document.getElementById("gdpr-output").textContent = JSON.stringify(json, null, 2);
  });
})();`;

  return renderStorefrontShell({
    title: t.accountTitle,
    activeChannel: input.activeChannel,
    channels: input.channels,
    activeLocale: input.activeLocale,
    supportedLocales: input.supportedLocales,
    displayCurrency: input.displayCurrency,
    availableDisplayCurrencies: input.availableDisplayCurrencies,
    siteOrigin: input.siteOrigin,
    canonicalPath: "/account",
    categories: input.categories,
    freeShippingThresholdMinor: input.freeShippingThresholdMinor,
    bodyHtml,
    inlineScript,
  });
}
