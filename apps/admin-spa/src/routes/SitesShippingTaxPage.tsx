import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";
import { formatMinorUnits, parseDecimalToMinorUnits } from "../lib/money.ts";

type SettingsTab = "sites" | "shipping" | "tax" | "fx" | "email";

export function SitesShippingTaxPage({
  rpc,
  initialTab = "sites",
}: {
  readonly rpc: AdminRpcClient;
  readonly initialTab?: SettingsTab;
}) {
  const queryClient = useQueryClient();
  const sitesCaptionId = useId();
  const shippingCaptionId = useId();
  const taxCaptionId = useId();
  const fxCaptionId = useId();
  const notifyCaptionId = useId();

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [shipDialogOpen, setShipDialogOpen] = useState(false);
  const [taxDialogOpen, setTaxDialogOpen] = useState(false);
  const [fxDialogOpen, setFxDialogOpen] = useState(false);
  const [siteDialogSlug, setSiteDialogSlug] = useState<string | null>(null);
  const [fxBase, setFxBase] = useState("USD");
  const [fxQuote, setFxQuote] = useState("EUR");
  const [fxRateMicros, setFxRateMicros] = useState("925000");

  // Site i18n/host form
  const [siteDefaultLocale, setSiteDefaultLocale] = useState("en-US");
  const [siteSupportedLocales, setSiteSupportedLocales] = useState("en-US, zh-CN, de-DE, ja-JP");
  const [sitePrimaryHost, setSitePrimaryHost] = useState("");
  const [siteFreeShipMajor, setSiteFreeShipMajor] = useState("100.00");

  // Shipping method form
  const [shipChannel, setShipChannel] = useState("us-retail");
  const [shipCode, setShipCode] = useState("standard-ground");
  const [shipCarrier, setShipCarrier] = useState("UPS");
  const [shipService, setShipService] = useState("UPS Ground");
  const [shipCountries, setShipCountries] = useState("US");
  const [shipPricingType, setShipPricingType] = useState<
    "FLAT" | "WEIGHT_TIERED" | "ORDER_VALUE_TIERED"
  >("FLAT");
  const [shipBaseMajor, setShipBaseMajor] = useState("8.99");
  const [shipFreeMinMajor, setShipFreeMinMajor] = useState("100.00");

  // Tax rate form
  const [taxChannel, setTaxChannel] = useState("us-retail");
  const [taxCountry, setTaxCountry] = useState("US");
  const [taxRegion, setTaxRegion] = useState("CA");
  const [taxPostal, setTaxPostal] = useState("941");
  const [taxClassSlug, setTaxClassSlug] = useState("STANDARD");
  const [taxRateBps, setTaxRateBps] = useState("863");
  const [taxShipping, setTaxShipping] = useState(false);

  // Test email form
  const [testRecipient, setTestRecipient] = useState("ops@example.com");
  const [testLocale, setTestLocale] = useState("en-US");

  const channelsQuery = useQuery({
    queryKey: ["channels", "listAll"],
    queryFn: () => rpc.channels.list(true),
  });
  const shippingQuery = useQuery({
    queryKey: ["shipping", "listMethods"],
    queryFn: () => rpc.shipping.listMethods(undefined, true),
  });
  const taxRatesQuery = useQuery({
    queryKey: ["tax", "listRates"],
    queryFn: () => rpc.tax.listRates(undefined, true),
  });
  const deliveriesQuery = useQuery({
    queryKey: ["notifications", "listDeliveries"],
    queryFn: () => rpc.notifications.listDeliveries(30),
  });
  const fxRatesQuery = useQuery({
    queryKey: ["fx", "listRates"],
    queryFn: () => rpc.fx.listRates(),
  });

  const updateSiteMutation = useMutation({
    mutationFn: () =>
      rpc.sites.updateChannelConfig({
        slug: siteDialogSlug!,
        defaultLocale: siteDefaultLocale.trim(),
        supportedLocales: siteSupportedLocales
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        primaryHost: sitePrimaryHost.trim() || null,
        freeShippingThresholdMinor: siteFreeShipMajor.trim()
          ? parseDecimalToMinorUnits(siteFreeShipMajor, "USD").toString()
          : null,
      }),
    onSuccess: () => {
      setStatusMessage(`Updated multi-site config for channel "${siteDialogSlug}"`);
      setSiteDialogSlug(null);
      void queryClient.invalidateQueries({ queryKey: ["channels"] });
    },
    onError: (err) => {
      setStatusMessage(`Site update failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const upsertShippingMutation = useMutation({
    mutationFn: () =>
      rpc.shipping.upsertMethod({
        channelSlug: shipChannel.trim().toLowerCase(),
        code: shipCode.trim().toLowerCase(),
        carrier: shipCarrier.trim(),
        serviceName: shipService.trim(),
        countries: shipCountries
          .split(",")
          .map((c) => c.trim().toUpperCase())
          .filter(Boolean),
        pricingType: shipPricingType,
        baseAmountMinor: parseDecimalToMinorUnits(shipBaseMajor, "USD").toString(),
        freeShippingMinOrderMinor: shipFreeMinMajor.trim()
          ? parseDecimalToMinorUnits(shipFreeMinMajor, "USD").toString()
          : null,
        isActive: true,
      }),
    onSuccess: (m) => {
      setStatusMessage(`Saved shipping method ${m.code} (${m.carrier} ${m.serviceName})`);
      setShipDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["shipping"] });
    },
    onError: (err) => {
      setStatusMessage(`Shipping save failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const upsertTaxMutation = useMutation({
    mutationFn: () =>
      rpc.tax.upsertRate({
        channelSlug: taxChannel.trim().toLowerCase(),
        countryCode: taxCountry.trim().toUpperCase(),
        regionCode: taxRegion.trim().toUpperCase() || null,
        postalPrefix: taxPostal.trim().toUpperCase() || null,
        taxClassSlug: taxClassSlug.trim().toUpperCase() || "STANDARD",
        rateBps: Number.parseInt(taxRateBps, 10) || 0,
        taxShipping,
        isActive: true,
      }),
    onSuccess: (r) => {
      setStatusMessage(
        `Saved tax rule ${r.countryCode}${r.regionCode ? `/${r.regionCode}` : ""} (${r.rateBps / 100}%)`
      );
      setTaxDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["tax"] });
    },
    onError: (err) => {
      setStatusMessage(`Tax rate save failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const sendTestEmailMutation = useMutation({
    mutationFn: () =>
      rpc.notifications.sendTest({
        recipient: testRecipient.trim(),
        locale: testLocale,
      }),
    onSuccess: (d) => {
      setStatusMessage(
        `Sent test email to ${d.recipient} via ${d.providerId} (status: ${d.status})`
      );
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
    onError: (err) => {
      setStatusMessage(`Test email failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const upsertFxMutation = useMutation({
    mutationFn: () =>
      rpc.fx.upsertRate({
        baseCurrency: fxBase.trim().toUpperCase(),
        quoteCurrency: fxQuote.trim().toUpperCase(),
        rateMicros: fxRateMicros.trim(),
        source: "ADMIN_STUDIO",
      }),
    onSuccess: (r) => {
      setStatusMessage(`Saved FX rate ${r.baseCurrency}/${r.quoteCurrency} = ${Number(r.rateMicros) / 1_000_000}`);
      setFxDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["fx"] });
    },
    onError: (err) => {
      setStatusMessage(`FX save failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function handleFxSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    upsertFxMutation.mutate();
  }

  function handleSiteSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    updateSiteMutation.mutate();
  }
  function handleShipSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    upsertShippingMutation.mutate();
  }
  function handleTaxSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    upsertTaxMutation.mutate();
  }

  const channels = channelsQuery.data ?? [];
  const shippingMethods = shippingQuery.data ?? [];
  const taxRates = taxRatesQuery.data ?? [];
  const fxRates = fxRatesQuery.data ?? [];
  const deliveries = deliveriesQuery.data ?? [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Global Sites, Shipping, Tax &amp; Email Channels</h1>
          <p>
            Configure multi-site locales &amp; host bindings, table-driven shipping rates,
            destination tax matrices, and zero-dep transactional email delivery.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setShipDialogOpen(true)}
          >
            Add Shipping Method
          </button>
          <button type="button" className="btn" onClick={() => setTaxDialogOpen(true)}>
            Add Tax Rule
          </button>
          <button type="button" className="btn" onClick={() => setFxDialogOpen(true)}>
            Add FX Rate
          </button>
        </div>
      </header>

      {statusMessage ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusMessage}
        </div>
      ) : null}

      <section className="list-card" aria-label="Global sites and policy workspace">
      <div className="tab-bar" role="tablist" aria-label="Global sites and policy sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "sites"}
          className={activeTab === "sites" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("sites")}
        >
          Global Sites ({channels.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "shipping"}
          className={activeTab === "shipping" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("shipping")}
        >
          Shipping ({shippingMethods.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "tax"}
          className={activeTab === "tax" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("tax")}
        >
          Tax Rules ({taxRates.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "fx"}
          className={activeTab === "fx" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("fx")}
        >
          FX Rates ({fxRates.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "email"}
          className={activeTab === "email" ? "tab-pill active" : "tab-pill"}
          onClick={() => setActiveTab("email")}
        >
          Email &amp; Logs ({deliveries.length})
        </button>
      </div>

      {activeTab === "sites" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={sitesCaptionId}
      >
        <table className="data-table">
          <caption id={sitesCaptionId}>Global Channels &amp; Localized Sites</caption>
          <thead>
            <tr>
              <th scope="col">Channel</th>
              <th scope="col">Currency &amp; Tax Mode</th>
              <th scope="col">Locales &amp; Host</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {channels.map((ch) => (
              <tr key={ch.slug}>
                <th scope="row">
                  <div>{ch.name}</div>
                  <div className="mono" style={{ fontSize: "0.75rem", opacity: 0.75 }}>
                    {ch.slug}
                  </div>
                </th>
                <td className="mono">
                  {ch.currencyCode} · {ch.taxInclusionMode}
                </td>
                <td className="mono">
                  {(ch.supportedLocales ?? [ch.defaultLocale ?? "en-US"]).join(", ")}
                  {ch.primaryHost ? ` · ${ch.primaryHost}` : ""}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setSiteDialogSlug(ch.slug);
                      setSiteDefaultLocale(ch.defaultLocale ?? "en-US");
                      setSiteSupportedLocales(
                        (ch.supportedLocales ?? [ch.defaultLocale ?? "en-US"]).join(", ")
                      );
                      setSitePrimaryHost(ch.primaryHost ?? "");
                    }}
                  >
                    Configure Site
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "shipping" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={shippingCaptionId}
      >
        <table className="data-table">
          <caption id={shippingCaptionId}>Table-Driven Shipping Methods</caption>
          <thead>
            <tr>
              <th scope="col">Code &amp; Carrier</th>
              <th scope="col">Channel &amp; Countries</th>
              <th scope="col">Pricing Model</th>
              <th scope="col">Free Threshold</th>
            </tr>
          </thead>
          <tbody>
            {shippingMethods.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  DEFAULT_POLICY
                </th>
                <td colSpan={3}>No custom shipping methods yet (using channel default freight).</td>
              </tr>
            ) : (
              shippingMethods.map((m) => (
                <tr key={m.id}>
                  <th scope="row">
                    <div>
                      {m.carrier} — {m.serviceName}
                    </div>
                    <div className="mono" style={{ fontSize: "0.75rem", opacity: 0.75 }}>
                      {m.code}
                    </div>
                  </th>
                  <td className="mono">
                    {m.channelSlug} · {m.countries.join(", ") || "*"}
                  </td>
                  <td className="mono">
                    {m.pricingType} ({formatMinorUnits(m.baseAmountMinor, "USD")})
                  </td>
                  <td className="mono">
                    {m.freeShippingMinOrderMinor
                      ? formatMinorUnits(m.freeShippingMinOrderMinor, "USD")
                      : "None"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "tax" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={taxCaptionId}
      >
        <table className="data-table">
          <caption id={taxCaptionId}>Destination &amp; Product-Class Tax Matrix</caption>
          <thead>
            <tr>
              <th scope="col">Jurisdiction</th>
              <th scope="col">Channel &amp; Class</th>
              <th scope="col">Rate</th>
              <th scope="col">Tax Shipping</th>
            </tr>
          </thead>
          <tbody>
            {taxRates.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  DEFAULT_POLICY
                </th>
                <td colSpan={3}>No custom destination tax rates yet (using channel defaults).</td>
              </tr>
            ) : (
              taxRates.map((r) => (
                <tr key={r.id}>
                  <th scope="row" className="mono">
                    {r.countryCode}
                    {r.regionCode ? ` / ${r.regionCode}` : ""}
                    {r.postalPrefix ? ` (${r.postalPrefix}*)` : ""}
                  </th>
                  <td className="mono">
                    {r.channelSlug} · {r.taxClassSlug}
                  </td>
                  <td className="mono">{(r.rateBps / 100).toFixed(2)}%</td>
                  <td>
                    <span className={`badge ${r.taxShipping ? "badge-ok" : ""}`}>
                      {r.taxShipping ? "YES" : "NO"}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "fx" ? (
      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={fxCaptionId}
      >
        <table className="data-table">
          <caption id={fxCaptionId}>Multi-Currency FX Exchange Rates (Micro-Unit Exact BigInt)</caption>
          <thead>
            <tr>
              <th scope="col">Pair</th>
              <th scope="col">Exchange Rate</th>
              <th scope="col">Micros</th>
              <th scope="col">Source</th>
            </tr>
          </thead>
          <tbody>
            {fxRates.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_FX_RATES
                </th>
                <td colSpan={3}>No multi-currency FX exchange rates configured yet.</td>
              </tr>
            ) : (
              fxRates.map((fx) => (
                <tr key={`${fx.baseCurrency}-${fx.quoteCurrency}`}>
                  <th scope="row" className="mono">
                    {fx.baseCurrency} / {fx.quoteCurrency}
                  </th>
                  <td className="mono">{(Number(fx.rateMicros) / 1_000_000).toFixed(6)}</td>
                  <td className="mono">{fx.rateMicros}</td>
                  <td>
                    <span className="badge">{fx.source}</span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      ) : null}

      {activeTab === "email" ? (
      <section className="list-card-body">
        <h2>Transactional Email Channel Test &amp; Delivery Audit</h2>
        <div className="form-grid" style={{ marginTop: "0.75rem" }}>
          <div className="field">
            <label htmlFor="em-to">Test Recipient Email</label>
            <input
              id="em-to"
              type="email"
              value={testRecipient}
              onChange={(e) => setTestRecipient(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="em-loc">Template Locale</label>
            <select
              id="em-loc"
              value={testLocale}
              onChange={(e) => setTestLocale(e.target.value)}
            >
              <option value="en-US">en-US</option>
              <option value="zh-CN">zh-CN</option>
              <option value="de-DE">de-DE</option>
              <option value="ja-JP">ja-JP</option>
            </select>
          </div>
          <div className="btn-row" style={{ alignItems: "end" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={sendTestEmailMutation.isPending}
              onClick={() => sendTestEmailMutation.mutate()}
            >
              Send Test Email
            </button>
          </div>
        </div>

        <div
          style={{ marginTop: "1rem" }}
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby={notifyCaptionId}
        >
          <table className="data-table">
            <caption id={notifyCaptionId}>Recent Notification Deliveries</caption>
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">Recipient &amp; Locale</th>
                <th scope="col">Provider</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.length === 0 ? (
                <tr>
                  <th scope="row" className="mono">
                    NO_DELIVERIES
                  </th>
                  <td colSpan={3}>No email deliveries recorded yet.</td>
                </tr>
              ) : (
                deliveries.map((d) => (
                  <tr key={d.id}>
                    <th scope="row" className="mono">
                      {d.eventType}
                    </th>
                    <td className="mono">
                      {d.recipient} ({d.locale})
                    </td>
                    <td className="mono">{d.providerId}</td>
                    <td>
                      <span
                        className={`badge ${
                          d.status === "SENT"
                            ? "badge-ok"
                            : d.status === "SKIPPED"
                              ? "badge-warn"
                              : "badge-danger"
                        }`}
                      >
                        {d.status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
      ) : null}
      </section>

      <LightDismissDialog
        open={Boolean(siteDialogSlug)}
        title={`Configure Site · ${siteDialogSlug ?? ""}`}
        onClose={() => setSiteDialogSlug(null)}
      >
        <form onSubmit={handleSiteSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="sc-def">Default Locale</label>
            <input
              id="sc-def"
              value={siteDefaultLocale}
              onChange={(e) => setSiteDefaultLocale(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="sc-locs">Supported Locales (comma-separated)</label>
            <input
              id="sc-locs"
              value={siteSupportedLocales}
              onChange={(e) => setSiteSupportedLocales(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="sc-host">Primary Domain Host (Optional)</label>
            <input
              id="sc-host"
              value={sitePrimaryHost}
              onChange={(e) => setSitePrimaryHost(e.target.value)}
              placeholder="eu.brand.com"
            />
          </div>
          <div className="field">
            <label htmlFor="sc-free">Channel Free-Shipping Threshold (Major)</label>
            <input
              id="sc-free"
              value={siteFreeShipMajor}
              onChange={(e) => setSiteFreeShipMajor(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={updateSiteMutation.isPending}
            >
              Save Site Configuration
            </button>
          </div>
        </form>
      </LightDismissDialog>

      <LightDismissDialog
        open={shipDialogOpen}
        title="Add or Update Shipping Method"
        onClose={() => setShipDialogOpen(false)}
      >
        <form onSubmit={handleShipSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="sm-ch">Channel Slug</label>
            <input id="sm-ch" value={shipChannel} onChange={(e) => setShipChannel(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="sm-code">Method Code</label>
            <input id="sm-code" value={shipCode} onChange={(e) => setShipCode(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="sm-car">Carrier</label>
            <input id="sm-car" value={shipCarrier} onChange={(e) => setShipCarrier(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="sm-srv">Service Name</label>
            <input id="sm-srv" value={shipService} onChange={(e) => setShipService(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="sm-ctry">Countries (comma-separated or *)</label>
            <input id="sm-ctry" value={shipCountries} onChange={(e) => setShipCountries(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="sm-type">Pricing Type</label>
            <select
              id="sm-type"
              value={shipPricingType}
              onChange={(e) =>
                setShipPricingType(
                  e.target.value as "FLAT" | "WEIGHT_TIERED" | "ORDER_VALUE_TIERED"
                )
              }
            >
              <option value="FLAT">FLAT</option>
              <option value="WEIGHT_TIERED">WEIGHT_TIERED</option>
              <option value="ORDER_VALUE_TIERED">ORDER_VALUE_TIERED</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="sm-base">Base Rate (Major)</label>
            <input id="sm-base" value={shipBaseMajor} onChange={(e) => setShipBaseMajor(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="sm-free">Free Shipping Min Order (Optional Major)</label>
            <input id="sm-free" value={shipFreeMinMajor} onChange={(e) => setShipFreeMinMajor(e.target.value)} />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertShippingMutation.isPending}
            >
              Save Shipping Method
            </button>
          </div>
        </form>
      </LightDismissDialog>

      <LightDismissDialog
        open={taxDialogOpen}
        title="Add or Update Destination Tax Rule"
        onClose={() => setTaxDialogOpen(false)}
      >
        <form onSubmit={handleTaxSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="tx-ch">Channel Slug</label>
            <input id="tx-ch" value={taxChannel} onChange={(e) => setTaxChannel(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="tx-ctry">Country Code (ISO-2 or *)</label>
            <input id="tx-ctry" value={taxCountry} onChange={(e) => setTaxCountry(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="tx-reg">Region / State Code (Optional)</label>
            <input id="tx-reg" value={taxRegion} onChange={(e) => setTaxRegion(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="tx-post">Postal Prefix (Optional)</label>
            <input id="tx-post" value={taxPostal} onChange={(e) => setTaxPostal(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="tx-cls">Tax Class Slug</label>
            <input id="tx-cls" value={taxClassSlug} onChange={(e) => setTaxClassSlug(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="tx-bps">Rate (Basis Points, e.g. 863 = 8.63%)</label>
            <input
              id="tx-bps"
              type="number"
              min={0}
              max={10000}
              value={taxRateBps}
              onChange={(e) => setTaxRateBps(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="tx-ship">
              <input
                id="tx-ship"
                type="checkbox"
                checked={taxShipping}
                onChange={(e) => setTaxShipping(e.target.checked)}
              />{" "}
              Apply Tax to Shipping Charges
            </label>
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertTaxMutation.isPending}
            >
              Save Tax Rule
            </button>
          </div>
        </form>
      </LightDismissDialog>
      <LightDismissDialog
        open={fxDialogOpen}
        title="Add or Update Multi-Currency FX Rate"
        onClose={() => setFxDialogOpen(false)}
      >
        <form onSubmit={handleFxSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="fx-base">Base Currency (ISO-3)</label>
            <input id="fx-base" value={fxBase} onChange={(e) => setFxBase(e.target.value.toUpperCase())} required maxLength={3} />
          </div>
          <div className="field">
            <label htmlFor="fx-quote">Quote Currency (ISO-3)</label>
            <input id="fx-quote" value={fxQuote} onChange={(e) => setFxQuote(e.target.value.toUpperCase())} required maxLength={3} />
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="fx-micros">Rate in Micros (1000000 = 1.000000)</label>
            <input id="fx-micros" value={fxRateMicros} onChange={(e) => setFxRateMicros(e.target.value)} required pattern="\d+" />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button type="submit" className="btn btn-primary" disabled={upsertFxMutation.isPending}>
              Save FX Rate
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
