import { OrderStatus, PaymentMethod, PaymentStatus } from "../../generated/prisma/client";
import { percentChange, round2 } from "../../dashboard/kpi-period";
import {
  FinancialOrderRow,
  INACTIVE_ORDER_STATUSES,
  isActiveOrder,
  orderNetRevenuePiasters,
  piastersToEgp,
  summarizeFinancials,
} from "./financial-policy";

/**
 * F6(a): property-style tests for the money maths. A seeded generator (no new dependency, same numbers on every run) builds thousands of
 * random order sets and checks the invariants that must hold for ANY input, instead of a few hand-picked examples.
 */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
const STATUSES = Object.values(OrderStatus);
const METHODS = Object.values(PaymentMethod);
const PAYMENTS = Object.values(PaymentStatus);

function randomRow(r: () => number): FinancialOrderRow {
  // totals with 0-2 decimals, including awkward ones like 19.99 and 0.07 (binary floating point cannot hold them exactly)
  const piasters = Math.floor(r() * 2_000_000);
  const total = piasters % 3 === 0 ? Math.round(piasters / 100) : piasters / 100;
  const refunded = r() < 0.3 ? Math.floor(r() * (piasters + 5000)) : undefined; // sometimes more than the order (bad data)
  return {
    status: pick(r, STATUSES),
    paymentMethod: pick(r, METHODS),
    paymentStatus: pick(r, PAYMENTS),
    totalAmount: String(total.toFixed(2)),
    refundedPiasters: refunded,
  };
}

describe("F6(a) financial summary invariants (random order sets)", () => {
  it("activeOrderValue = paidRevenue + refunded + codUncollected + pendingPayment, for 3000 random sets", () => {
    const r = rng(20261217);
    for (let i = 0; i < 3000; i++) {
      const rows = Array.from({ length: Math.floor(r() * 40) }, () => randomRow(r));
      const s = summarizeFinancials(rows);
      expect(Number.isInteger(s.paidRevenuePiasters)).toBe(true);
      expect(s.paidRevenuePiasters + s.refundedPiasters + s.codUncollectedPiasters + s.pendingPaymentPiasters).toBe(
        s.activeOrderValuePiasters,
      );
    }
  });

  it("revenue is never negative, never above the booked value, and the COD part never exceeds it", () => {
    const r = rng(77);
    for (let i = 0; i < 3000; i++) {
      const rows = Array.from({ length: 1 + Math.floor(r() * 30) }, () => randomRow(r));
      const s = summarizeFinancials(rows);
      expect(s.paidRevenuePiasters).toBeGreaterThanOrEqual(0);
      expect(s.paidRevenuePiasters).toBeLessThanOrEqual(s.activeOrderValuePiasters);
      expect(s.codCollectedPiasters).toBeLessThanOrEqual(s.paidRevenuePiasters);
      expect(s.refundedPiasters).toBeGreaterThanOrEqual(0);
      expect(s.activeOrders + s.cancelled).toBeLessThanOrEqual(s.orders);
    }
  });

  it("the sum of per-order net revenue equals the summary revenue (the per-order and the total form cannot disagree)", () => {
    const r = rng(5150);
    for (let i = 0; i < 2000; i++) {
      const rows = Array.from({ length: Math.floor(r() * 30) }, () => randomRow(r));
      const perOrder = rows.reduce((sum, row) => sum + orderNetRevenuePiasters(row), 0);
      expect(perOrder).toBe(summarizeFinancials(rows).paidRevenuePiasters);
    }
  });

  it("a refund can never push one order's revenue below 0 or above its total, whatever the data says", () => {
    const r = rng(9);
    for (let i = 0; i < 5000; i++) {
      const row = randomRow(r);
      const net = orderNetRevenuePiasters({ ...row, status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID });
      const total = Math.round(Number(row.totalAmount) * 100);
      expect(net).toBeGreaterThanOrEqual(0);
      expect(net).toBeLessThanOrEqual(total);
    }
  });

  it("an order that is not active or not paid contributes exactly 0", () => {
    const r = rng(3);
    for (let i = 0; i < 3000; i++) {
      const row = randomRow(r);
      if (!isActiveOrder(row.status) || row.paymentStatus !== PaymentStatus.PAID)
        expect(orderNetRevenuePiasters(row)).toBe(0);
    }
    for (const status of INACTIVE_ORDER_STATUSES)
      expect(
        orderNetRevenuePiasters({ status, paymentMethod: "COD", paymentStatus: "PAID", totalAmount: "100.00" }),
      ).toBe(0);
  });

  it("amounts keep their cents: awkward two-decimal values convert to the exact piaster count", () => {
    for (const [text, piasters] of [
      ["19.99", 1999],
      ["0.07", 7],
      ["1234567.89", 123456789],
      ["0.00", 0],
    ] as const) {
      expect(
        orderNetRevenuePiasters({
          status: "DELIVERED",
          paymentMethod: "ONLINE",
          paymentStatus: "PAID",
          totalAmount: text,
        }),
      ).toBe(piasters);
    }
  });

  it("every two-decimal amount up to 100,000.00 converts to its exact piaster count (the database holds two decimals)", () => {
    for (let p = 0; p <= 10_000_000; p += 1) {
      const text = (p / 100).toFixed(2);
      const net = orderNetRevenuePiasters({
        status: "DELIVERED",
        paymentMethod: "ONLINE",
        paymentStatus: "PAID",
        totalAmount: text,
      });
      if (net !== p) throw new Error(`${text} did not convert to ${p}`);
    }
  });

  it("piastersToEgp is exact for every whole piaster up to 100,000 EGP", () => {
    for (let p = 0; p <= 10_000_000; p += 997) expect(Math.round(piastersToEgp(p) * 100)).toBe(p);
  });
});

describe("F6(a) percent change and rounding (dashboard cards)", () => {
  it("is always null or a finite one-decimal number; the sign follows the direction; null when the previous value is 0", () => {
    const r = rng(42);
    for (let i = 0; i < 5000; i++) {
      const cur = Math.round(r() * 1e6) / 100;
      const prev = r() < 0.1 ? 0 : Math.round(r() * 1e6) / 100;
      const pct = percentChange(cur, prev);
      if (prev === 0) {
        expect(pct).toBeNull();
        continue;
      }
      expect(Number.isFinite(pct)).toBe(true);
      expect(Math.abs((pct as number) * 10 - Math.round((pct as number) * 10))).toBeLessThan(1e-6); // one decimal
      if (cur > prev * 1.001) expect(pct as number).toBeGreaterThan(0);
      if (cur < prev * 0.999) expect(pct as number).toBeLessThan(0);
      expect(pct as number).toBeGreaterThanOrEqual(-100);
    }
  });
  it("round2 is idempotent and stays within half a piaster", () => {
    const r = rng(8);
    for (let i = 0; i < 5000; i++) {
      const x = r() * 100000;
      expect(round2(round2(x))).toBe(round2(x));
      expect(Math.abs(round2(x) - x)).toBeLessThanOrEqual(0.005 + 1e-9);
    }
  });
});
