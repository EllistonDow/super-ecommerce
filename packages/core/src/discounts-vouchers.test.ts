import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OfflinePgPool, runMigrations } from "@super-ecommerce/db";
import {
  DiscountsVouchersValidationError,
  PgDiscountsAndVouchersService,
  VoucherNotFoundError,
} from "./discounts-vouchers.ts";

describe("@super-ecommerce/core — PgDiscountsAndVouchersService", () => {
  async function createMigratedService() {
    const pool = new OfflinePgPool();
    await runMigrations(pool);
    const service = new PgDiscountsAndVouchersService(pool);
    return { pool, service };
  }

  it("performs voucher CRUD, code normalization, and toggleVoucher", async () => {
    const { pool, service } = await createMigratedService();
    try {
      const created = await service.upsertVoucher({
        code: "  welcome_15 ",
        discountType: "PERCENTAGE",
        discountValue: 1_500n,
        channelSlug: "us-retail",
        minOrderAmount: 5_000n,
        usageLimit: 100,
        isActive: true,
      });

      assert.equal(created.code, "WELCOME_15");
      assert.equal(created.discountType, "PERCENTAGE");
      assert.equal(created.discountValue, 1_500n);
      assert.equal(created.channelSlug, "us-retail");
      assert.equal(created.minOrderAmount, 5_000n);
      assert.equal(created.usageLimit, 100);
      assert.equal(created.usedCount, 0);
      assert.equal(created.isActive, true);

      const fetched = await service.getVoucher("welcome_15");
      assert.ok(fetched);
      assert.equal(fetched?.code, "WELCOME_15");

      // Consume one usage, then upsert again -> usedCount must be preserved
      const consumed = await service.consumeVoucherUsage("WELCOME_15");
      assert.equal(consumed, true);

      const updated = await service.upsertVoucher({
        code: "WELCOME_15",
        discountType: "FIXED",
        discountValue: 2_000n,
        channelSlug: null,
        minOrderAmount: 0n,
        usageLimit: null,
        isActive: true,
      });
      assert.equal(updated.discountType, "FIXED");
      assert.equal(updated.discountValue, 2_000n);
      assert.equal(updated.channelSlug, null);
      assert.equal(updated.usageLimit, null);
      assert.equal(updated.usedCount, 1);
      assert.equal(updated.createdAt, created.createdAt);

      // Toggle off and back on
      const toggledOff = await service.toggleVoucher("welcome_15");
      assert.equal(toggledOff.isActive, false);

      const toggledOn = await service.toggleVoucher("WELCOME_15");
      assert.equal(toggledOn.isActive, true);

      // List vouchers
      await service.upsertVoucher({
        code: "VIP-25",
        discountType: "PERCENTAGE",
        discountValue: 2_500n,
      });
      const list = await service.listVouchers(10);
      assert.equal(list.length, 2);
      assert.deepEqual(
        list.map((v) => v.code).sort(),
        ["VIP-25", "WELCOME_15"]
      );

      // Toggling unknown voucher throws VoucherNotFoundError
      await assert.rejects(
        () => service.toggleVoucher("NO_SUCH_CODE"),
        VoucherNotFoundError
      );
    } finally {
      await pool.close();
    }
  });

  it("enforces strict validation guards on vouchers and promotions", async () => {
    const { pool, service } = await createMigratedService();
    try {
      // Invalid voucher codes
      await assert.rejects(
        () =>
          service.upsertVoucher({
            code: "A",
            discountType: "FIXED",
            discountValue: 100n,
          }),
        DiscountsVouchersValidationError
      );
      await assert.rejects(
        () =>
          service.upsertVoucher({
            code: "BAD CODE!",
            discountType: "FIXED",
            discountValue: 100n,
          }),
        DiscountsVouchersValidationError
      );

      // PERCENTAGE > 10000 bps (100%)
      await assert.rejects(
        () =>
          service.upsertVoucher({
            code: "OVER100",
            discountType: "PERCENTAGE",
            discountValue: 10_001n,
          }),
        DiscountsVouchersValidationError
      );

      // Boundary 10000n is allowed
      const fullOff = await service.upsertVoucher({
        code: "FREE100",
        discountType: "PERCENTAGE",
        discountValue: 10_000n,
      });
      assert.equal(fullOff.discountValue, 10_000n);

      // Negative discountValue
      await assert.rejects(
        () =>
          service.upsertVoucher({
            code: "NEG_VAL",
            discountType: "FIXED",
            discountValue: -1n,
          }),
        DiscountsVouchersValidationError
      );

      // Negative minOrderAmount
      await assert.rejects(
        () =>
          service.upsertVoucher({
            code: "NEG_MIN",
            discountType: "FIXED",
            discountValue: 500n,
            minOrderAmount: -10n,
          }),
        DiscountsVouchersValidationError
      );

      // Invalid usageLimit (0, negative, float)
      for (const badLimit of [0, -5, 1.5]) {
        await assert.rejects(
          () =>
            service.upsertVoucher({
              code: "BAD_LIMIT",
              discountType: "FIXED",
              discountValue: 500n,
              usageLimit: badLimit,
            }),
          DiscountsVouchersValidationError
        );
      }

      // Promotion validation guards
      await assert.rejects(
        () =>
          service.upsertPromotion({
            id: "promo-bad-pct",
            name: "Too High",
            type: "ORDER",
            discountType: "PERCENTAGE",
            discountValue: 12_000n,
          }),
        DiscountsVouchersValidationError
      );

      await assert.rejects(
        () =>
          service.upsertPromotion({
            id: "promo-bad-dates",
            name: "Backwards Window",
            type: "CATALOGUE",
            discountType: "FIXED",
            discountValue: 100n,
            startsAt: "2026-12-10T10:00:00Z",
            endsAt: "2026-12-09T10:00:00Z",
          }),
        DiscountsVouchersValidationError
      );
    } finally {
      await pool.close();
    }
  });

  it("evaluates channel scoping, minOrderAmount, active status, and returns kernel DiscountRecord", async () => {
    const { pool, service } = await createMigratedService();
    try {
      await service.upsertVoucher({
        code: "EU_SAVE20",
        discountType: "PERCENTAGE",
        discountValue: 2_000n,
        channelSlug: "eu-retail",
        minOrderAmount: 10_000n,
        usageLimit: 2,
        isActive: true,
      });

      await service.upsertVoucher({
        code: "GLOBAL500",
        discountType: "FIXED",
        discountValue: 500n,
        channelSlug: null,
        minOrderAmount: 0n,
        usageLimit: null,
        isActive: true,
      });

      // Invalid / missing code
      const invalid = await service.resolveActiveVoucherForCart({
        code: "!",
        channelSlug: "eu-retail",
        subtotalNetAmount: 20_000n,
      });
      assert.equal(invalid.valid, false);
      assert.equal(invalid.reason, "INVALID_CODE");

      const missing = await service.resolveActiveVoucherForCart({
        code: "DOES_NOT_EXIST",
        channelSlug: "eu-retail",
        subtotalNetAmount: 20_000n,
      });
      assert.equal(missing.valid, false);
      assert.equal(missing.reason, "NOT_FOUND");

      // Channel mismatch
      const wrongChannel = await service.resolveActiveVoucherForCart({
        code: "eu_save20",
        channelSlug: "us-retail",
        subtotalNetAmount: 15_000n,
      });
      assert.equal(wrongChannel.valid, false);
      assert.equal(wrongChannel.reason, "CHANNEL_MISMATCH");

      // Below minOrderAmount
      const tooLow = await service.resolveActiveVoucherForCart({
        code: "EU_SAVE20",
        channelSlug: "eu-retail",
        subtotalNetAmount: 9_999n,
      });
      assert.equal(tooLow.valid, false);
      assert.equal(tooLow.reason, "MIN_ORDER_NOT_MET");

      // Exact minOrderAmount threshold passes -> kernel ORDER_VOUCHER PERCENTAGE
      const validPct = await service.resolveActiveVoucherForCart({
        code: "eu_save20",
        channelSlug: "eu-retail",
        subtotalNetAmount: 10_000n,
      });
      assert.equal(validPct.valid, true);
      assert.deepEqual(validPct.discountRecord, {
        discountId: "voucher:EU_SAVE20",
        name: "Voucher EU_SAVE20",
        kind: "ORDER_VOUCHER",
        value: { type: "PERCENTAGE", bps: 2_000 },
      });

      // Global channel voucher matches any channel -> kernel ORDER_VOUCHER FIXED
      const validFixed = await service.resolveActiveVoucherForCart({
        code: "GLOBAL500",
        channelSlug: "us-b2b",
        subtotalNetAmount: 1_000n,
      });
      assert.equal(validFixed.valid, true);
      assert.deepEqual(validFixed.discountRecord, {
        discountId: "voucher:GLOBAL500",
        name: "Voucher GLOBAL500",
        kind: "ORDER_VOUCHER",
        value: { type: "FIXED", amount: 500n },
      });

      // Deactivated voucher rejected as INACTIVE
      await service.toggleVoucher("EU_SAVE20");
      const inactive = await service.resolveActiveVoucherForCart({
        code: "EU_SAVE20",
        channelSlug: "eu-retail",
        subtotalNetAmount: 20_000n,
      });
      assert.equal(inactive.valid, false);
      assert.equal(inactive.reason, "INACTIVE");

      // Re-activate and exhaust usageLimit = 2
      await service.toggleVoucher("EU_SAVE20");
      assert.equal(await service.consumeVoucherUsage("EU_SAVE20"), true);
      assert.equal(await service.consumeVoucherUsage("EU_SAVE20"), true);
      const exhausted = await service.resolveActiveVoucherForCart({
        code: "EU_SAVE20",
        channelSlug: "eu-retail",
        subtotalNetAmount: 20_000n,
      });
      assert.equal(exhausted.valid, false);
      assert.equal(exhausted.reason, "USAGE_LIMIT_REACHED");
    } finally {
      await pool.close();
    }
  });

  it("prevents exceeding usageLimit under concurrent consumeVoucherUsage calls", async () => {
    const { pool, service } = await createMigratedService();
    try {
      await service.upsertVoucher({
        code: "SINGLE_DROP",
        discountType: "FIXED",
        discountValue: 2_500n,
        usageLimit: 1,
        isActive: true,
      });

      const attempts = Array.from({ length: 12 }, () =>
        service.consumeVoucherUsage("single_drop")
      );
      const results = await Promise.all(attempts);

      const successes = results.filter((ok) => ok === true);
      const failures = results.filter((ok) => ok === false);
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 11);

      const afterSingle = await service.getVoucher("SINGLE_DROP");
      assert.ok(afterSingle);
      assert.equal(afterSingle?.usedCount, 1);

      // Multi-use voucher (usageLimit = 3) under 10 concurrent checkouts
      await service.upsertVoucher({
        code: "LIMITED_3",
        discountType: "PERCENTAGE",
        discountValue: 1_000n,
        usageLimit: 3,
        isActive: true,
      });

      const multiResults = await Promise.all(
        Array.from({ length: 10 }, () => service.consumeVoucherUsage("LIMITED_3"))
      );
      assert.equal(multiResults.filter(Boolean).length, 3);
      assert.equal(multiResults.filter((r) => !r).length, 7);

      const afterMulti = await service.getVoucher("LIMITED_3");
      assert.equal(afterMulti?.usedCount, 3);

      // Inactive voucher cannot be consumed
      await service.upsertVoucher({
        code: "PAUSED_CODE",
        discountType: "FIXED",
        discountValue: 100n,
        usageLimit: 5,
        isActive: false,
      });
      assert.equal(await service.consumeVoucherUsage("PAUSED_CODE"), false);

      // Explicit transaction participation
      const txConsumed = await pool.withTransaction(async (tx) => {
        await service.upsertVoucher(
          {
            code: "TX_VOUCHER",
            discountType: "FIXED",
            discountValue: 300n,
            usageLimit: 1,
          },
          tx
        );
        return await service.consumeVoucherUsage("TX_VOUCHER", tx);
      });
      assert.equal(txConsumed, true);
      assert.equal((await service.getVoucher("TX_VOUCHER"))?.usedCount, 1);
      assert.equal(await service.releaseVoucherUsage("TX_VOUCHER"), true);
      assert.equal((await service.getVoucher("TX_VOUCHER"))?.usedCount, 0);
      assert.equal(await service.releaseVoucherUsage("TX_VOUCHER"), false);
    } finally {
      await pool.close();
    }
  });

  it("lists and upserts promotions in PostgreSQL", async () => {
    const { pool, service } = await createMigratedService();
    try {
      const created = await service.upsertPromotion({
        id: "promo-summer-cat",
        name: "Summer Catalogue 10% Off",
        type: "CATALOGUE",
        discountType: "PERCENTAGE",
        discountValue: 1_000n,
        channelSlugs: ["us-retail", "uk-retail"],
        minSubtotalAmount: 2_500n,
        isActive: true,
        startsAt: "2026-06-01T00:00:00.000Z",
        endsAt: "2026-09-01T00:00:00.000Z",
      });

      assert.equal(created.id, "promo-summer-cat");
      assert.equal(created.type, "CATALOGUE");
      assert.equal(created.discountType, "PERCENTAGE");
      assert.equal(created.discountValue, 1_000n);
      assert.deepEqual(created.channelSlugs, ["us-retail", "uk-retail"]);
      assert.equal(created.minSubtotalAmount, 2_500n);
      assert.equal(created.isActive, true);
      assert.equal(created.startsAt, "2026-06-01T00:00:00.000Z");
      assert.equal(created.endsAt, "2026-09-01T00:00:00.000Z");

      const updated = await service.upsertPromotion({
        id: "promo-summer-cat",
        name: "Summer Order $15 Off",
        type: "ORDER",
        discountType: "FIXED",
        discountValue: 1_500n,
        channelSlugs: ["us-retail"],
        minSubtotalAmount: 10_000n,
        isActive: false,
      });

      assert.equal(updated.name, "Summer Order $15 Off");
      assert.equal(updated.type, "ORDER");
      assert.equal(updated.discountType, "FIXED");
      assert.equal(updated.discountValue, 1_500n);
      assert.deepEqual(updated.channelSlugs, ["us-retail"]);
      assert.equal(updated.minSubtotalAmount, 10_000n);
      assert.equal(updated.isActive, false);
      assert.equal(updated.startsAt, null);
      assert.equal(updated.endsAt, null);
      assert.equal(updated.createdAt, created.createdAt);

      const list = await service.listPromotions(50);
      assert.equal(list.length, 1);
      assert.equal(list[0]?.id, "promo-summer-cat");
    } finally {
      await pool.close();
    }
  });

  it("enforces voucher validity windows, category scoping, and 20-way concurrent perCustomerLimit = 1 caps", async () => {
    const { pool, service } = await createMigratedService();
    try {
      await service.upsertVoucher({
        code: "WELCOME_ONCE",
        discountType: "PERCENTAGE",
        discountValue: 1_500n,
        channelSlug: "us-retail",
        minOrderAmount: 2_000n,
        usageLimit: 100,
        perCustomerLimit: 1,
        startsAt: "2026-12-01T00:00:00.000Z",
        endsAt: "2026-12-31T23:59:59.000Z",
        applicableCategorySlugs: ["mechanical-keyboards"],
        excludedProductSlugs: ["limited-edition-artisan"],
        isActive: true,
      });

      // 1. Before startsAt -> NOT_STARTED
      const early = await service.resolveActiveVoucherForCart({
        code: "WELCOME_ONCE",
        channelSlug: "us-retail",
        subtotalNetAmount: 5_000n,
        customerId: "cust_race_1",
        cartCategorySlugs: ["mechanical-keyboards"],
        nowIso: "2026-11-30T23:59:59.000Z",
      });
      assert.equal(early.valid, false);
      assert.equal(early.reason, "NOT_STARTED");

      // 2. After endsAt -> EXPIRED
      const expired = await service.resolveActiveVoucherForCart({
        code: "WELCOME_ONCE",
        channelSlug: "us-retail",
        subtotalNetAmount: 5_000n,
        customerId: "cust_race_1",
        cartCategorySlugs: ["mechanical-keyboards"],
        nowIso: "2027-01-01T00:00:01.000Z",
      });
      assert.equal(expired.valid, false);
      assert.equal(expired.reason, "EXPIRED");

      // 3. Wrong category or only excluded product -> CATEGORY_NOT_ELIGIBLE
      const wrongCat = await service.resolveActiveVoucherForCart({
        code: "WELCOME_ONCE",
        channelSlug: "us-retail",
        subtotalNetAmount: 5_000n,
        customerId: "cust_race_1",
        cartCategorySlugs: ["desk-mats"],
        nowIso: "2026-12-15T12:00:00.000Z",
      });
      assert.equal(wrongCat.valid, false);
      assert.equal(wrongCat.reason, "CATEGORY_NOT_ELIGIBLE");

      const excludedProd = await service.resolveActiveVoucherForCart({
        code: "WELCOME_ONCE",
        channelSlug: "us-retail",
        subtotalNetAmount: 5_000n,
        customerId: "cust_race_1",
        cartCategorySlugs: ["mechanical-keyboards"],
        cartProductSlugs: ["limited-edition-artisan"],
        nowIso: "2026-12-15T12:00:00.000Z",
      });
      assert.equal(excludedProd.valid, false);
      assert.equal(excludedProd.reason, "CATEGORY_NOT_ELIGIBLE");

      // 4. 20 concurrent parallel requests by the SAME customer racing for perCustomerLimit = 1
      const raceResults = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          service.consumeVoucherUsage("WELCOME_ONCE", undefined, {
            checkoutId: `chk_race_${idx}`,
            customerId: "cust_race_1",
            nowIso: "2026-12-15T12:00:00.000Z",
          })
        )
      );
      assert.equal(raceResults.filter(Boolean).length, 1);
      assert.equal(raceResults.filter((ok) => !ok).length, 19);

      const winnerIdx = raceResults.findIndex((ok) => ok === true);
      const winnerCheckoutId = `chk_race_${winnerIdx}`;

      // Cart resolution now rejects cust_race_1 with PER_CUSTOMER_LIMIT_REACHED
      const secondAttempt = await service.resolveActiveVoucherForCart({
        code: "WELCOME_ONCE",
        channelSlug: "us-retail",
        subtotalNetAmount: 5_000n,
        customerId: "cust_race_1",
        cartCategorySlugs: ["mechanical-keyboards"],
        nowIso: "2026-12-15T12:05:00.000Z",
      });
      assert.equal(secondAttempt.valid, false);
      assert.equal(secondAttempt.reason, "PER_CUSTOMER_LIMIT_REACHED");

      // A different customer (or guest email) can still redeem their own 1 allocation
      const otherGuestOk = await service.consumeVoucherUsage("WELCOME_ONCE", undefined, {
        checkoutId: "chk_guest_ok_1",
        guestEmail: "fresh.guest@example.test",
        nowIso: "2026-12-15T12:06:00.000Z",
      });
      assert.equal(otherGuestOk, true);
      const guestSecond = await service.consumeVoucherUsage("WELCOME_ONCE", undefined, {
        checkoutId: "chk_guest_ok_2",
        guestEmail: "FRESH.GUEST@example.test",
        nowIso: "2026-12-15T12:07:00.000Z",
      });
      assert.equal(guestSecond, false);

      // Releasing winner's cancelled checkout frees cust_race_1 to retry legitimately
      await service.releaseVoucherUsage("WELCOME_ONCE", undefined, {
        checkoutId: winnerCheckoutId,
      });
      const retryOk = await service.consumeVoucherUsage("WELCOME_ONCE", undefined, {
        checkoutId: "chk_race_retry_ok",
        customerId: "cust_race_1",
        nowIso: "2026-12-15T12:10:00.000Z",
      });
      assert.equal(retryOk, true);

      const redemptions = await service.listVoucherRedemptions({ voucherCode: "WELCOME_ONCE" });
      assert.equal(redemptions.length, 3);
      assert.equal(redemptions.filter((r) => r.status === "CONSUMED").length, 2);
      assert.equal(redemptions.filter((r) => r.status === "RELEASED").length, 1);
    } finally {
      await pool.close();
    }
  });
});
