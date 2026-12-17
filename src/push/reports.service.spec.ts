import { ReportsService, cairoClock, computeProfit } from "./reports.service";

const item = (productId: string, qty: number, price: number, name = productId) => ({
  quantity: qty,
  unitPrice: price,
  productVariant: { productId, product: { name } },
});

describe("computeProfit", () => {
  it("subtracts discount and product cost (shipping excluded)", () => {
    const r = computeProfit(
      [item("p1", 2, 400), item("p2", 1, 200)],
      100,
      new Map([
        ["p1", 150],
        ["p2", 80],
      ]),
    );
    expect(r).toEqual({ revenue: 900, cost: 380, profit: 520, marginPercent: 57.8, missingCostProducts: [] });
  });

  it("does not guess when a cost is missing", () => {
    const r = computeProfit([item("p1", 1, 400, "Robe"), item("p2", 1, 200, "Set")], 0, new Map([["p1", 150]]));
    expect(r.profit).toBeNull();
    expect(r.marginPercent).toBeNull();
    expect(r.missingCostProducts).toEqual(["Set"]);
  });
});

describe("cairoClock", () => {
  it("gives Cairo date, hour and weekday", () => {
    // 2026-11-08 is a Sunday; 08:30 UTC = 10:30 Cairo (UTC+2)
    expect(cairoClock(new Date("2026-11-08T08:30:00Z"))).toEqual({ date: "2026-11-08", hour: 10, weekday: 0, day: 8 });
  });
});

const fin = (status: string, paymentMethod: string, paymentStatus: string, totalAmount: string) => ({
  status,
  paymentMethod,
  paymentStatus,
  totalAmount,
});

describe("ReportsService financial policy (RIV-REV-049)", () => {
  it("today() reports active value, paid revenue, COD collected/uncollected and pending payment from the shared policy", async () => {
    const prisma: any = {
      alertSettings: { findUnique: jest.fn().mockResolvedValue({ dailySalesTarget: "1000.00" }) },
      order: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            fin("PAID", "ONLINE", "PAID", "400.00"),
            fin("DELIVERED", "COD", "PAID", "100.00"),
            fin("SHIPPED", "COD", "PENDING", "300.00"),
            fin("PENDING", "INSTAPAY", "PENDING", "50.00"),
            fin("CANCELLED", "ONLINE", "PENDING", "9999.00"),
          ]),
      },
    };
    const service = new ReportsService(prisma, { registerCheck: jest.fn() } as any);
    const t = await service.today(new Date("2026-11-05T12:00:00Z"));
    expect(t).toMatchObject({
      revenue: 850,
      activeOrderValue: 850,
      paidRevenue: 500,
      codCollected: 100,
      codUncollected: 300,
      pendingPayment: 50,
      orders: 4,
    });
    expect(t.activeOrderValue).toBe(t.paidRevenue + t.codUncollected + t.pendingPayment);
  });
});

describe("ReportsService.runChecks", () => {
  function make(settings: Record<string, unknown>, orders: any[] = []) {
    const prisma: any = {
      alertSettings: { findUnique: jest.fn().mockResolvedValue(settings) },
      order: {
        findMany: jest.fn().mockResolvedValue(orders),
        findUnique: jest.fn().mockResolvedValue({ discount: 0, items: [item("p1", 1, 500, "Robe")] }),
      },
      productCost: { findMany: jest.fn().mockResolvedValue([{ productId: "p1", costPrice: "450.00" }]) },
      operationalExpense: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: "300.00" } }) },
    };
    const push: any = {
      registerCheck: jest.fn(),
      draft: jest.fn((kind: string, title: string, body: string, url: string) => ({ kind, title, body, url })),
      notify: jest.fn().mockResolvedValue(true),
    };
    return { prisma, push, service: new ReportsService(prisma, push) };
  }

  it("announces the daily goal once it is reached", async () => {
    const { service, push } = make({ dailySalesTarget: "5000.00", lowProfitPercent: null }, [
      fin("CONFIRMED", "COD", "PENDING", "5200.00"),
    ]);
    await service.runChecks(new Date("2026-11-05T12:00:00Z")); // Thursday
    expect(push.notify).toHaveBeenCalledWith("target:2026-11-05", expect.objectContaining({ kind: "sales.target" }));
    expect(push.notify).toHaveBeenCalledTimes(1);
  });

  it("stays quiet below the goal and when no goal is set", async () => {
    const below = make({ dailySalesTarget: "9000.00" }, [fin("CONFIRMED", "COD", "PENDING", "5200.00")]);
    await below.service.runChecks(new Date("2026-11-05T12:00:00Z"));
    expect(below.push.notify).not.toHaveBeenCalled();
    const none = make({ dailySalesTarget: null });
    await none.service.runChecks(new Date("2026-11-05T12:00:00Z"));
    expect(none.push.notify).not.toHaveBeenCalled();
  });

  it("sends the weekly report on Sunday after 10:00 Cairo", async () => {
    const { service, push } = make({}, [
      { ...fin("PAID", "ONLINE", "PAID", "500"), discount: 0, items: [item("p1", 1, 500, "Robe")] },
    ]);
    await service.runChecks(new Date("2026-11-08T08:30:00Z"));
    const call = push.notify.mock.calls.find((c: any[]) => String(c[0]).startsWith("report:week:"));
    expect(call[0]).toBe("report:week:2026-11-08");
    expect(call[1].body).toContain("1 طلب");
    expect(call[1].body).toContain("Robe (1)");
  });

  it("warns about a low-margin order", async () => {
    const { service, push } = make({ lowProfitPercent: 25 }, [{ id: "o1", orderNumber: "RIV-1" }]);
    await service.runChecks(new Date("2026-11-05T12:00:00Z"));
    expect(push.notify).toHaveBeenCalledWith(
      "lowprofit:o1",
      expect.objectContaining({ kind: "order.low_profit", url: "/dashboard/orders/o1" }),
    );
    expect(push.draft.mock.calls.find((c: any[]) => c[0] === "order.low_profit")[1]).toContain("10%");
  });
});
