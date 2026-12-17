import { OrderStatus as S, PaymentMethod as M, PaymentStatus as P } from "../../generated/prisma/client";
import { isActiveOrder, orderNetRevenuePiasters, summarizeFinancials, withRefundTotals } from "./financial-policy";

const row = (status: S, paymentMethod: M, paymentStatus: P, totalAmount: string) => ({
  status,
  paymentMethod,
  paymentStatus,
  totalAmount,
});

describe("financial policy (RIV-REV-047 / 049)", () => {
  it("separates active value, paid revenue, COD collected/uncollected and pending payment", () => {
    const s = summarizeFinancials([
      row(S.PAID, M.ONLINE, P.PAID, "100.00"), // paid card
      row(S.PAID, M.INSTAPAY, P.PAID, "50.50"), // confirmed transfer
      row(S.DELIVERED, M.COD, P.PAID, "200.00"), // COD collected
      row(S.SHIPPED, M.COD, P.PENDING, "300.00"), // COD with the courier
      row(S.PENDING, M.ONLINE, P.PENDING, "70.00"), // waiting for card
      row(S.PENDING, M.VODAFONE_CASH, P.PENDING, "30.00"), // waiting for transfer
      row(S.CANCELLED, M.COD, P.PENDING, "999.00"),
      row(S.EXPIRED, M.ONLINE, P.PENDING, "888.00"),
      row(S.REFUNDED, M.ONLINE, P.REFUNDED, "777.00"),
    ]);
    expect(s).toEqual({
      orders: 9,
      cancelled: 2,
      activeOrders: 6,
      activeOrderValuePiasters: 75050,
      paidRevenuePiasters: 35050,
      refundedPiasters: 0,
      codCollectedPiasters: 20000,
      codUncollectedPiasters: 30000,
      pendingPaymentPiasters: 10000,
    });
    expect(s.activeOrderValuePiasters).toBe(
      s.paidRevenuePiasters + s.refundedPiasters + s.codUncollectedPiasters + s.pendingPaymentPiasters,
    );
  });
  it("an uncollected COD order never counts as paid revenue; a collected one does", () => {
    expect(summarizeFinancials([row(S.CONFIRMED, M.COD, P.PENDING, "10")]).paidRevenuePiasters).toBe(0);
    expect(summarizeFinancials([row(S.DELIVERED, M.COD, P.PAID, "10")]).paidRevenuePiasters).toBe(1000);
  });
  it("is empty-safe and exact in piasters (no float drift)", () => {
    expect(summarizeFinancials([]).activeOrderValuePiasters).toBe(0);
    expect(
      summarizeFinancials(Array.from({ length: 10 }, () => row(S.PAID, M.ONLINE, P.PAID, "0.10"))).paidRevenuePiasters,
    ).toBe(100);
  });
  it("active = not cancelled / expired / refunded", () => {
    expect([S.PENDING, S.CONFIRMED, S.PROCESSING, S.PAID, S.SHIPPED, S.DELIVERED].every(isActiveOrder)).toBe(true);
    expect([S.CANCELLED, S.EXPIRED, S.REFUNDED].some(isActiveOrder)).toBe(false);
  });

  it("P4-NEW-2/4: revenue = paid active orders minus confirmed refunds; cancelled-but-paid is never revenue", () => {
    const withRefund = (r: ReturnType<typeof row>, refundedPiasters: number) => ({ ...r, refundedPiasters });
    const s = summarizeFinancials([
      row(S.DELIVERED, M.COD, P.PAID, "100"), // A
      row(S.PAID, M.ONLINE, P.PAID, "300"), // C
      row(S.CANCELLED, M.ONLINE, P.PAID, "400"), // D: settled by hand after the cancellation
      withRefund(row(S.DELIVERED, M.ONLINE, P.PAID, "500"), 5000), // E: 50 paid back
      withRefund(row(S.REFUNDED, M.ONLINE, P.REFUNDED, "600"), 60000), // F: fully refunded, already out
    ]);
    expect(s.paidRevenuePiasters).toBe(85000);
    expect(s.refundedPiasters).toBe(5000); // only the refund of an order that counts
    expect(s.codCollectedPiasters).toBe(10000);
  });
  it("a refund can never push an order below zero, and is ignored when the order is not paid", () => {
    expect(orderNetRevenuePiasters({ ...row(S.PAID, M.ONLINE, P.PAID, "10"), refundedPiasters: 999999 })).toBe(0);
    expect(orderNetRevenuePiasters({ ...row(S.PENDING, M.ONLINE, P.PENDING, "10"), refundedPiasters: 500 })).toBe(0);
    expect(orderNetRevenuePiasters(row(S.DELIVERED, M.COD, P.PENDING, "10"))).toBe(0);
  });
  it("withRefundTotals sums the confirmed refunds loaded with the order", () => {
    const [a] = withRefundTotals([{ refunds: [{ amountCents: 100 }, { amountCents: 250 }] }]);
    expect(a.refundedPiasters).toBe(350);
    expect(withRefundTotals([{}])[0].refundedPiasters).toBe(0);
  });
});
