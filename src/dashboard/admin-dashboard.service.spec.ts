import { AdminDashboardService } from "./admin-dashboard.service";

describe("AdminDashboardService", () => {
  let service: AdminDashboardService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      // P5: revenue figures are aggregated by SQL; the arithmetic itself is covered against a real database (p4.db-revenue-reports, p5.db-report-scale)
      $queryRaw: jest.fn(),
      // P4-NEW-2: revenue subtracts the CONFIRMED refunds of the orders that count
      refund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amountCents: 0 } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      order: {
        count: jest.fn().mockResolvedValue(10),
        aggregate: jest.fn().mockResolvedValue({
          _sum: { totalAmount: 5000, discount: { toNumber: () => 200 } },
          _count: { _all: 3 },
        }),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      user: {
        count: jest.fn().mockResolvedValue(25),
        findMany: jest.fn().mockResolvedValue([]),
      },
      product: {
        count: jest.fn().mockResolvedValue(50),
      },
      productVariant: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([]),
      },
      orderItem: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
    };
    service = new AdminDashboardService(prisma as any);
  });

  it("returns aggregated overview statistics correctly", async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ orders: 3, gross: 500000n }]).mockResolvedValueOnce([{ cents: 0n }]);
    const overview = await service.getOverviewStats();
    expect(overview.ordersCount).toBe(10);
    expect(overview.customersCount).toBe(25);
    expect(overview.productsCount).toBe(50);
    expect(overview.revenue).toBe(5000);
    expect(overview.discounts).toBe(200);
  });

  it("RIV-REV-035: top products only count orders that are actual sales (not pending, cancelled, expired or refunded)", async () => {
    await service.getTopProducts(5);
    const where = prisma.orderItem.groupBy.mock.calls[0][0].where;
    expect(where.order.status.in).toEqual(["CONFIRMED", "PROCESSING", "PAID", "SHIPPED", "DELIVERED"]);
    for (const excluded of ["PENDING", "CANCELLED", "EXPIRED", "REFUNDED"])
      expect(where.order.status.in).not.toContain(excluded);
  });

  it("returns sales report", async () => {
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const q = strings.join("?");
      if (q.includes("to_char")) return [];
      return q.includes("AS gross") ? [{ orders: 3, gross: 500000n }] : [{ cents: 0n }];
    });
    const report = await service.getSalesReport();
    expect(report.overview.ordersCount).toBe(10);
    expect(report).toHaveProperty("generatedAt");
  });

  it("builds a zero-filled daily chart for the requested period", async () => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const q = strings.join("?");
      if (q.includes("to_char")) return [{ day: today, orders: 2, piasters: 30000n }];
      if (q.includes("COUNT(*)::int AS orders, COALESCE")) return [{ orders: 1, gross: 30000n }];
      return [{ cents: 0n }];
    });
    const report = await service.getSalesReport(7);

    expect(report.days).toBe(7);
    expect(report.chartData).toHaveLength(7);
    const last = report.chartData[report.chartData.length - 1];
    expect(last).toMatchObject({ sales: 300, orders: 2 });
    expect(report.chartData[0]).toMatchObject({ sales: 0, orders: 0 });
    expect(report.totalRevenue).toBe(300);
    expect(report.orderCount).toBe(2);
  });

  it("clamps invalid periods to a sane range", async () => {
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("COUNT(*)::int AS orders, COALESCE")
        ? [{ orders: 0, gross: 0n }]
        : strings.join("?").includes("to_char")
          ? []
          : [{ cents: 0n }],
    );
    expect((await service.getSalesReport(0)).days).toBe(30);
    expect((await service.getSalesReport(9999)).days).toBe(365);
  });

  it("calculates sales by category (rows come grouped from the database, richest first)", async () => {
    prisma.$queryRaw.mockResolvedValue([
      { id: "cat-2", name: "Nightwear", revenue: 50, qty: 1 },
      { id: "cat-1", name: "Lingerie", revenue: 200, qty: 2 },
    ]);
    const res = await service.getSalesByCategory(30);
    expect(res).toEqual([
      { categoryId: "cat-1", categoryName: "Lingerie", totalRevenue: 200, totalQuantitySold: 2 },
      { categoryId: "cat-2", categoryName: "Nightwear", totalRevenue: 50, totalQuantitySold: 1 },
    ]);
  });

  it("calculates sales by region (piasters from the database become EGP, richest first)", async () => {
    prisma.$queryRaw.mockResolvedValue([
      { region: "Alexandria", orders: 1, piasters: 20000n },
      { region: "Cairo", orders: 2, piasters: 45000n },
    ]);
    const res = await service.getSalesByRegion(30);
    expect(res).toEqual([
      { region: "Cairo", totalRevenue: 450, totalOrders: 2 },
      { region: "Alexandria", totalRevenue: 200, totalOrders: 1 },
    ]);
  });

  it("P5: the report statements are one grouped query each, never a findMany over every order", async () => {
    prisma.$queryRaw.mockResolvedValue([]);
    await service.getSalesByRegion();
    await service.getSalesByCategory();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    expect(prisma.refund.groupBy).not.toHaveBeenCalled();
  });
});
