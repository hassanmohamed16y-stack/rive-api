import { OrderStatus, PaymentMethod, PaymentStatus } from "../../generated/prisma/client";

/**
 * RIV-REV-047 / RIV-REV-049: ONE definition of the money figures shown in the Telegram report, the push reports,
 * the daily target and the profit summary. Amounts are integer piasters so nothing drifts.
 *
 *  - ACTIVE order: status is not CANCELLED / EXPIRED / REFUNDED.
 *  - activeOrderValue:  total of ACTIVE orders (booked sales; includes money not received yet).
 *  - paidRevenue:       THE revenue figure. Total of ACTIVE orders whose payment is PAID (money actually received: card, confirmed
 *                       transfer, collected COD), MINUS the confirmed refunds of those orders (partial or full).
 *                       A CANCELLED order that was settled as paid by hand (settle-card-payment) is held money, never revenue.
 *  - refunded:          the confirmed refunds taken off paidRevenue (only refunds of orders that count in paidRevenue).
 *  - codCollected:      the part of paidRevenue that is cash on delivery (the courier handed the money in).
 *  - codUncollected:    COD ACTIVE orders not yet collected (money still with the courier / customer).
 *  - pendingPayment:    non-COD ACTIVE orders whose payment is not PAID yet (waiting for card / transfer).
 * Invariant: activeOrderValue = paidRevenue + refunded + codUncollected + pendingPayment.
 *
 * P4-NEW-2..6: every report that shows revenue (dashboard, payments summary, analytics, Google Sheets, sales report, sales by region,
 * customer total spent, Telegram / push reports) uses THIS definition (see revenue-query.ts for the database side). A figure that is
 * different on purpose (for example the cash-on-delivery summary, which is about money in the courier's hands) says so where it is computed.
 */
export const INACTIVE_ORDER_STATUSES: readonly OrderStatus[] = [
  OrderStatus.CANCELLED,
  OrderStatus.EXPIRED,
  OrderStatus.REFUNDED,
];

export type FinancialOrderRow = {
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  totalAmount: unknown;
  /** Sum of the CONFIRMED refunds of this order, in piasters (leave out when unknown / none). */
  refundedPiasters?: number;
};

export type FinancialSummary = {
  orders: number;
  cancelled: number;
  activeOrders: number;
  activeOrderValuePiasters: number;
  paidRevenuePiasters: number;
  refundedPiasters: number;
  codCollectedPiasters: number;
  codUncollectedPiasters: number;
  pendingPaymentPiasters: number;
};

const toPiasters = (v: unknown): number => Math.round(Number(v) * 100);

const clampRefund = (refunded: number | undefined, amount: number): number =>
  Math.min(Math.max(Math.round(refunded ?? 0), 0), amount);

/**
 * The revenue ONE order contributes, in piasters: 0 unless it is ACTIVE and PAID, else its total minus its confirmed refunds.
 * The per-order form of summarizeFinancials().paidRevenuePiasters, for reports that group orders (by day, region, customer).
 */
export function orderNetRevenuePiasters(row: FinancialOrderRow): number {
  if (!isActiveOrder(row.status) || row.paymentStatus !== PaymentStatus.PAID) return 0;
  const amount = toPiasters(row.totalAmount);
  return amount - clampRefund(row.refundedPiasters, amount);
}

export function isActiveOrder(status: OrderStatus): boolean {
  return !INACTIVE_ORDER_STATUSES.includes(status);
}

export function summarizeFinancials(rows: readonly FinancialOrderRow[]): FinancialSummary {
  const s: FinancialSummary = {
    orders: rows.length,
    cancelled: 0,
    activeOrders: 0,
    activeOrderValuePiasters: 0,
    paidRevenuePiasters: 0,
    refundedPiasters: 0,
    codCollectedPiasters: 0,
    codUncollectedPiasters: 0,
    pendingPaymentPiasters: 0,
  };
  for (const o of rows) {
    if (o.status === OrderStatus.CANCELLED || o.status === OrderStatus.EXPIRED) s.cancelled += 1;
    if (!isActiveOrder(o.status)) continue;
    const amount = toPiasters(o.totalAmount);
    s.activeOrders += 1;
    s.activeOrderValuePiasters += amount;
    const paid = o.paymentStatus === PaymentStatus.PAID;
    const cod = o.paymentMethod === PaymentMethod.COD;
    if (paid) {
      const refunded = clampRefund(o.refundedPiasters, amount);
      s.paidRevenuePiasters += amount - refunded;
      s.refundedPiasters += refunded;
      if (cod) s.codCollectedPiasters += amount - refunded;
    } else if (cod) {
      s.codUncollectedPiasters += amount;
    } else {
      s.pendingPaymentPiasters += amount;
    }
  }
  return s;
}

export const piastersToEgp = (p: number): number => Math.round(p) / 100;

/** Adds `refundedPiasters` to rows that were loaded with their CONFIRMED refunds (`refunds: { where: { status: "CONFIRMED" }, select: { amountCents: true } }`). */
export function withRefundTotals<T extends { refunds?: ReadonlyArray<{ amountCents: number }> }>(
  rows: readonly T[],
): Array<T & { refundedPiasters: number }> {
  return rows.map((r) => ({ ...r, refundedPiasters: (r.refunds ?? []).reduce((a, f) => a + f.amountCents, 0) }));
}

/** Prisma select fragment that loads the CONFIRMED refunds of an order for withRefundTotals(). */
export const CONFIRMED_REFUNDS_SELECT = { where: { status: "CONFIRMED" as const }, select: { amountCents: true } };
