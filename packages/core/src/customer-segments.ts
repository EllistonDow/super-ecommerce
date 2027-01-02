/**
 * Unified Customer Segments Service (`@super-ecommerce/core`):
 *
 * Decouples customer identity from pricing/benefits:
 * - `MANUAL` groups: curated memberships stored in `customer_group_members`
 *   (e.g., `vip-diamond`, `employee`, `beta-tester`, `press`).
 * - `DYNAMIC` segments: rule-driven cohorts evaluated live against PostgreSQL
 *   (`loyalty_accounts`, `b2b_buyer_members`), e.g., `loyalty-gold`, `loyalty-platinum`,
 *   `b2b-member`, or custom lifetime-points thresholds.
 * - `resolveEffectiveSegmentSlugs(customerId)` is the single source of truth feeding
 *   Promotions, Vouchers, Carts, and Checkout.
 */

import { randomBytes } from "node:crypto";
import type { PgPoolLike, PgQueryable, PgTxClient } from "@super-ecommerce/db";

export type CustomerSegmentKind = "MANUAL" | "DYNAMIC";
export type SegmentLoyaltyTier = "BRONZE" | "SILVER" | "GOLD" | "PLATINUM";

export interface DynamicSegmentRule {
  readonly loyaltyTierIn?: readonly SegmentLoyaltyTier[];
  readonly minLifetimePoints?: string;
  readonly isB2bMember?: boolean;
}

export interface CustomerSegmentRecord {
  readonly groupId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly kind: CustomerSegmentKind;
  readonly rule: DynamicSegmentRule;
  readonly isActive: boolean;
  readonly memberCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CustomerSegmentMemberRecord {
  readonly customerId: string;
  readonly email: string;
  readonly fullName: string;
  readonly addedBy: string;
  readonly addedAt: string;
  readonly source: "MANUAL" | "DYNAMIC";
}

export interface UpsertCustomerSegmentInput {
  readonly groupId?: string;
  readonly slug: string;
  readonly name: string;
  readonly description?: string | null;
  readonly kind?: CustomerSegmentKind;
  readonly rule?: DynamicSegmentRule;
  readonly isActive?: boolean;
}

export class CustomerSegmentError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "CustomerSegmentError";
    this.status = status;
  }
}

const SLUG_REGEX = /^[a-z0-9][a-z0-9:_-]{1,62}$/;
const VALID_TIERS = new Set<SegmentLoyaltyTier>(["BRONZE", "SILVER", "GOLD", "PLATINUM"]);

function normalizeSegmentSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SLUG_REGEX.test(slug)) {
    throw new CustomerSegmentError(
      400,
      "Segment slug must be 2-63 lowercase chars using a-z, 0-9, ':', '_', or '-'"
    );
  }
  return slug;
}

function parseBool(raw: unknown): boolean {
  return raw === true || raw === "true" || raw === "t" || raw === "1";
}

function parseRuleJson(raw: unknown): DynamicSegmentRule {
  if (!raw) return {};
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const rec = obj as Record<string, unknown>;
  const out: {
    loyaltyTierIn?: SegmentLoyaltyTier[];
    minLifetimePoints?: string;
    isB2bMember?: boolean;
  } = {};
  if (Array.isArray(rec["loyaltyTierIn"])) {
    const tiers = rec["loyaltyTierIn"]
      .map((t) => String(t).trim().toUpperCase() as SegmentLoyaltyTier)
      .filter((t) => VALID_TIERS.has(t));
    if (tiers.length > 0) out.loyaltyTierIn = [...new Set(tiers)];
  }
  if (rec["minLifetimePoints"] !== undefined && rec["minLifetimePoints"] !== null && rec["minLifetimePoints"] !== "") {
    const rawPts = String(rec["minLifetimePoints"]).trim();
    if (/^[0-9]+$/.test(rawPts)) out.minLifetimePoints = rawPts;
  }
  if (typeof rec["isB2bMember"] === "boolean") {
    out.isB2bMember = rec["isB2bMember"];
  }
  return out;
}

