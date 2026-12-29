import { useId, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";
import { formatMinorUnits, parseDecimalToMinorUnits } from "../lib/money.ts";

export function CatalogMediaPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const productsCaptionId = useId();
  const mediaCaptionId = useId();

  const [searchText, setSearchText] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [productDialogOpen, setProductDialogOpen] = useState(false);
  const [translationProductId, setTranslationProductId] = useState<string | null>(null);
  const [mediaProductId, setMediaProductId] = useState<string | null>(null);

  // Product form
  const [slug, setSlug] = useState("kronos-pro-75");
  const [name, setName] = useState("Kronos Pro 75 Mechanical Keyboard");
  const [description, setDescription] = useState("CNC machined anodized aluminum wireless keyboard");
  const [taxClassSlug, setTaxClassSlug] = useState("STANDARD");
  const [sku, setSku] = useState("KR-PRO75-BLK");
  const [variantName, setVariantName] = useState("Matte Black / Tactile");
  const [weightGrams, setWeightGrams] = useState("1150");
  const [channelSlug, setChannelSlug] = useState("us-retail");
  const [priceMajor, setPriceMajor] = useState("199.00");
  const [costMajor, setCostMajor] = useState("85.00");
  const [isPublished, setIsPublished] = useState(true);

  // Translation form
  const [transLocale, setTransLocale] = useState("zh-CN");
  const [transName, setTransName] = useState("");
  const [transDesc, setTransDesc] = useState("");

  // Media presign + register form
  const [mediaFilename, setMediaFilename] = useState("hero-shot.webp");
  const [mediaMimeType, setMediaMimeType] = useState("image/webp");
  const [mediaAltText, setMediaAltText] = useState("Product hero studio photograph");
  const [presignPreview, setPresignPreview] = useState<{
    providerId: string;
    storageKey: string;
    uploadUrl: string;
    publicUrl: string;
  } | null>(null);

  const productsQuery = useQuery({
    queryKey: ["catalogAdmin", "listProducts", searchText],
    queryFn: () => rpc.catalogAdmin.listProducts({ q: searchText.trim() || undefined, limit: 50 }),
  });

  const mediaQuery = useQuery({
    queryKey: ["media", "listAssets", mediaProductId],
    queryFn: () => rpc.media.listAssets(mediaProductId ?? undefined),
  });

  const upsertProductMutation = useMutation({
    mutationFn: () =>
      rpc.catalogAdmin.upsertProduct({
        slug: slug.trim().toLowerCase(),
        name: name.trim(),
        description: description.trim(),
        taxClassSlug: taxClassSlug.trim().toUpperCase() || "STANDARD",
        variant: {
          sku: sku.trim(),
          name: variantName.trim(),
          weightGrams: Number.parseInt(weightGrams, 10) || 0,
        },
        channelListing: {
          channelSlug: channelSlug.trim().toLowerCase(),
          priceAmount: parseDecimalToMinorUnits(priceMajor, "USD").toString(),
          costAmount: costMajor.trim()
            ? parseDecimalToMinorUnits(costMajor, "USD").toString()
            : null,
          isPublished,
        },
      }),
    onSuccess: (prod) => {
      setStatusMessage(
        `Saved product "${prod.name}" (${prod.slug}) and refreshed storefront search projection`
      );
      setProductDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["catalogAdmin"] });
    },
    onError: (err) => {
      setStatusMessage(`Product save failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const saveTranslationMutation = useMutation({
    mutationFn: () =>
      rpc.i18n.upsertTranslation({
        entityType: "PRODUCT",
        entityId: translationProductId!,
        locale: transLocale,
        fields: {
          ...(transName.trim() ? { name: transName.trim() } : {}),
          ...(transDesc.trim() ? { description: transDesc.trim() } : {}),
        },
      }),
    onSuccess: () => {
      setStatusMessage(`Saved ${transLocale} product translation & re-indexed multilingual search`);
      setTranslationProductId(null);
      setTransName("");
      setTransDesc("");
    },
    onError: (err) => {
      setStatusMessage(
        `Translation save failed: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  const presignMutation = useMutation({
    mutationFn: () =>
      rpc.media.createPresignedUpload({
        filename: mediaFilename.trim(),
        mimeType: mediaMimeType.trim(),
        maxBytes: 10 * 1024 * 1024,
        prefix: "catalog",
      }),
    onSuccess: (signed) => {
      setPresignPreview(signed);
      setStatusMessage(
        `Generated ${signed.providerId} presigned upload URL for ${signed.storageKey}`
      );
    },
    onError: (err) => {
      setStatusMessage(`Presign failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const registerMediaMutation = useMutation({
    mutationFn: () => {
      if (!presignPreview) throw new Error("Generate a presigned upload URL first");
      return rpc.media.registerAsset({
        storageKey: presignPreview.storageKey,
        publicUrl: presignPreview.publicUrl,
        mimeType: mediaMimeType.trim(),
        byteSize: "128000",
        productId: mediaProductId ?? undefined,
        altText: mediaAltText.trim() || undefined,
        isPrimary: true,
      });
    },
    onSuccess: (asset) => {
      setStatusMessage(`Registered media asset ${asset.assetId} (${asset.storageKey})`);
      setPresignPreview(null);
      void queryClient.invalidateQueries({ queryKey: ["media"] });
      void queryClient.invalidateQueries({ queryKey: ["catalogAdmin"] });
    },
    onError: (err) => {
      setStatusMessage(`Media registration failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function handleProductSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    upsertProductMutation.mutate();
  }

  function handleTranslationSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    saveTranslationMutation.mutate();
  }

  const products = productsQuery.data ?? [];
  const mediaAssets = mediaQuery.data ?? [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Catalog, Multi-Channel Pricing &amp; Media</h1>
          <p>
            Manage B2C products, variants, channel prices, cost floors, tax classes,
            multilingual translations, and S3/R2 SigV4 media assets directly in PostgreSQL.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setProductDialogOpen(true)}
          >
            Create / Edit Product
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void productsQuery.refetch();
              void mediaQuery.refetch();
            }}
          >
            Refresh Catalog
          </button>
        </div>
      </header>

      {statusMessage ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusMessage}
        </div>
      ) : null}

      <div className="card" style={{ marginTop: "1rem" }}>
        <div className="field" style={{ maxInlineSize: "24rem" }}>
          <label htmlFor="cat-search">Filter Products by Name or Slug</label>
          <input
            id="cat-search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="e.g. kronos-pro-75"
          />
        </div>
      </div>

      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={productsCaptionId}
      >
        <table
          className="data-table"
          style={
            {
              "--col-2": '"Tax Class"',
              "--col-3": '"Variants & Channel Prices"',
              "--col-4": '"Media"',
              "--col-5": '"Actions"',
            } as CSSProperties
          }
        >
          <caption id={productsCaptionId}>B2C Product Catalog &amp; Channel Listings</caption>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col">Tax Class</th>
              <th scope="col">Variants &amp; Channel Pricing</th>
              <th scope="col">Media</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {products.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_PRODUCTS
                </th>
                <td colSpan={4}>No catalog products found. Create one above or sync via PIM.</td>
              </tr>
            ) : (
              products.map((p) => (
                <tr key={p.productId}>
                  <th scope="row">
                    <div>{p.name}</div>
                    <div className="mono" style={{ fontSize: "0.75rem", opacity: 0.75 }}>
                      {p.slug}
                    </div>
                  </th>
                  <td>
                    <span className="badge">{p.taxClassSlug}</span>
                  </td>
                  <td className="mono">
                    {p.variants.map((v) => (
                      <div key={v.variantId} style={{ marginBottom: "0.25rem" }}>
                        <strong>{v.sku}</strong> ({v.availableQuantity} avail) ·{" "}
                        {v.listings
                          .map(
                            (l) =>
                              `${l.channelSlug}: ${formatMinorUnits(l.priceAmount, l.currencyCode)}${l.costAmount ? ` (cost ${formatMinorUnits(l.costAmount, l.currencyCode)})` : ""}`
                          )
                          .join(" | ") || "Unlisted"}
                      </div>
                    ))}
                  </td>
                  <td className="mono">{p.mediaAssets.length} asset(s)</td>
                  <td>
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setTranslationProductId(p.productId)}
                      >
                        Translate
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setMediaProductId(p.productId)}
                      >
                        Media Gallery
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <section className="card" style={{ marginTop: "1.5rem" }}>
        <h2>Object Storage Media Upload (Zero-Dep AWS SigV4 S3 / Cloudflare R2)</h2>
        <p style={{ opacity: 0.8 }}>
          {mediaProductId
            ? `Attaching uploads to product ${mediaProductId}`
            : "Select a product above or upload a shared catalog media asset."}
        </p>
        <div className="form-grid" style={{ marginTop: "0.75rem" }}>
          <div className="field">
            <label htmlFor="m-file">Filename</label>
            <input
              id="m-file"
              value={mediaFilename}
              onChange={(e) => setMediaFilename(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="m-mime">MIME Type</label>
            <input
              id="m-mime"
              value={mediaMimeType}
              onChange={(e) => setMediaMimeType(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="m-alt">Alt Text (SEO / a11y)</label>
            <input
              id="m-alt"
              value={mediaAltText}
              onChange={(e) => setMediaAltText(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ alignItems: "end" }}>
            <button
              type="button"
              className="btn"
              disabled={presignMutation.isPending}
              onClick={() => presignMutation.mutate()}
            >
              Generate SigV4 Presigned URL
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!presignPreview || registerMediaMutation.isPending}
              onClick={() => registerMediaMutation.mutate()}
            >
              Register Uploaded Asset
            </button>
          </div>
        </div>

        {presignPreview ? (
          <div className="mono" style={{ marginTop: "0.75rem", fontSize: "0.8rem", wordBreak: "break-all" }}>
            Provider: {presignPreview.providerId} · Key: {presignPreview.storageKey} · Public URL:{" "}
            {presignPreview.publicUrl}
          </div>
        ) : null}

        <div
          style={{ marginTop: "1rem" }}
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby={mediaCaptionId}
        >
          <table className="data-table">
            <caption id={mediaCaptionId}>Registered Media Assets</caption>
            <thead>
              <tr>
                <th scope="col">Asset ID</th>
                <th scope="col">Storage Key</th>
                <th scope="col">MIME / Size</th>
                <th scope="col">Primary</th>
              </tr>
            </thead>
            <tbody>
              {mediaAssets.length === 0 ? (
                <tr>
                  <th scope="row" className="mono">
                    NO_MEDIA
                  </th>
                  <td colSpan={3}>No media assets registered yet.</td>
                </tr>
              ) : (
                mediaAssets.map((a) => (
                  <tr key={a.assetId}>
                    <th scope="row" className="mono">
                      {a.assetId}
                    </th>
                    <td className="mono">{a.storageKey}</td>
                    <td className="mono">
                      {a.mimeType} · {a.byteSize} B
                    </td>
                    <td>
                      <span className={`badge ${a.isPrimary ? "badge-ok" : ""}`}>
                        {a.isPrimary ? "PRIMARY" : `#${a.sortOrder}`}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <LightDismissDialog
        open={productDialogOpen}
        title="Create or Update B2C Product & Channel Listing"
        onClose={() => setProductDialogOpen(false)}
      >
        <form onSubmit={handleProductSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="cp-slug">Product Slug</label>
            <input id="cp-slug" value={slug} onChange={(e) => setSlug(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="cp-name">Product Name</label>
            <input id="cp-name" value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="cp-desc">Description</label>
            <input id="cp-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="cp-tax">Tax Class Slug</label>
            <input
              id="cp-tax"
              value={taxClassSlug}
              onChange={(e) => setTaxClassSlug(e.target.value.toUpperCase())}
            />
          </div>
          <div className="field">
            <label htmlFor="cp-sku">Variant SKU</label>
            <input id="cp-sku" value={sku} onChange={(e) => setSku(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="cp-vname">Variant Label</label>
            <input
              id="cp-vname"
              value={variantName}
              onChange={(e) => setVariantName(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="cp-wt">Weight (Grams)</label>
            <input
              id="cp-wt"
              type="number"
              min={0}
              value={weightGrams}
              onChange={(e) => setWeightGrams(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="cp-ch">Channel Slug</label>
            <input
              id="cp-ch"
              value={channelSlug}
              onChange={(e) => setChannelSlug(e.target.value.toLowerCase())}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="cp-price">Channel Price (Major Units)</label>
            <input
              id="cp-price"
              value={priceMajor}
              onChange={(e) => setPriceMajor(e.target.value)}
              required
              pattern="\d+(\.\d{1,4})?"
            />
          </div>
          <div className="field">
            <label htmlFor="cp-cost">Unit Cost Floor (Optional Major)</label>
            <input
              id="cp-cost"
              value={costMajor}
              onChange={(e) => setCostMajor(e.target.value)}
              pattern="\d*(\.\d{1,4})?"
            />
          </div>
          <div className="field">
            <label htmlFor="cp-pub">
              <input
                id="cp-pub"
                type="checkbox"
                checked={isPublished}
                onChange={(e) => setIsPublished(e.target.checked)}
              />{" "}
              Published in Channel
            </label>
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertProductMutation.isPending}
            >
              Save Product &amp; Sync Projection
            </button>
          </div>
        </form>
      </LightDismissDialog>

      <LightDismissDialog
        open={Boolean(translationProductId)}
        title="Edit Multilingual Product Translation"
        onClose={() => setTranslationProductId(null)}
      >
        <form onSubmit={handleTranslationSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="tr-loc">Target Locale</label>
            <select
              id="tr-loc"
              value={transLocale}
              onChange={(e) => setTransLocale(e.target.value)}
            >
              <option value="zh-CN">zh-CN (简体中文)</option>
              <option value="ja-JP">ja-JP (日本語)</option>
              <option value="de-DE">de-DE (Deutsch)</option>
              <option value="en-US">en-US (English)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="tr-name">Localized Product Name</label>
            <input
              id="tr-name"
              value={transName}
              onChange={(e) => setTransName(e.target.value)}
              required
            />
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="tr-desc">Localized Description</label>
            <input
              id="tr-desc"
              value={transDesc}
              onChange={(e) => setTransDesc(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saveTranslationMutation.isPending}
            >
              Save Translation
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
