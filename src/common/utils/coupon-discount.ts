import { Decimal } from "@prisma/client/runtime/client";
import { CouponType } from "../../generated/prisma/client";

/**
 * The discount a coupon gives on a goods subtotal, in EGP with two decimals (half up, the same rounding the database applies to
 * a numeric(10,2) column). It is rounded HERE, before the order total is built, so that the stored discount and the stored total
 * always agree: total = subtotal - discount + shipping + fees, to the piaster. A percentage never exceeds the subtotal.
 */
export function computeCouponDiscount(subtotal: Decimal, type: CouponType, value: number | Decimal): Decimal {
  const raw = type === CouponType.PERCENTAGE ? subtotal.times(new Decimal(value)).dividedBy(100) : new Decimal(value);
  return Decimal.min(raw, subtotal).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}
