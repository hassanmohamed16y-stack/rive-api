import { AdminDashboardService } from "./admin-dashboard.service";

/** D2: the "needs attention" block shows each group only to someone who may open its page; counts only, no customer data. */
describe("AdminDashboardService.getAttention (permissions)", () => {
  const prisma = {
    order: {
      count: jest.fn().mockResolvedValue(3),
      findFirst: jest.fn().mockResolvedValue({ createdAt: new Date("2026-12-01T10:00:00Z") }),
    },
    returnRequest: { count: jest.fn().mockResolvedValue(2) },
    refund: { count: jest.fn().mockResolvedValue(1) },
    productVariant: { count: jest.fn().mockResolvedValue(4) },
    notificationOutbox: { count: jest.fn().mockResolvedValue(5) },
  };
  const service = new AdminDashboardService(prisma as never);
  const keys = async (u: { roleName?: string; permissions?: string[] }) =>
    (await service.getAttention(u)).items.map((i) => i.key);

  it("full_admin sees every group", async () => {
    expect(await keys({ roleName: "full_admin", permissions: [] })).toEqual([
      "ordersAwaitingConfirmation",
      "transferProofsToReview",
      "returnsOpen",
      "refundsNeedReview",
      "lowStock",
      "failedNotifications",
    ]);
  });

  it("stats.view alone (the dashboard permission) shows nothing else: no group leaks", async () => {
    expect(await keys({ roleName: "x", permissions: ["stats.view"] })).toEqual([]);
    expect(prisma.order.count).not.toHaveBeenCalled();
  });

  it("each group follows the permission of its own page", async () => {
    expect(await keys({ permissions: ["orders.view"] })).toEqual([
      "ordersAwaitingConfirmation",
      "transferProofsToReview",
      "returnsOpen",
    ]);
    expect(await keys({ permissions: ["refunds.view"] })).toEqual(["refundsNeedReview"]);
    expect(await keys({ permissions: ["products.view"] })).toEqual(["lowStock"]);
    expect(await keys({ permissions: ["orders.update_status"] })).toEqual(["failedNotifications"]);
  });

  it("total adds the counts; the oldest waiting order is reported as a timestamp only", async () => {
    const r = await service.getAttention({ roleName: "full_admin" });
    expect(r.total).toBe(3 + 3 + 2 + 1 + 4 + 5);
    expect(r.items[0].oldestAt).toBe("2026-12-01T10:00:00.000Z");
    expect(JSON.stringify(r)).not.toMatch(/phone|email|customerName|address/i);
  });
});
