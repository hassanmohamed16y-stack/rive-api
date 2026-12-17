import { BadRequestException } from "@nestjs/common";
import { AdminDashboardService } from "./admin-dashboard.service";

describe("D1 AdminDashboardService.getKpis input handling", () => {
  const prisma = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    productVariant: { count: jest.fn().mockResolvedValue(0) },
  };
  const service = new AdminDashboardService(prisma as never);
  beforeEach(() => jest.clearAllMocks());

  it("refuses a bad custom period with 400 and runs no query", async () => {
    await expect(service.getKpis("custom", { from: "2026-02-30", to: "2026-03-01" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.getKpis("custom", { from: "2026-03-05", to: "2026-03-01" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.getKpis("custom", {})).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("an empty shop: every value is 0 or null, never NaN / Infinity, series are zero-filled to the period length", async () => {
    const k = await service.getKpis("7d", {}, new Date("2026-06-15T10:00:00Z"));
    expect(k.metrics.revenue.series).toHaveLength(7);
    expect(k.metrics.revenue.series.every((p) => p.value === 0)).toBe(true);
    expect(k.metrics.averageOrderValue.current).toBeNull();
    expect(k.metrics.cancelledRate.current).toBeNull();
    expect(k.metrics.revenue.changePct).toBeNull();
    expect(JSON.stringify(k)).not.toMatch(/NaN|Infinity/);
    expect(k.from).toBe("2026-06-09");
    expect(k.to).toBe("2026-06-15");
  });
});
