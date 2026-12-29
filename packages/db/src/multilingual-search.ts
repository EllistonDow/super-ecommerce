/**
 * Zero-Dependency PostgreSQL Multilingual & CJK Catalog Search Engine (`packages/db/src/multilingual-search.ts`).
 *
 * Replaces ASCII-only, hardcoded English in-memory vector heuristics with:
 * 1. Unicode NFKD diacritic folding (`Über` -> `uber`, `Café` -> `cafe`) + CJK (Han/Kana/Hangul)
 *    2-character bigram indexing (`search_text` + `search_ngrams`) with zero external extensions.
 * 2. Real parameterized PostgreSQL queries against `catalog_channel_projections` (pushing channel,
 *    stock, price range, and multilingual `ILIKE` token predicates into SQL, compatible with both
 *    PostgreSQL 16/17 and `OfflinePgPool`).
 * 3. Category / collection / attribute facet filtering, merchandising sort modes (`RELEVANCE`,
 *    `PRICE_ASC`, `PRICE_DESC`, `NEWEST`), pagination, and BCP-47 locale fallback localization.
 */

import type { PgPoolLike } from "./pg-pool.ts";
import {
  CATALOG_PROJECTION_COLUMNS,
  hydrateCatalogProjection,
  type CatalogProjectionRow,
} from "./catalog-projection-store.ts";
import type {
  CatalogChannelProjectionRecord,
  LocalizedCatalogFields,
} from "./schema-types.ts";

export type CatalogSortBy = "RELEVANCE" | "PRICE_ASC" | "PRICE_DESC" | "NEWEST";

export interface MultilingualCatalogQuery {
  readonly channelSlug: string;
  readonly locale?: string;
  readonly defaultLocale?: string;
  readonly queryText?: string;
  readonly categorySlug?: string;
  readonly collectionSlug?: string;
  readonly inStockOnly?: boolean;
  readonly minPriceAmount?: bigint;
  readonly maxPriceAmount?: bigint;
  readonly attributeFilters?: Readonly<Record<string, string | number | boolean>>;
  readonly sortBy?: CatalogSortBy;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MultilingualCatalogHit {
  readonly projection: CatalogChannelProjectionRecord;
  readonly score: number;
  readonly matchedBy: "EXACT_SKU" | "TITLE_MATCH" | "MULTILINGUAL_PG" | "FILTER_ONLY";
}

export interface MultilingualCatalogSearchResult {
  readonly channelSlug: string;
  readonly resolvedLocale: string;
  readonly queryText: string;
  readonly sortBy: CatalogSortBy;
  readonly totalCount: number;
  readonly limit: number;
  readonly offset: number;
  readonly latencyUs: number;
  readonly engine: "POSTGRESQL_MULTILINGUAL";
  readonly hits: readonly MultilingualCatalogHit[];
}

export interface OptionalVectorRerankPort {
  readonly providerId: string;
  rerank(params: {
    readonly queryText: string;
    readonly locale: string;
    readonly candidates: readonly CatalogChannelProjectionRecord[];
  }): Promise<readonly { readonly productId: string; readonly similarity: number }[]>;
}

const CJK_RUN_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_RUN_REGEX = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu;
const COMBINING_MARKS_REGEX = /\p{Diacritic}+/gu;

/**
 * Normalizes a BCP-47 locale tag (e.g. `zh_cn` -> `zh-CN`, `de-de` -> `de-DE`, `en` -> `en`).
 */
export function normalizeLocaleTag(raw: string | undefined | null): string {
  if (!raw || typeof raw !== "string") return "en-US";
  const cleaned = raw.trim().replaceAll("_", "-");
  if (!cleaned) return "en-US";
  const parts = cleaned.split("-").filter(Boolean);
  if (parts.length === 0) return "en-US";
  const lang = parts[0]!.toLowerCase();
  if (parts.length === 1) return lang;
  if (parts.length === 2) {
    const second = parts[1]!;
    return second.length === 2
      ? `${lang}-${second.toUpperCase()}`
      : `${lang}-${second[0]!.toUpperCase()}${second.slice(1).toLowerCase()}`;
  }
  const script = parts[1]!;
  const region = parts[2]!;
  return `${lang}-${script[0]!.toUpperCase()}${script.slice(1).toLowerCase()}-${region.toUpperCase()}`;
}

/**
 * Builds the deterministic BCP-47 locale fallback chain:
 * e.g. `zh-CN` with default `en-US` -> `["zh-CN", "zh", "en-US", "en"]`.
 */
export function resolveLocaleFallbackChain(
  requestedLocale?: string,
  defaultLocale = "en-US"
): string[] {
  const chain: string[] = [];
  const pushUnique = (tag: string) => {
    if (tag && !chain.includes(tag)) chain.push(tag);
  };
  if (requestedLocale && requestedLocale.trim()) {
    const norm = normalizeLocaleTag(requestedLocale);
    pushUnique(norm);
    const primary = norm.split("-")[0];
    if (primary) pushUnique(primary);
  }
  const defNorm = normalizeLocaleTag(defaultLocale);
  pushUnique(defNorm);
  const defPrimary = defNorm.split("-")[0];
  if (defPrimary) pushUnique(defPrimary);
  return chain;
}

/**
 * Unicode-safe text normalizer: folds Latin diacritics (`Café` -> `cafe`, `Ü` -> `u`)
 * while preserving CJK, Cyrillic, Arabic, and all alphanumeric characters cleanly.
 */
export function normalizeMultilingualText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(COMBINING_MARKS_REGEX, "")
    .toLowerCase()
    .trim();
}

