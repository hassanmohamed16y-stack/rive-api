import { Decimal } from "@prisma/client/runtime/client";
import { CouponType } from "../../generated/prisma/client";
import { computeCouponDiscount } from "./coupon-discount";

// Small deterministic generator so a failure can be reproduced.
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("computeCouponDiscount", () => {
  it("rounds a percentage discount to the piaster, half up", () => {
    expect(computeCouponDiscount(new Decimal("10.05"), CouponType.PERCENTAGE, 10).toString()).toBe("1.01");
    expect(computeCouponDiscount(new Decimal("33.33"), CouponType.PERCENTAGE, 15).toString()).toBe("5");
    expect(computeCouponDiscount(new Decimal("100"), CouponType.PERCENTAGE, 12.5).toString()).toBe("12.5");
  });

  it("never exceeds the subtotal, for either type", () => {
    expect(computeCouponDiscount(new Decimal("40"), CouponType.PERCENTAGE, 250).toString()).toBe("40");
    expect(computeCouponDiscount(new Decimal("40"), CouponType.FIXED, 90).toString()).toBe("40");
  });

  it("keeps stored discount and total consistent for random baskets (property check)", () => {
    const rnd = lcg(20261217);
    for (let n = 0; n < 5000; n++) {
      const subtotal = new Decimal(Math.floor(rnd() * 5_000_000) + 1).dividedBy(100);
      const type = rnd() < 0.5 ? CouponType.PERCENTAGE : CouponType.FIXED;
      const value =
        type === CouponType.PERCENTAGE ? Math.floor(rnd() * 10_000 + 1) / 100 : Math.floor(rnd() * 100_000 + 1) / 100;
      const shipping = new Decimal(Math.floor(rnd() * 20_000)).dividedBy(100);
      const discount = computeCouponDiscount(subtotal, type, value);

      expect(discount.decimalPlaces()).toBeLessThanOrEqual(2);
      expect(discount.greaterThanOrEqualTo(0)).toBe(true);
      expect(discount.lessThanOrEqualTo(subtotal)).toBe(true);
      // What the database stores for each figure equals the figure itself, so the parts add up to the stored total.
      const total = subtotal.minus(discount).plus(shipping);
      expect(total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).equals(total)).toBe(true);
      expect(total.greaterThanOrEqualTo(shipping)).toBe(true);
    }
  });
});
