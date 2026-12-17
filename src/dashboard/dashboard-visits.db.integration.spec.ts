import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { createPrismaClient } from "../prisma/client-factory";
import { AdminDashboardService } from "./admin-dashboard.service";
import { MIN_VISITORS_FOR_RATE } from "./dashboard-visits";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** D3 card numbers on real PostgreSQL. Fixture days are in 2032 (Cairo winter, UTC+2): previous 2032-02-07..09, current 2032-02-10..12. */
describeWithDatabase("AdminDashboardService.getVisitStats (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AdminDashboardService(prisma as never);
  const tag = `vs${Date.now()}`;
  const orderIds: string[] = [];
  let n = 0;
  const order = async (createdAt: string) => {
    const o = await prisma.order.create({
      data: {
        orderNumber: `RIV-${tag}-${n++}`,
        createdAt: new Date(createdAt),
        totalAmount: 100,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
        shippingPhone: `${tag}-${n}`,
      },
    });
    orderIds.push(o.id);
  };
  const totals = (d: string, views: number, unique: number) =>
    prisma.$executeRaw`INSERT INTO "VisitDailyTotals" ("day","pageViews","uniqueVisitors") VALUES (${d}::date, ${views}, ${unique}) ON CONFLICT ("day") DO UPDATE SET "pageViews" = ${views}, "uniqueVisitors" = ${unique}`;
  const NOW = new Date("2032-03-01T10:00:00Z");
  const period = () => service.getVisitStats("custom", { from: "2032-02-10", to: "2032-02-12" }, NOW);

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.$executeRaw`DELETE FROM "VisitDailyTotals" WHERE "day" >= '2032-01-01'`;
    await totals("2032-02-08", 400, 200); // previous: 200 visitors
    await totals("2032-02-10", 300, 100);
    await totals("2032-02-11", 600, 200);
    await totals("2032-02-12", 50, 5); // a quiet day: no trend point for the rate
    // previous period: 4 orders; current: 6 orders
    for (const t of ["2032-02-07T10:00:00Z", "2032-02-08T10:00:00Z", "2032-02-08T11:00:00Z", "2032-02-09T10:00:00Z"])
      await order(t);
    for (const t of [
      "2032-02-10T10:00:00Z",
      "2032-02-10T11:00:00Z",
      "2032-02-11T10:00:00Z",
      "2032-02-11T11:00:00Z",
      "2032-02-11T12:00:00Z",
      "2032-02-12T10:00:00Z",
    ])
      await order(t);
  });
  afterAll(async () => {
    await prisma.$executeRaw`DELETE FROM "VisitDailyTotals" WHERE "day" >= '2032-01-01'`;
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.$disconnect();
  });

  it("visitors, page views, conversion = orders / visitors, with the previous period", async () => {
    const k = await period();
    expect(k.consentOnly).toBe(true);
    expect(k.metrics.visitors).toMatchObject({ current: 305, previous: 200 });
    expect(k.metrics.pageViews).toMatchObject({ current: 950, previous: 400 });
    expect(k.metrics.conversionRate.current).toBe(1.97); // 6 / 305
    expect(k.metrics.conversionRate.previous).toBe(2); // 4 / 200
    expect(k.metrics.conversionRate.changePct).toBe(-1.5);
    expect(k.metrics.visitors.changePct).toBe(52.5);
    expect(k.enoughData).toBe(true);
  });

  it("the trend: one point per day, zero-filled visits, no rate point on a quiet day", async () => {
    const k = await period();
    expect(k.metrics.visitors.series.map((p) => p.value)).toEqual([100, 200, 5]);
    expect(k.metrics.conversionRate.series.map((p) => p.value)).toEqual([2, 1.5, null]);
  });

  it("too few visitors: no rate at all, never a misleading number", async () => {
    const k = await service.getVisitStats("custom", { from: "2032-02-12", to: "2032-02-12" }, NOW);
    expect(MIN_VISITORS_FOR_RATE).toBe(100);
    expect(k.enoughData).toBe(false);
    expect(k.metrics.conversionRate.current).toBeNull();
    expect(k.metrics.conversionRate.changePct).toBeNull();
    expect(k.metrics.visitors.current).toBe(5);
  });

  it("a period with no previous visit data gives a null change, not Infinity", async () => {
    const k = await service.getVisitStats("custom", { from: "2032-02-14", to: "2032-02-14" }, NOW);
    expect(k.metrics.visitors.changePct).toBeNull();
    expect(JSON.stringify(k)).not.toMatch(/NaN|Infinity/);
  });

  it("today has no previous value (visit counts cannot be cut at the same hour)", async () => {
    const k = await service.getVisitStats("today", {}, new Date("2032-02-11T10:00:00Z"));
    expect(k.previous).toBeNull();
    expect(k.metrics.visitors.previous).toBeNull();
    expect(k.metrics.visitors.current).toBe(200);
  });
});