/**
 * Extracts Unicode tokens AND CJK 2-character bigrams so Chinese, Japanese, Korean,
 * and European queries all tokenize cleanly with zero external NLP dependencies.
 */
export function tokenizeMultilingual(text: string): string[] {
  const normalized = normalizeMultilingualText(text);
  if (!normalized) return [];

  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  };

  // 1. Extract CJK runs and emit both full run (up to 16 chars) and 2-char bigrams
  for (const match of normalized.matchAll(CJK_RUN_REGEX)) {
    const run = match[0];
    const chars = Array.from(run);
    if (chars.length === 1) {
      add(chars[0]!);
    } else {
      if (chars.length <= 16) add(run);
      for (let i = 0; i < chars.length - 1; i++) {
        add(chars[i]! + chars[i + 1]!);
      }
    }
  }

  // 2. Extract non-CJK word / SKU / hyphenated tokens
  const withoutCjk = normalized.replace(CJK_RUN_REGEX, " ");
  for (const match of withoutCjk.matchAll(WORD_RUN_REGEX)) {
    const tok = match[0];
    add(tok);
    if (tok.includes("-")) {
      for (const part of tok.split("-")) {
        if (part) add(part);
      }
    }
  }

  return tokens;
}

/**
 * Builds the `search_text` and `search_ngrams` columns stored on `catalog_channel_projections`
 * across the base product metadata, SKUs, categories, attributes, and ALL locale translations.
 */
export function buildProjectionSearchColumns(
  projection: Pick<
    CatalogChannelProjectionRecord,
    | "productName"
    | "productSlug"
    | "variantsSnapshot"
    | "mergedAttributes"
    | "translations"
    | "categorySlugs"
    | "collectionSlugs"
  >
): { readonly searchText: string; readonly searchNgrams: string } {
  const parts: string[] = [projection.productName, projection.productSlug];

  for (const v of projection.variantsSnapshot) {
    parts.push(v.sku, v.name);
  }
  for (const [k, vals] of Object.entries(projection.mergedAttributes ?? {})) {
    parts.push(k);
    for (const val of vals) parts.push(String(val));
  }
  for (const cat of projection.categorySlugs ?? []) parts.push(cat);
  for (const col of projection.collectionSlugs ?? []) parts.push(col);

  if (projection.translations) {
    for (const locFields of Object.values(projection.translations)) {
      if (locFields.productName) parts.push(locFields.productName);
      if (locFields.description) parts.push(locFields.description);
      if (locFields.metaTitle) parts.push(locFields.metaTitle);
      if (locFields.variants) {
        for (const vName of Object.values(locFields.variants)) {
          if (vName) parts.push(vName);
        }
      }
    }
  }

  const rawJoined = parts.filter(Boolean).join(" ");
  const searchText = normalizeMultilingualText(rawJoined);
  const searchNgrams = tokenizeMultilingual(rawJoined).join(" ");
  return { searchText, searchNgrams };
}

/**
 * Resolves localized `productName` and `variantsSnapshot[].name` on a projection using
 * BCP-47 fallback chains without mutating the source projection.
 */
