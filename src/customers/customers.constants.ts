import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { orderNetRevenuePiasters } from "../common/utils/financial-policy";

export const CUSTOMER_TIER_THRESHOLDS = {
  VIP: 10000,
  REGULAR: 2000,
  NEW: 0,
} as const;

export type CustomerTier = "NEW" | "REGULAR" | "VIP";

export function calculateCustomerTier(totalSpent: number): CustomerTier {
  if (totalSpent >= CUSTOMER_TIER_THRESHOLDS.VIP) {
    return "VIP";
  }
  if (totalSpent >= CUSTOMER_TIER_THRESHOLDS.REGULAR) {
    return "REGULAR";
  }
  return "NEW";
}

/**
 * What a customer has spent: the ONE revenue definition (financial-policy.ts) applied to their orders: paid, active (not cancelled /
 * expired / refunded), minus confirmed refunds. A cancelled order that was settled as paid by hand is not money spent; a delivered
 * cash-on-delivery order that was not collected yet is not spent either. One definition for the customers list, the tier filter and
 * the customers export. `refunds` are the order's CONFIRMED refunds (select them with the order).
 */
export function customerTotalSpent(
  orders:
    | Array<{
        totalAmount: unknown;
        paymentStatus: PaymentStatus;
        status: OrderStatus;
        paymentMethod?: PaymentMethod;
        refunds?: Array<{ amountCents: number }>;
      }>
    | undefined,
): number {
  const piasters = (orders ?? []).reduce(
    (sum, order) =>
      sum +
      orderNetRevenuePiasters({
        ...order,
        paymentMethod: order.paymentMethod ?? PaymentMethod.COD,
        refundedPiasters: (order.refunds ?? []).reduce((a, r) => a + r.amountCents, 0),
      }),
    0,
  );
  return piasters / 100;
}
