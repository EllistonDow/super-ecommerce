import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRpcClient, CategoryTreeNodeDto } from "../api/rpc-client.ts";
import { LightDismissDialog } from "../components/LightDismissDialog.tsx";

function flattenTree(
  nodes: readonly CategoryTreeNodeDto[],
  depth = 0
): { node: CategoryTreeNodeDto; depth: number }[] {
  const out: { node: CategoryTreeNodeDto; depth: number }[] = [];
  for (const node of nodes) {
    out.push({ node, depth });
    if (node.children?.length) {
      out.push(...flattenTree(node.children, depth + 1));
    }
  }
  return out;
}

export function TaxonomyPage({ rpc }: { readonly rpc: AdminRpcClient }) {
  const queryClient = useQueryClient();
  const categoriesCaptionId = useId();
  const collectionsCaptionId = useId();

  const [locale, setLocale] = useState("en-US");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [catDialogOpen, setCatDialogOpen] = useState(false);
  const [colDialogOpen, setColDialogOpen] = useState(false);

  const [catSlug, setCatSlug] = useState("mechanical-keyboards");
  const [catName, setCatName] = useState("Mechanical Keyboards");
  const [catParentId, setCatParentId] = useState("");
  const [catSortOrder, setCatSortOrder] = useState("10");

  const [colSlug, setColSlug] = useState("bestsellers");
  const [colName, setColName] = useState("Global Bestsellers");
  const [colChannels, setColChannels] = useState("us-retail, eu-flagship");

  const treeQuery = useQuery({
    queryKey: ["taxonomy", "tree", locale],
    queryFn: () => rpc.taxonomy.getCategoryTree(locale),
  });

  const collectionsQuery = useQuery({
    queryKey: ["taxonomy", "collections", locale],
    queryFn: () => rpc.taxonomy.listCollections(locale),
  });

  const upsertCategoryMutation = useMutation({
    mutationFn: () =>
      rpc.taxonomy.upsertCategory({
        parentId: catParentId.trim() || null,
        slug: catSlug.trim().toLowerCase(),
        name: catName.trim(),
        sortOrder: Number.parseInt(catSortOrder, 10) || 0,
        isActive: true,
      }),
    onSuccess: (c) => {
      setStatusMessage(`Saved category "${c.name}" (${c.slug})`);
      setCatDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["taxonomy"] });
    },
    onError: (err) => {
      setStatusMessage(`Category save failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const upsertCollectionMutation = useMutation({
    mutationFn: () =>
      rpc.taxonomy.upsertCollection({
        slug: colSlug.trim().toLowerCase(),
        name: colName.trim(),
        channelSlugs: colChannels
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        isActive: true,
      }),
    onSuccess: (c) => {
      setStatusMessage(`Saved collection "${c.name}" (${c.slug})`);
      setColDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["taxonomy"] });
    },
    onError: (err) => {
      setStatusMessage(
        `Collection save failed: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  function handleCatSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    upsertCategoryMutation.mutate();
  }

  function handleColSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    upsertCollectionMutation.mutate();
  }

  const flatCategories = flattenTree(treeQuery.data ?? []);
  const collections = collectionsQuery.data ?? [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Categories &amp; Merchandising Collections</h1>
          <p>
            Organize hierarchical storefront navigation categories and curated B2C collections
            with live multilingual preview.
          </p>
        </div>
        <div className="btn-row">
          <select
            aria-label="Preview Locale"
            value={locale}
            onChange={(e) => setLocale(e.target.value)}
          >
            <option value="en-US">en-US</option>
            <option value="zh-CN">zh-CN</option>
            <option value="de-DE">de-DE</option>
            <option value="ja-JP">ja-JP</option>
          </select>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setCatDialogOpen(true)}
          >
            Create / Edit Category
          </button>
          <button type="button" className="btn" onClick={() => setColDialogOpen(true)}>
            Create / Edit Collection
          </button>
        </div>
      </header>

      {statusMessage ? (
        <div className="card" role="status" style={{ marginTop: "1rem" }}>
          {statusMessage}
        </div>
      ) : null}

      <div
        style={{ marginTop: "1.25rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={categoriesCaptionId}
      >
        <table className="data-table">
          <caption id={categoriesCaptionId}>Hierarchical Category Tree ({locale})</caption>
          <thead>
            <tr>
              <th scope="col">Category</th>
              <th scope="col">Slug</th>
              <th scope="col">Sort Order</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {flatCategories.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_CATEGORIES
                </th>
                <td colSpan={3}>No categories configured yet.</td>
              </tr>
            ) : (
              flatCategories.map(({ node, depth }) => (
                <tr key={node.id}>
                  <th scope="row">
                    {"— ".repeat(depth)}
                    {node.name}
                  </th>
                  <td className="mono">{node.slug}</td>
                  <td className="mono">{node.sortOrder}</td>
                  <td>
                    <span className={`badge ${node.isActive ? "badge-ok" : "badge-warn"}`}>
                      {node.isActive ? "ACTIVE" : "HIDDEN"}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div
        style={{ marginTop: "1.5rem" }}
        className="table-wrapper"
        tabIndex={0}
        role="region"
        aria-labelledby={collectionsCaptionId}
      >
        <table className="data-table">
          <caption id={collectionsCaptionId}>Curated Merchandising Collections</caption>
          <thead>
            <tr>
              <th scope="col">Collection</th>
              <th scope="col">Slug</th>
              <th scope="col">Channels</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {collections.length === 0 ? (
              <tr>
                <th scope="row" className="mono">
                  NO_COLLECTIONS
                </th>
                <td colSpan={3}>No merchandising collections configured yet.</td>
              </tr>
            ) : (
              collections.map((c) => (
                <tr key={c.id}>
                  <th scope="row">{c.name}</th>
                  <td className="mono">{c.slug}</td>
                  <td className="mono">{c.channelSlugs.join(", ") || "ALL"}</td>
                  <td>
                    <span className={`badge ${c.isActive ? "badge-ok" : "badge-warn"}`}>
                      {c.isActive ? "ACTIVE" : "HIDDEN"}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <LightDismissDialog
        open={catDialogOpen}
        title="Create or Update Category"
        onClose={() => setCatDialogOpen(false)}
      >
        <form onSubmit={handleCatSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="tc-slug">Category Slug</label>
            <input id="tc-slug" value={catSlug} onChange={(e) => setCatSlug(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="tc-name">Display Name</label>
            <input id="tc-name" value={catName} onChange={(e) => setCatName(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="tc-parent">Parent Category ID (Optional)</label>
            <input
              id="tc-parent"
              value={catParentId}
              onChange={(e) => setCatParentId(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="tc-sort">Sort Order</label>
            <input
              id="tc-sort"
              type="number"
              value={catSortOrder}
              onChange={(e) => setCatSortOrder(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertCategoryMutation.isPending}
            >
              Save Category
            </button>
          </div>
        </form>
      </LightDismissDialog>

      <LightDismissDialog
        open={colDialogOpen}
        title="Create or Update Collection"
        onClose={() => setColDialogOpen(false)}
      >
        <form onSubmit={handleColSubmit} className="form-grid">
          <div className="field">
            <label htmlFor="col-slug">Collection Slug</label>
            <input id="col-slug" value={colSlug} onChange={(e) => setColSlug(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="col-name">Display Name</label>
            <input id="col-name" value={colName} onChange={(e) => setColName(e.target.value)} required />
          </div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="col-ch">Channels (comma-separated, blank = all)</label>
            <input
              id="col-ch"
              value={colChannels}
              onChange={(e) => setColChannels(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ gridColumn: "1 / -1" }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={upsertCollectionMutation.isPending}
            >
              Save Collection
            </button>
          </div>
        </form>
      </LightDismissDialog>
    </div>
  );
}