export function localizeCatalogProjection(
  projection: CatalogChannelProjectionRecord,
  requestedLocale?: string,
  defaultLocale = "en-US"
): CatalogChannelProjectionRecord {
  const chain = resolveLocaleFallbackChain(requestedLocale, defaultLocale);
  const resolvedLocale = chain[0] ?? normalizeLocaleTag(defaultLocale);
  const translations = projection.translations;
  if (!translations || Object.keys(translations).length === 0) {
    return { ...projection, resolvedLocale };
  }

  const lookupMap = new Map<string, LocalizedCatalogFields>();
  for (const [loc, fields] of Object.entries(translations)) {
    lookupMap.set(normalizeLocaleTag(loc).toLowerCase(), fields);
  }

  let localizedProductName = projection.productName;
  let matchedLocale = resolvedLocale;
  for (const tag of chain) {
    const entry = lookupMap.get(tag.toLowerCase());
    if (entry?.productName) {
      localizedProductName = entry.productName;
      matchedLocale = tag;
      break;
    }
  }

  const localizedVariants = projection.variantsSnapshot.map((variant) => {
    let nextName = variant.name;
    for (const tag of chain) {
      const entry = lookupMap.get(tag.toLowerCase());
      const vTranslated = entry?.variants?.[variant.sku] ?? entry?.variants?.[variant.variantId];
      if (vTranslated) {
        nextName = vTranslated;
        break;
      }
    }
    return nextName === variant.name ? variant : { ...variant, name: nextName };
  });

  return {
    ...projection,
    productName: localizedProductName,
    variantsSnapshot: localizedVariants,
    resolvedLocale: matchedLocale,
  };
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Executes a real parameterized multilingual catalog query directly against PostgreSQL
 * (`catalog_channel_projections`), supporting CJK + European search, category/collection
 * filtering, attribute facets, price bounds, sorting, pagination, and locale fallback.
 */
export async function queryCatalogMultilingualPg(
  pool: PgPoolLike,
  query: MultilingualCatalogQuery,
  vectorReranker?: OptionalVectorRerankPort
): Promise<MultilingualCatalogSearchResult> {
  const t0 = process.hrtime.bigint();
  const limit = Math.max(1, Math.min(200, Math.trunc(query.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));
  const trimmedQuery = (query.queryText ?? "").trim();
  const sortBy: CatalogSortBy =
    query.sortBy ?? (trimmedQuery ? "RELEVANCE" : "NEWEST");
  const defaultLocale = normalizeLocaleTag(query.defaultLocale ?? "en-US");
  const requestedLocale = query.locale ? normalizeLocaleTag(query.locale) : defaultLocale;

  const whereClauses: string[] = ["channel_slug = $1"];
  const params: unknown[] = [query.channelSlug];

  if (query.inStockOnly) {
    whereClauses.push("is_in_stock = true");
  }
  if (query.minPriceAmount !== undefined) {
    params.push(query.minPriceAmount.toString());
    whereClauses.push(`min_effective_price >= $${params.length}`);
  }
  if (query.maxPriceAmount !== undefined) {
    params.push(query.maxPriceAmount.toString());
    whereClauses.push(`min_effective_price <= $${params.length}`);
  }

  const normalizedQuery = normalizeMultilingualText(trimmedQuery);
  const queryTokens = tokenizeMultilingual(trimmedQuery);

  // Push multilingual token recall directly into PostgreSQL WHERE clause using OR over
  // significant tokens (so partial multi-word matches still recall and are ranked cleanly).
  if (normalizedQuery) {
    const sqlTokens = (queryTokens.length > 0 ? queryTokens : [normalizedQuery]).slice(0, 8);
    const tokenPredicates: string[] = [];
    for (const tok of sqlTokens) {
      params.push(`%${escapeSqlLikePattern(tok)}%`);
      const pIdx = params.length;
      tokenPredicates.push(
        `(search_ngrams ILIKE $${pIdx} OR search_text ILIKE $${pIdx} OR product_name ILIKE $${pIdx} OR product_slug ILIKE $${pIdx})`
      );
    }
    whereClauses.push(`(${tokenPredicates.join(" OR ")})`);
  }

  const sql = `SELECT ${CATALOG_PROJECTION_COLUMNS}, updated_at::text AS updated_at
               FROM catalog_channel_projections
               WHERE ${whereClauses.join(" AND ")}
               ORDER BY updated_at DESC, product_slug ASC
               LIMIT 500`;

  const res = await pool.query<CatalogProjectionRow & { updated_at?: string }>(sql, params);

  // Apply category, collection, and JSONB attribute facet filters
  const filteredRows: Array<{
    projection: CatalogChannelProjectionRecord;
    localized: CatalogChannelProjectionRecord;
    searchText: string;
    searchNgrams: string;
    updatedAt: string;
  }> = [];

  for (const row of res.rows) {
    const projection = hydrateCatalogProjection(row);

    if (query.categorySlug) {
      const catSlugs = projection.categorySlugs ?? [];
      if (!catSlugs.includes(query.categorySlug)) continue;
    }
    if (query.collectionSlug) {
      const colSlugs = projection.collectionSlugs ?? [];
      if (!colSlugs.includes(query.collectionSlug)) continue;
    }
    if (query.attributeFilters) {
      let attrsOk = true;
      for (const [attrSlug, expectedVal] of Object.entries(query.attributeFilters)) {
        const facetValues = projection.mergedAttributes[attrSlug];
        if (!facetValues || !facetValues.includes(expectedVal)) {
          attrsOk = false;
          break;
        }
      }
      if (!attrsOk) continue;
    }

    const localized = localizeCatalogProjection(projection, requestedLocale, defaultLocale);
    const derived =
      row.search_text || row.search_ngrams
        ? {
            searchText: String(row.search_text ?? ""),
            searchNgrams: String(row.search_ngrams ?? ""),
          }
        : buildProjectionSearchColumns(projection);

    filteredRows.push({
      projection,
      localized,
      searchText: derived.searchText,
      searchNgrams: derived.searchNgrams,
      updatedAt: String(row.updated_at ?? ""),
    });
  }

  // Optional external vector reranking hook (only when explicitly configured)
  const vectorBoostByProduct = new Map<string, number>();
  if (vectorReranker && trimmedQuery && filteredRows.length > 0) {
    const reranked = await vectorReranker.rerank({
      queryText: trimmedQuery,
      locale: requestedLocale,
      candidates: filteredRows.map((r) => r.localized),
    });
    for (const item of reranked) {
      vectorBoostByProduct.set(item.productId, item.similarity);
    }
  }

  const scored: Array<{ hit: MultilingualCatalogHit; updatedAt: string }> = filteredRows.map(
    (entry) => {
      if (!normalizedQuery) {
        return {
          hit: {
            projection: entry.localized,
            score: entry.localized.isInStock ? 1 : 0,
            matchedBy: "FILTER_ONLY",
          },
          updatedAt: entry.updatedAt,
        };
      }

      let score = 0;
      let matchedBy: MultilingualCatalogHit["matchedBy"] = "MULTILINGUAL_PG";

      // 1. Exact SKU match gets highest commercial priority
      const hasExactSku = entry.localized.variantsSnapshot.some(
        (v) => normalizeMultilingualText(v.sku) === normalizedQuery
      );
      if (hasExactSku) {
        score += 100;
        matchedBy = "EXACT_SKU";
      }

      // 2. Exact / substring localized title or slug match
      const localizedTitleNorm = normalizeMultilingualText(entry.localized.productName);
      const baseTitleNorm = normalizeMultilingualText(entry.projection.productName);
      const slugNorm = normalizeMultilingualText(entry.projection.productSlug);
      if (
        localizedTitleNorm.includes(normalizedQuery) ||
        baseTitleNorm.includes(normalizedQuery) ||
        slugNorm.includes(normalizedQuery)
      ) {
        score += 40;
        if (matchedBy !== "EXACT_SKU") matchedBy = "TITLE_MATCH";
      }

      // 3. Token & CJK bigram coverage ratio
      if (queryTokens.length > 0) {
        let matchedCount = 0;
        for (const tok of queryTokens) {
          if (entry.searchNgrams.includes(tok) || entry.searchText.includes(tok)) {
            matchedCount += 1;
          }
        }
        const coverage = matchedCount / queryTokens.length;
        score += Math.round(coverage * 30 * 100) / 100;
      }

      // 4. Optional semantic vector similarity boost
      const vecSim = vectorBoostByProduct.get(entry.localized.productId) ?? 0;
      if (vecSim > 0) {
        score += Math.round(vecSim * 25 * 100) / 100;
      }

      // 5. Mild in-stock commercial tie-breaker
      if (entry.localized.isInStock) {
        score += 2;
      }

      return {
        hit: {
          projection: entry.localized,
          score: Math.round(score * 1000) / 1000,
          matchedBy,
        },
        updatedAt: entry.updatedAt,
      };
    }
  );

  // Sort according to requested merchandising mode
  scored.sort((a, b) => {
    switch (sortBy) {
      case "PRICE_ASC": {
        const diff =
          a.hit.projection.minEffectivePrice - b.hit.projection.minEffectivePrice;
        return diff < 0n
          ? -1
          : diff > 0n
            ? 1
            : a.hit.projection.productSlug.localeCompare(b.hit.projection.productSlug);
      }
      case "PRICE_DESC": {
        const diff =
          b.hit.projection.minEffectivePrice - a.hit.projection.minEffectivePrice;
        return diff < 0n
          ? -1
          : diff > 0n
            ? 1
            : a.hit.projection.productSlug.localeCompare(b.hit.projection.productSlug);
      }
      case "NEWEST":
        return (
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.hit.projection.productSlug.localeCompare(b.hit.projection.productSlug)
        );
      case "RELEVANCE":
      default:
        return (
          b.hit.score - a.hit.score ||
          a.hit.projection.productSlug.localeCompare(b.hit.projection.productSlug)
        );
    }
  });

  const paged = scored.slice(offset, offset + limit).map((item) => item.hit);
  const latencyUs =
    Math.round((Number(process.hrtime.bigint() - t0) / 1_000) * 100) / 100;

  return {
    channelSlug: query.channelSlug,
    resolvedLocale: requestedLocale,
    queryText: trimmedQuery,
    sortBy,
    totalCount: scored.length,
    limit,
    offset,
    latencyUs,
    engine: "POSTGRESQL_MULTILINGUAL",
    hits: paged,
  };
}
