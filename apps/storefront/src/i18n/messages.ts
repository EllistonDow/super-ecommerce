/**
 * Storefront Multi-Locale UI Dictionary & Zero-Float BigInt Currency Formatter
 * (`apps/storefront/src/i18n/messages.ts`).
 */

export type StorefrontLocaleKey = "en-US" | "zh-CN" | "de-DE" | "ja-JP";

export interface StorefrontMessages {
  readonly navHome: string;
  readonly navSearch: string;
  readonly navCheckout: string;
  readonly navTrackOrder: string;
  readonly navAccount: string;
  readonly searchPlaceholder: string;
  readonly searchSubmit: string;
  readonly inStockOnly: string;
  readonly sortLabel: string;
  readonly sortRelevance: string;
  readonly sortPriceAsc: string;
  readonly sortPriceDesc: string;
  readonly sortNewest: string;
  readonly addToCart: string;
  readonly outOfStock: string;
  readonly viewProduct: string;
  readonly freeShippingUnlocked: string;
  readonly freeShippingRemaining: string;
  readonly checkoutTitle: string;
  readonly checkoutStepContact: string;
  readonly checkoutStepShipping: string;
  readonly checkoutStepPayment: string;
  readonly guestEmailLabel: string;
  readonly quoteShippingBtn: string;
  readonly applyVoucherBtn: string;
  readonly preparePaymentBtn: string;
  readonly completeOrderBtn: string;
  readonly lookupTitle: string;
  readonly lookupSubmit: string;
  readonly claimOrderTitle: string;
  readonly claimOrderBtn: string;
  readonly accountTitle: string;
  readonly wishlistTitle: string;
  readonly loyaltyTitle: string;
  readonly subscriptionsTitle: string;
  readonly redeemPointsBtn: string;
  readonly trackingTimelineTitle: string;
  readonly invoicesTitle: string;
  readonly loadInvoicesBtn: string;
  readonly printInvoiceBtn: string;
  readonly giftCardLabel: string;
  readonly checkGiftCardBtn: string;
  readonly currencyLabel: string;
  readonly gdprTitle: string;
  readonly gdprExportBtn: string;
  readonly gdprDeleteBtn: string;
  readonly noResults: string;
}