function normalizeIso(raw: unknown): string {
  const s = String(raw ?? "");
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

function matchesDynamicRule(
  rule: DynamicSegmentRule,
  facts: {
    readonly loyaltyTier: SegmentLoyaltyTier | null;
    readonly lifetimePoints: bigint;
    readonly isB2bMember: boolean;
  }
): boolean {
  const hasAnyPredicate =
    Boolean(rule.loyaltyTierIn && rule.loyaltyTierIn.length > 0) ||
    rule.minLifetimePoints !== undefined ||
    rule.isB2bMember !== undefined;
  if (!hasAnyPredicate) return false;

  if (rule.loyaltyTierIn && rule.loyaltyTierIn.length > 0) {
    if (!facts.loyaltyTier || !rule.loyaltyTierIn.includes(facts.loyaltyTier)) return false;
  }
  if (rule.minLifetimePoints !== undefined) {
    if (facts.lifetimePoints < BigInt(rule.minLifetimePoints)) return false;
  }
  if (rule.isB2bMember !== undefined) {
    if (facts.isB2bMember !== rule.isB2bMember) return false;
  }
  return true;
}

export class PgCustomerSegmentsService {
  private readonly pgPool: PgPoolLike;

  constructor(pgPool: PgPoolLike) {
    this.pgPool = pgPool;
  }

  private q(tx?: PgTxClient): PgQueryable {
    return tx ?? this.pgPool;
  }

  private async loadDynamicFactsMap(
    tx?: PgTxClient
  ): Promise<
    Map<
      string,
      {
        readonly customerId: string;
        readonly email: string;
        readonly fullName: string;
        readonly loyaltyTier: SegmentLoyaltyTier | null;
        readonly lifetimePoints: bigint;
        readonly isB2bMember: boolean;
        readonly createdAt: string;
      }
    >
  > {
    const db = this.q(tx);
    const [custRes, loyRes, b2bRes] = await Promise.all([
      db.query<Record<string, unknown>>(
        `SELECT customer_id, email, full_name, created_at FROM customers`
      ),
      db.query<Record<string, unknown>>(
        `SELECT customer_id, tier, lifetime_points_earned FROM loyalty_accounts`
      ),
      db.query<Record<string, unknown>>(
        `SELECT email FROM b2b_buyer_members`
      ),
    ]);

    const loyByCust = new Map<string, { tier: SegmentLoyaltyTier; lifetimePoints: bigint }>();
    for (const r of loyRes.rows) {
      const t = String(r["tier"] ?? "BRONZE").toUpperCase() as SegmentLoyaltyTier;
      loyByCust.set(String(r["customer_id"]), {
        tier: VALID_TIERS.has(t) ? t : "BRONZE",
        lifetimePoints: BigInt(String(r["lifetime_points_earned"] ?? "0")),
      });
    }
    const b2bEmails = new Set(b2bRes.rows.map((r) => String(r["email"] ?? "").trim().toLowerCase()));

    const out = new Map<
      string,
      {
        readonly customerId: string;
        readonly email: string;
        readonly fullName: string;
        readonly loyaltyTier: SegmentLoyaltyTier | null;
        readonly lifetimePoints: bigint;
        readonly isB2bMember: boolean;
        readonly createdAt: string;
      }
    >();
    for (const r of custRes.rows) {
      const id = String(r["customer_id"]);
      const email = String(r["email"] ?? "");
      const loy = loyByCust.get(id);
      out.set(id, {
        customerId: id,
        email,
        fullName: String(r["full_name"] ?? ""),
        loyaltyTier: loy?.tier ?? null,
        lifetimePoints: loy?.lifetimePoints ?? 0n,
        isB2bMember: b2bEmails.has(email.trim().toLowerCase()),
        createdAt: normalizeIso(r["created_at"]),
      });
    }
    return out;
  }

  async listSegments(tx?: PgTxClient): Promise<readonly CustomerSegmentRecord[]> {
    const db = this.q(tx);
    const [segRes, countsRes] = await Promise.all([
      db.query<Record<string, unknown>>(
        `SELECT group_id, slug, name, description, kind, rule_json, is_active, created_at, updated_at
         FROM customer_groups
         ORDER BY kind ASC, name ASC, slug ASC`
      ),
      db.query<{ group_id: string; cnt: string | number }>(
        `SELECT group_id, COUNT(*) AS cnt FROM customer_group_members GROUP BY group_id`
      ),
    ]);
    const manualCounts = new Map<string, number>();
    for (const c of countsRes.rows) {
      manualCounts.set(String(c.group_id), Number(c.cnt ?? 0));
    }

    const hasDynamic = segRes.rows.some((r) => String(r["kind"]) === "DYNAMIC");
    const factsMap = hasDynamic ? await this.loadDynamicFactsMap(tx) : null;

    return segRes.rows.map((r) => {
      const groupId = String(r["group_id"]);
      const kind: CustomerSegmentKind = String(r["kind"]) === "DYNAMIC" ? "DYNAMIC" : "MANUAL";
      const rule = parseRuleJson(r["rule_json"]);
      let memberCount = manualCounts.get(groupId) ?? 0;
      if (kind === "DYNAMIC" && factsMap) {
        let count = 0;
        for (const f of factsMap.values()) {
          if (matchesDynamicRule(rule, f)) count += 1;
        }
        memberCount = count;
      }
      return {
        groupId,
        slug: String(r["slug"]),
        name: String(r["name"]),
        description: r["description"] ? String(r["description"]) : null,
        kind,
        rule,
        isActive: parseBool(r["is_active"]),
        memberCount,
        createdAt: normalizeIso(r["created_at"]),
        updatedAt: normalizeIso(r["updated_at"]),
      };
    });
  }

  async upsertSegment(
    input: UpsertCustomerSegmentInput,
    tx?: PgTxClient
  ): Promise<CustomerSegmentRecord> {
    const slug = normalizeSegmentSlug(input.slug);
    const name = input.name.trim();
    if (!name) throw new CustomerSegmentError(400, "Segment name is required");
    const kind: CustomerSegmentKind = input.kind === "DYNAMIC" ? "DYNAMIC" : "MANUAL";
    const rule = kind === "DYNAMIC" ? parseRuleJson(input.rule) : {};
    if (
      kind === "DYNAMIC" &&
      !(rule.loyaltyTierIn?.length) &&
      rule.minLifetimePoints === undefined &&
      rule.isB2bMember === undefined
    ) {
      throw new CustomerSegmentError(
        400,
        "Dynamic segments require at least one rule (loyaltyTierIn, minLifetimePoints, or isB2bMember)"
      );
    }
    const isActive = input.isActive !== undefined ? input.isActive : true;
    const description = input.description?.trim() || null;
    const nowIso = new Date().toISOString();

    const run = async (client: PgTxClient) => {
      const existing = await client.query<{ group_id: string }>(
        `SELECT group_id FROM customer_groups WHERE slug = $1`,
        [slug]
      );
      const groupId =
        input.groupId?.trim() ||
        existing.rows[0]?.group_id ||
        `grp_${randomBytes(8).toString("hex")}`;

      await client.query(
        `INSERT INTO customer_groups (
          group_id, slug, name, description, kind, rule_json, is_active, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz, $8::timestamptz)
        ON CONFLICT (slug) DO UPDATE
        SET name = EXCLUDED.name,
            description = EXCLUDED.description,
            kind = EXCLUDED.kind,
            rule_json = EXCLUDED.rule_json,
            is_active = EXCLUDED.is_active,
            updated_at = EXCLUDED.updated_at`,
        [groupId, slug, name, description, kind, JSON.stringify(rule), isActive, nowIso]
      );

      const all = await this.listSegments(client);
      const saved = all.find((s) => s.slug === slug);
      if (!saved) throw new CustomerSegmentError(500, "Failed to reload saved segment");
      return saved;
    };

    return tx ? run(tx) : this.pgPool.withTransaction(run);
  }

  async deleteSegment(groupId: string, tx?: PgTxClient): Promise<boolean> {
    const id = groupId.trim();
    if (!id) throw new CustomerSegmentError(400, "groupId is required");
    const db = this.q(tx);
    const res = await db.query(
      `DELETE FROM customer_groups WHERE group_id = $1`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listMembers(
    groupId: string,
    tx?: PgTxClient
  ): Promise<readonly CustomerSegmentMemberRecord[]> {
    const db = this.q(tx);
    const segRes = await db.query<Record<string, unknown>>(
      `SELECT group_id, kind, rule_json FROM customer_groups WHERE group_id = $1`,
      [groupId.trim()]
    );
    const seg = segRes.rows[0];
    if (!seg) throw new CustomerSegmentError(404, "Customer segment not found");

    const kind: CustomerSegmentKind = String(seg["kind"]) === "DYNAMIC" ? "DYNAMIC" : "MANUAL";
    if (kind === "DYNAMIC") {
      const rule = parseRuleJson(seg["rule_json"]);
      const factsMap = await this.loadDynamicFactsMap(tx);
      const out: CustomerSegmentMemberRecord[] = [];
      for (const f of factsMap.values()) {
        if (matchesDynamicRule(rule, f)) {
          out.push({
            customerId: f.customerId,
            email: f.email,
            fullName: f.fullName,
            addedBy: "rule-engine",
            addedAt: f.createdAt,
            source: "DYNAMIC",
          });
        }
      }
      return out.sort((a, b) => a.email.localeCompare(b.email));
    }

    const memRes = await db.query<Record<string, unknown>>(
      `SELECT m.customer_id, m.added_by, m.created_at, c.email, c.full_name
       FROM customer_group_members m
       JOIN customers c ON c.customer_id = m.customer_id
       WHERE m.group_id = $1
       ORDER BY m.created_at DESC`,
      [groupId.trim()]
    );
    return memRes.rows.map((r) => ({
      customerId: String(r["customer_id"]),
      email: String(r["email"] ?? ""),
      fullName: String(r["full_name"] ?? ""),
      addedBy: String(r["added_by"] ?? "system"),
      addedAt: normalizeIso(r["created_at"]),
      source: "MANUAL",
    }));
  }

  async addMembers(
    input: {
      readonly groupId: string;
      readonly customerIds: readonly string[];
      readonly addedBy?: string;
    },
    tx?: PgTxClient
  ): Promise<{ readonly addedCount: number }> {
    const groupId = input.groupId.trim();
    if (!groupId) throw new CustomerSegmentError(400, "groupId is required");
    const ids = [...new Set(input.customerIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return { addedCount: 0 };
    const addedBy = input.addedBy?.trim() || "admin";
    const nowIso = new Date().toISOString();

    const run = async (client: PgTxClient) => {
      const segRes = await client.query<{ kind: string }>(
        `SELECT kind FROM customer_groups WHERE group_id = $1`,
        [groupId]
      );
      const seg = segRes.rows[0];
      if (!seg) throw new CustomerSegmentError(404, "Customer segment not found");
      if (String(seg.kind) === "DYNAMIC") {
        throw new CustomerSegmentError(
          400,
          "Cannot manually add members to a DYNAMIC rule-based segment"
        );
      }

      let addedCount = 0;
      for (const customerId of ids) {
        const res = await client.query(
          `INSERT INTO customer_group_members (group_id, customer_id, added_by, created_at)
           VALUES ($1, $2, $3, $4::timestamptz)
           ON CONFLICT (group_id, customer_id) DO NOTHING`,
          [groupId, customerId, addedBy, nowIso]
        );
        addedCount += res.rowCount ?? 0;
      }
      return { addedCount };
    };

    return tx ? run(tx) : this.pgPool.withTransaction(run);
  }

  async removeMember(
    input: { readonly groupId: string; readonly customerId: string },
    tx?: PgTxClient
  ): Promise<boolean> {
    const groupId = input.groupId.trim();
    const customerId = input.customerId.trim();
    if (!groupId || !customerId) {
      throw new CustomerSegmentError(400, "groupId and customerId are required");
    }
    const db = this.q(tx);
    const res = await db.query(
      `DELETE FROM customer_group_members WHERE group_id = $1 AND customer_id = $2`,
      [groupId, customerId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * Resolves all active effective segment slugs for a customer (both curated MANUAL
   * memberships and live DYNAMIC rule-derived cohorts such as `loyalty-gold`,
   * `loyalty-platinum`, and `b2b-member`). Guests always resolve to `[]`.
   */
  async resolveEffectiveSegmentSlugs(
    customerId: string | null | undefined,
    tx?: PgTxClient
  ): Promise<readonly string[]> {
    const cid = customerId?.trim();
    if (!cid) return [];

    const db = this.q(tx);
    const [manualRes, custRes, loyRes, dynRes] = await Promise.all([
      db.query<{ slug: string }>(
        `SELECT g.slug
         FROM customer_group_members m
         JOIN customer_groups g ON g.group_id = m.group_id
         WHERE m.customer_id = $1 AND g.is_active = true AND g.kind = 'MANUAL'`,
        [cid]
      ),
      db.query<{ email: string }>(
        `SELECT email FROM customers WHERE customer_id = $1`,
        [cid]
      ),
      db.query<{ tier: string; lifetime_points_earned: string | number }>(
        `SELECT tier, lifetime_points_earned FROM loyalty_accounts WHERE customer_id = $1`,
        [cid]
      ),
      db.query<{ slug: string; rule_json: unknown }>(
        `SELECT slug, rule_json FROM customer_groups WHERE is_active = true AND kind = 'DYNAMIC'`
      ),
    ]);

    const slugs = new Set<string>(manualRes.rows.map((r) => String(r.slug)));
    const email = custRes.rows[0]?.email?.trim().toLowerCase() ?? "";

    let isB2bMember = false;
    if (email) {
      const b2bRes = await db.query<{ email: string }>(
        `SELECT email FROM b2b_buyer_members WHERE LOWER(email) = $1 LIMIT 1`,
        [email]
      );
      isB2bMember = b2bRes.rows.length > 0;
    }

    const loyRow = loyRes.rows[0];
    const loyaltyTier = loyRow
      ? (String(loyRow.tier).toUpperCase() as SegmentLoyaltyTier)
      : null;
    const lifetimePoints = loyRow ? BigInt(String(loyRow.lifetime_points_earned ?? "0")) : 0n;

    if (loyaltyTier && VALID_TIERS.has(loyaltyTier)) {
      slugs.add(`loyalty:${loyaltyTier}`);
    }
    if (isB2bMember) {
      slugs.add("b2b:member");
    }

    const facts = {
      loyaltyTier: loyaltyTier && VALID_TIERS.has(loyaltyTier) ? loyaltyTier : null,
      lifetimePoints,
      isB2bMember,
    };
    for (const seg of dynRes.rows) {
      const rule = parseRuleJson(seg.rule_json);
      if (matchesDynamicRule(rule, facts)) {
        slugs.add(String(seg.slug));
      }
    }

    return [...slugs].sort();
  }

  /**
   * Batch-resolves effective segment slugs for all listed customers without N+1 queries.
   * Used by Admin `customers.list` to render segment pills per row.
   */
  async listEffectiveSegmentsByCustomer(
    customerIds: readonly string[],
    tx?: PgTxClient
  ): Promise<Map<string, readonly string[]>> {
    const out = new Map<string, readonly string[]>();
    const ids = [...new Set(customerIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return out;
    const idSet = new Set(ids);

    const db = this.q(tx);
    const [manualRes, dynRes, factsMap] = await Promise.all([
      db.query<{ customer_id: string; slug: string }>(
        `SELECT m.customer_id, g.slug
         FROM customer_group_members m
         JOIN customer_groups g ON g.group_id = m.group_id
         WHERE g.is_active = true AND g.kind = 'MANUAL'`
      ),
      db.query<{ slug: string; rule_json: unknown }>(
        `SELECT slug, rule_json FROM customer_groups WHERE is_active = true AND kind = 'DYNAMIC'`
      ),
      this.loadDynamicFactsMap(tx),
    ]);

    const manualByCust = new Map<string, Set<string>>();
    for (const r of manualRes.rows) {
      const cid = String(r.customer_id);
      if (!idSet.has(cid)) continue;
      let set = manualByCust.get(cid);
      if (!set) {
        set = new Set<string>();
        manualByCust.set(cid, set);
      }
      set.add(String(r.slug));
    }

    const parsedDyn = dynRes.rows.map((d) => ({
      slug: String(d.slug),
      rule: parseRuleJson(d.rule_json),
    }));

    for (const cid of ids) {
      const slugs = new Set<string>(manualByCust.get(cid) ?? []);
      const facts = factsMap.get(cid);
      if (facts) {
        for (const d of parsedDyn) {
          if (matchesDynamicRule(d.rule, facts)) {
            slugs.add(d.slug);
          }
        }
      }
      out.set(cid, [...slugs].sort());
    }
    return out;
  }
}
