import { OrderStatus, PaymentStatus, RefundStatus } from "../generated/prisma/client";
import { AdminDashboardService } from "./admin-dashboard.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/**
 * D1 on real PostgreSQL. The fixtures live in the year 2020 / 2025 (custom periods), so rows other suites create today
 * never change these numbers. Cairo was UTC+2 in March 2020 (no daylight saving) and UTC+3 in summer 2025.
 */
describeWithDatabase("AdminDashboardService.getKpis (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AdminDashboardService(prisma as never);
  const tag = `kpi${Date.now()}`;
  const orderIds: string[] = [];
  let n = 0;

  const mk = async (
    createdAt: string,
    o: { total: number; status: OrderStatus; pay?: PaymentStatus; phone?: string | null; refundCents?: number },
  ) => {
    const row = await prisma.order.create({
      data: {
        orderNumber: `RIV-${tag}-${n++}`,
        createdAt: new Date(createdAt),
        totalAmount: o.total,
        status: o.status,
        paymentStatus: o.pay ?? PaymentStatus.PENDING,
        shippingPhone: o.phone === undefined ? `${tag}-p${n}` : o.phone,
      },
    });
    orderIds.push(row.id);
    if (o.refundCents) {
      await prisma.refund.create({
        data: {
          orderId: row.id,
          status: RefundStatus.CONFIRMED,
          amountCents: o.refundCents,
          paymobTransactionId: `t-${tag}-${n}`,
          idempotencyKey: `k-${tag}-${n}`,
        },
      });
    }
    return row;
  };

  beforeAll(async () => {
    await prisma.$connect();
    // previous period 2020-03-07..09, current 2020-03-10..12 (Cairo days)
    await mk("2020-03-09T21:59:59Z", { total: 100, status: OrderStatus.PAID, pay: PaymentStatus.PAID }); // Cairo 23:59:59 on 03-09 -> previous
    await mk("2020-03-09T22:00:00Z", { total: 300, status: OrderStatus.PAID, pay: PaymentStatus.PAID }); // Cairo 00:00 on 03-10 -> current
    await mk("2020-03-11T10:00:00Z", {
      total: 200,
      status: OrderStatus.DELIVERED,
      pay: PaymentStatus.PAID,
      refundCents: 5000,
    });
    await mk("2020-03-11T11:00:00Z", { total: 80, status: OrderStatus.PENDING }); // active, unpaid: not revenue
    await mk("2020-03-12T09:00:00Z", { total: 999, status: OrderStatus.CANCELLED, pay: PaymentStatus.PAID }); // not revenue, counts as cancelled
    await mk("2020-03-12T10:00:00Z", { total: 999, status: OrderStatus.EXPIRED }); // ignored by the rate
    // a returning customer: same phone as an old order, so not "new" in the current period
    const old = await mk("2019-12-01T10:00:00Z", {
      total: 50,
      status: OrderStatus.DELIVERED,
      pay: PaymentStatus.PAID,
      phone: `${tag}-old`,
    });
    await mk("2020-03-12T12:00:00Z", { total: 60, status: OrderStatus.PENDING, phone: old.shippingPhone });
    // R1 "today": now = 2020-03-15 12:00:00 Cairo (10:00:00Z). Yesterday counts only up to 12:00:00 Cairo.
    await mk("2020-03-14T09:59:59Z", {
      total: 100,
      status: OrderStatus.PAID,
      pay: PaymentStatus.PAID,
      phone: `${tag}-t1`,
    }); // 11:59:59 yesterday: counted
    await mk("2020-03-14T10:00:00Z", {
      total: 400,
      status: OrderStatus.PAID,
      pay: PaymentStatus.PAID,
      phone: `${tag}-t2`,
    }); // 12:00:00 yesterday: NOT counted (cut is exclusive)
    await mk("2020-03-14T21:00:00Z", {
      total: 800,
      status: OrderStatus.PAID,
      pay: PaymentStatus.PAID,
      phone: `${tag}-t3`,
    }); // 23:00 yesterday: NOT counted
    await mk("2020-03-15T08:00:00Z", {
      total: 300,
      status: OrderStatus.PAID,
      pay: PaymentStatus.PAID,
      phone: `${tag}-t4`,
    }); // today
    // daylight saving: Cairo summer time began at midnight on Friday 2025-04-25 (that day has 23 hours)
    await mk("2025-04-25T20:59:59Z", { total: 10, status: OrderStatus.PENDING }); // Cairo 23:59:59 on 04-25 (UTC+3)
    await mk("2025-04-25T21:00:00Z", { total: 20, status: OrderStatus.PENDING }); // Cairo 00:00 on 04-26
  });
  afterAll(async () => {
    await prisma.refund.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.$disconnect();
  });

  const march = () => service.getKpis("custom", { from: "2020-03-10", to: "2020-03-12" });

  it("revenue is the one definition (paid, active, minus confirmed refunds), split at Cairo midnight, with zero-filled days", async () => {
    const k = await march();
    expect(k.days).toBe(3);
    expect(k.previous).toEqual({ from: "2020-03-07", to: "2020-03-09" });
    // current: 300 + (200 - 50) = 450 ; previous: 100
    expect(k.metrics.revenue.current).toBe(450);
    expect(k.metrics.revenue.previous).toBe(100);
    expect(k.metrics.revenue.changePct).toBe(350);
    expect(k.metrics.revenue.series).toEqual([
      { date: "2020-03-10", value: 300 },
      { date: "2020-03-11", value: 150 },
      { date: "2020-03-12", value: 0 },
    ]);
  });

  it("orders counts active orders; average order value divides revenue by paid active orders", async () => {
    const k = await march();
    // active current: 300(PAID) + 200 + 80 + 60 = 4 ; the cancelled and expired ones do not count. previous: 1
    expect(k.metrics.orders.current).toBe(4);
    expect(k.metrics.orders.previous).toBe(1);
    expect(k.metrics.orders.series.map((s) => s.value)).toEqual([1, 2, 1]);
    expect(k.metrics.averageOrderValue.current).toBe(225); // 450 / 2 paid orders
    expect(k.metrics.averageOrderValue.previous).toBe(100);
    expect(k.metrics.averageOrderValue.series.map((s) => s.value)).toEqual([300, 150, null]);
  });

  it("cancelled rate = (cancelled + refunded) / all but expired; a day with no orders has no rate", async () => {
    const k = await march();
    // current: 5 orders besides the expired one, 1 cancelled = 20 %. previous: 1 order, none cancelled = 0 %, so no percent change.
    expect(k.metrics.cancelledRate.current).toBe(20);
    expect(k.metrics.cancelledRate.previous).toBe(0);
    expect(k.metrics.cancelledRate.changePct).toBeNull();
    expect(k.metrics.cancelledRate.series.map((x) => x.value)).toEqual([0, 0, 50]);
  });

  it("new customers are first-time phones; a returning customer is not new; previous period compared", async () => {
    const k = await march();
    // current: phones of 300, 200, 80, cancelled, 60(returning, not new) = 4 new; expired one is ignored (it is its own phone but EXPIRED)
    expect(k.metrics.newCustomers.current).toBe(4);
    expect(k.metrics.newCustomers.previous).toBe(1);
    expect(k.metrics.newCustomers.series.reduce((s, p) => s + (p.value ?? 0), 0)).toBe(4);
  });

  it("a period with nothing before it has no percent change (null, never NaN) and no fake growth", async () => {
    const k = await service.getKpis("custom", { from: "2020-03-07", to: "2020-03-09" }); // previous 2020-03-04..06: empty
    expect(k.metrics.revenue.previous).toBe(0);
    expect(k.metrics.revenue.changePct).toBeNull();
    expect(k.metrics.orders.changePct).toBeNull();
    expect(k.metrics.averageOrderValue.previous).toBeNull();
    expect(k.metrics.averageOrderValue.changePct).toBeNull();
    expect(JSON.stringify(k)).not.toMatch(/NaN|Infinity/);
  });

  it("daylight-saving day boundary: 23:59:59 and 00:00 Cairo land on different days", async () => {
    const k = await service.getKpis("custom", { from: "2025-04-25", to: "2025-04-26" });
    expect(k.metrics.orders.series).toEqual([
      { date: "2025-04-25", value: 1 },
      { date: "2025-04-26", value: 1 },
    ]);
  });

  it("low stock is a snapshot with no previous value", async () => {
    const k = await march();
    expect(typeof k.metrics.lowStock.current).toBe("number");
    expect(k.metrics.lowStock.previous).toBeNull();
    expect(k.metrics.lowStock.changePct).toBeNull();
  });

  it("R1: today is compared with the SAME elapsed hours of yesterday, not the whole of yesterday", async () => {
    const k = await service.getKpis("today", {}, new Date("2020-03-15T10:00:00Z"));
    expect(k.previous).toEqual({ from: "2020-03-14", to: "2020-03-14", until: "12:00:00" });
    expect(k.metrics.revenue.current).toBe(300);
    expect(k.metrics.revenue.previous).toBe(100); // not 1300 (whole day)
    expect(k.metrics.revenue.changePct).toBe(200);
    expect(k.metrics.orders.previous).toBe(1);
    expect(k.metrics.newCustomers.previous).toBe(1);
  });

  it("R1: a 7-day period still compares with whole days (no cut-off)", async () => {
    const k = await service.getKpis("custom", { from: "2020-03-15", to: "2020-03-15" });
    expect(k.previous).toEqual({ from: "2020-03-14", to: "2020-03-14" });
    expect(k.metrics.revenue.previous).toBe(1300);
  });
});