const MESSAGES: Readonly<Record<StorefrontLocaleKey, StorefrontMessages>> = {
  "en-US": {
    navHome: "Storefront",
    navSearch: "Search",
    navCheckout: "Checkout",
    navTrackOrder: "Track Order",
    navAccount: "Account",
    searchPlaceholder: "Search products, SKUs, or materials...",
    searchSubmit: "Search",
    inStockOnly: "In stock only",
    sortLabel: "Sort",
    sortRelevance: "Relevance",
    sortPriceAsc: "Price: Low to High",
    sortPriceDesc: "Price: High to Low",
    sortNewest: "Newest",
    addToCart: "Add to Cart",
    outOfStock: "Out of Stock",
    viewProduct: "View Details",
    freeShippingUnlocked: "Free shipping unlocked on this channel",
    freeShippingRemaining: "Add {amount} more for free shipping",
    checkoutTitle: "Express Checkout (Guest or Member)",
    checkoutStepContact: "1. Contact & Delivery Address",
    checkoutStepShipping: "2. Shipping Method & Voucher",
    checkoutStepPayment: "3. Payment & Confirmation",
    guestEmailLabel: "Email for Order Receipt & Tracking",
    quoteShippingBtn: "Calculate Live Shipping Rates",
    applyVoucherBtn: "Apply Voucher",
    preparePaymentBtn: "Prepare Payment Intent",
    completeOrderBtn: "Complete Order",
    lookupTitle: "Guest Order Tracking & Claim",
    lookupSubmit: "Track Order",
    claimOrderTitle: "Convert Guest Order to Member Account",
    claimOrderBtn: "Create Account & Claim Orders",
    accountTitle: "Member Account, VIP Loyalty & Privacy",
    wishlistTitle: "Saved Wishlist",
    loyaltyTitle: "VIP Loyalty Tier & Points Redemption",
    subscriptionsTitle: "Auto-Replenishment Subscriptions",
    redeemPointsBtn: "Redeem Points to Store Credit",
    trackingTimelineTitle: "Live Parcel Tracking Timeline",
    invoicesTitle: "Invoices & Credit Notes",
    loadInvoicesBtn: "Load My Invoices",
    printInvoiceBtn: "Print / PDF",
    giftCardLabel: "Gift Card Code",
    checkGiftCardBtn: "Check Balance",
    currencyLabel: "Currency",
    gdprTitle: "Privacy & GDPR Data Controls",
    gdprExportBtn: "Export My Data (JSON)",
    gdprDeleteBtn: "Anonymize My Account",
    noResults: "No matching products found for this filter.",
  },
  "zh-CN": {
    navHome: "品牌首页",
    navSearch: "搜索",
    navCheckout: "结账",
    navTrackOrder: "订单追踪",
    navAccount: "会员中心",
    searchPlaceholder: "搜索商品名称、SKU 或材质...",
    searchSubmit: "搜索",
    inStockOnly: "仅看现货",
    sortLabel: "排序",
    sortRelevance: "综合相关度",
    sortPriceAsc: "价格从低到高",
    sortPriceDesc: "价格从高到低",
    sortNewest: "最新上架",
    addToCart: "加入购物车",
    outOfStock: "暂时缺货",
    viewProduct: "查看详情",
    freeShippingUnlocked: "已享本站点满额免邮",
    freeShippingRemaining: "再购 {amount} 即可享免邮",
    checkoutTitle: "极速结账 (支持访客免登录与会员)",
    checkoutStepContact: "1. 联系邮箱与收货地址",
    checkoutStepShipping: "2. 运费方案与优惠券",
    checkoutStepPayment: "3. 支付与成单",
    guestEmailLabel: "接收订单回执与查单链接的邮箱",
    quoteShippingBtn: "实时计算运费",
    applyVoucherBtn: "使用优惠券",
    preparePaymentBtn: "生成支付单",
    completeOrderBtn: "确认完成支付",
    lookupTitle: "访客订单追踪与一键转会员",
    lookupSubmit: "查询订单",
    claimOrderTitle: "将访客订单绑定至会员账号",
    claimOrderBtn: "创建账号并认领订单",
    accountTitle: "会员中心、VIP 积分与隐私数据",
    wishlistTitle: "我的心愿单",
    loyaltyTitle: "VIP 会员等级与积分兑换储值",
    subscriptionsTitle: "周期自动补货订阅",
    redeemPointsBtn: "积分兑换储值余额",
    trackingTimelineTitle: "实时物流包裹轨迹",
    invoicesTitle: "发票与贷项通知单",
    loadInvoicesBtn: "加载我的发票",
    printInvoiceBtn: "打印 / 导出 PDF",
    giftCardLabel: "礼品卡码",
    checkGiftCardBtn: "查询余额",
    currencyLabel: "显示币种",
    gdprTitle: "GDPR 隐私导出与账号匿名化",
    gdprExportBtn: "导出个人数据 (JSON)",
    gdprDeleteBtn: "匿名化注销账号",
    noResults: "当前筛选条件下暂无匹配商品。",
  },
  "de-DE": {
    navHome: "Startseite",
    navSearch: "Suche",
    navCheckout: "Kasse",
    navTrackOrder: "Sendungsverfolgung",
    navAccount: "Konto",
    searchPlaceholder: "Produkte, SKUs oder Materialien suchen...",
    searchSubmit: "Suchen",
    inStockOnly: "Nur auf Lager",
    sortLabel: "Sortieren",
    sortRelevance: "Relevanz",
    sortPriceAsc: "Preis aufsteigend",
    sortPriceDesc: "Preis absteigend",
    sortNewest: "Neueste",
    addToCart: "In den Warenkorb",
    outOfStock: "Ausverkauft",
    viewProduct: "Details ansehen",
    freeShippingUnlocked: "Kostenloser Versand freigeschaltet",
    freeShippingRemaining: "Noch {amount} bis zum kostenlosen Versand",
    checkoutTitle: "Express-Kasse (Gast oder Mitglied)",
    checkoutStepContact: "1. Kontakt & Lieferadresse",
    checkoutStepShipping: "2. Versandart & Gutschein",
    checkoutStepPayment: "3. Zahlung & Bestaetigung",
    guestEmailLabel: "E-Mail fuer Bestellbestaetigung",
    quoteShippingBtn: "Versandkosten berechnen",
    applyVoucherBtn: "Gutschein einloesen",
    preparePaymentBtn: "Zahlung vorbereiten",
    completeOrderBtn: "Bestellung abschliessen",
    lookupTitle: "Gastbestellung verfolgen & verknuepfen",
    lookupSubmit: "Bestellung pruefen",
    claimOrderTitle: "Gastbestellung in Konto umwandeln",
    claimOrderBtn: "Konto erstellen & Bestellungen uebernehmen",
    accountTitle: "Kundenkonto, VIP-Punkte & Datenschutz",
    wishlistTitle: "Gespeicherte Wunschliste",
    loyaltyTitle: "VIP-Treuepunkte & Guthaben-Einloesung",
    subscriptionsTitle: "Regelmaessige Abonnements",
    redeemPointsBtn: "Punkte in Guthaben einloesen",
    trackingTimelineTitle: "Live-Sendungsverfolgung",
    invoicesTitle: "Rechnungen & Gutschriften",
    loadInvoicesBtn: "Rechnungen laden",
    printInvoiceBtn: "Drucken / PDF",
    giftCardLabel: "Geschenkkartencode",
    checkGiftCardBtn: "Guthaben pruefen",
    currencyLabel: "Waehrung",
    gdprTitle: "DSGVO Datenexport & Loeschung",
    gdprExportBtn: "Meine Daten exportieren (JSON)",
    gdprDeleteBtn: "Konto anonymisieren",
    noResults: "Keine passenden Produkte gefunden.",
  },
  "ja-JP": {
    navHome: "ホーム",
    navSearch: "検索",
    navCheckout: "チェックアウト",
    navTrackOrder: "注文追跡",
    navAccount: "アカウント",
    searchPlaceholder: "商品名、SKU、素材で検索...",
    searchSubmit: "検索",
    inStockOnly: "在庫ありのみ",
    sortLabel: "並び替え",
    sortRelevance: "関連度順",
    sortPriceAsc: "価格が安い順",
    sortPriceDesc: "価格が高い順",
    sortNewest: "新着順",
    addToCart: "カートに追加",
    outOfStock: "在庫切れ",
    viewProduct: "詳細を見る",
    freeShippingUnlocked: "送料無料が適用されています",
    freeShippingRemaining: "あと {amount} で送料無料",
    checkoutTitle: "エクスプレスチェックアウト (ゲスト / 会員)",
    checkoutStepContact: "1. 連絡先と配送先住所",
    checkoutStepShipping: "2. 配送方法とクーポン",
    checkoutStepPayment: "3. お支払いと注文確定",
    guestEmailLabel: "注文確認・追跡用メールアドレス",
    quoteShippingBtn: "配送料を計算",
    applyVoucherBtn: "クーポンを適用",
    preparePaymentBtn: "決済を準備",
    completeOrderBtn: "注文を確定する",
    lookupTitle: "ゲスト注文の追跡とアカウント連携",
    lookupSubmit: "注文を検索",
    claimOrderTitle: "ゲスト注文を会員アカウントへ統合",
    claimOrderBtn: "アカウント作成して注文を連携",
    accountTitle: "会員アカウント・VIP ポイント・プライバシー",
    wishlistTitle: "お気に入りリスト",
    loyaltyTitle: "VIP ロイヤルティ・ポイント交換",
    subscriptionsTitle: "定期購入・自動お届けプラン",
    redeemPointsBtn: "ストアクレジットへ交換",
    trackingTimelineTitle: "リアルタイム配送タイムライン",
    invoicesTitle: "請求書・クレジットノート",
    loadInvoicesBtn: "請求書を読み込む",
    printInvoiceBtn: "印刷 / PDF",
    giftCardLabel: "ギフトカードコード",
    checkGiftCardBtn: "残高照会",
    currencyLabel: "表示通貨",
    gdprTitle: "プライバシー・GDPR データ管理",
    gdprExportBtn: "個人データをエクスポート (JSON)",
    gdprDeleteBtn: "アカウントを匿名化削除",
    noResults: "条件に一致する商品が見つかりませんでした。",
  },
};

export function resolveStorefrontLocaleKey(raw?: string | null): StorefrontLocaleKey {
  const lower = (raw ?? "en-US").trim().toLowerCase();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("de")) return "de-DE";
  if (lower.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export function getStorefrontMessages(locale?: string | null): StorefrontMessages {
  return MESSAGES[resolveStorefrontLocaleKey(locale)];
}

const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND", "CLP"]);
const THREE_DECIMAL_CURRENCIES = new Set(["KWD", "BHD", "OMR", "JOD", "TND"]);

export function formatBigIntMoney(minorUnits: bigint | string | number, currencyCode: string): string {
  const code = currencyCode.trim().toUpperCase();
  const value = typeof minorUnits === "bigint" ? minorUnits : BigInt(String(minorUnits || "0"));
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const symbol =
    code === "USD" ? "$" : code === "EUR" ? "€" : code === "GBP" ? "£" : code === "JPY" || code === "CNY" ? "¥" : `${code} `;

  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return `${neg ? "-" : ""}${symbol}${abs.toString()}`;
  }
  const decimals = THREE_DECIMAL_CURRENCIES.has(code) ? 3 : 2;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${symbol}${whole.toString()}.${frac}`;
}
