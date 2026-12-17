import "reflect-metadata";
import { ValidationPipe } from "@nestjs/common";
import { AdminDashboardController } from "./admin-dashboard.controller";
import { AdminDashboardService } from "./admin-dashboard.service";
import { DashboardLimitQueryDto } from "./dto/dashboard-limit-query.dto";

/**
 * P2b-S3-001 / P2b-S3-002: the dashboard "recent" lists must return an explicit field allow-list (no guest credentials,
 * no full address/phone) and a validated, capped `limit`.
 */
describe("dashboard recent-orders / recent-customers (P2b-S3-001, P2b-S3-002)", () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const validate = (query: unknown) => pipe.transform(query, { type: "query", metatype: DashboardLimitQueryDto });

  it("P2b-S3-001: recent-orders uses select (no include) and never selects credentials or full contact data", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new AdminDashboardService({ order: { findMany } } as never);
    await service.getRecentOrders(5);
    const args = findMany.mock.calls[0][0];
    expect(args.include).toBeUndefined();
    expect(args.select).toBeDefined();
    for (const forbidden of [
      "guestAccessToken",
      "guestAccessTokenExpiresAt",
      "shippingAddress",
      "shippingPhone",
      "paymobTransactionId",
      "paymobIntentionId",
      "paymobOrderId",
      "paymentSessionId",
      "idempotencyKey",
      "customerEmail",
      "notes",
    ]) {
      expect(Object.keys(args.select)).not.toContain(forbidden);
    }
    expect(args.select.items).toBeUndefined();
  });

  it("P2b-S3-001: the response keeps the fields the dashboard widget shows", async () => {
    const created = new Date("2026-12-01T00:00:00Z");
    const findMany = jest.fn().mockResolvedValue([
      {
        id: "o1",
        orderNumber: "RIV-1",
        customerName: "Mona Adel",
        status: "PENDING",
        paymentStatus: "PENDING",
        paymentMethod: "COD",
        totalAmount: { toNumber: () => 250 },
        createdAt: created,
      },
    ]);
    const service = new AdminDashboardService({ order: { findMany } } as never);
    const out = await service.getRecentOrders(5);
    expect(out).toEqual([
      expect.objectContaining({ id: "o1", orderNumber: "RIV-1", customerName: "Mona Adel", totalAmount: 250 }),
    ]);
    expect(JSON.stringify(out)).not.toContain("guestAccessToken");
  });

  it("P2b-S3-002: limit is capped at 50 and must be a positive integer", async () => {
    await expect(validate({ limit: "100000" })).rejects.toThrow();
    await expect(validate({ limit: "1000000" })).rejects.toThrow();
    await expect(validate({ limit: "abc" })).rejects.toThrow();
    await expect(validate({ limit: "0" })).rejects.toThrow();
    await expect(validate({ limit: "-3" })).rejects.toThrow();
    await expect(validate({ limit: "50" })).resolves.toEqual(expect.objectContaining({ limit: 50 }));
    await expect(validate({})).resolves.toEqual(expect.objectContaining({ limit: 5 }));
  });

  it("P2b-S3-002: the controller handlers take the validated DTO and pass its limit through", async () => {
    const service = {
      getRecentOrders: jest.fn().mockResolvedValue([]),
      getRecentCustomers: jest.fn().mockResolvedValue([]),
    };
    const controller = new AdminDashboardController(service as never);
    const dto = Object.assign(new DashboardLimitQueryDto(), { limit: 7 });
    await controller.getRecentOrders(dto);
    await controller.getRecentCustomers(dto);
    expect(service.getRecentOrders).toHaveBeenCalledWith(7);
    expect(service.getRecentCustomers).toHaveBeenCalledWith(7);
  });

  it("P2b-S3-002: the service itself also clamps the limit (defence in depth)", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new AdminDashboardService({ order: { findMany }, user: { findMany } } as never);
    await service.getRecentOrders(100000);
    await service.getRecentCustomers(Number.NaN);
    expect(findMany.mock.calls[0][0].take).toBe(50);
    expect(findMany.mock.calls[1][0].take).toBe(5);
  });

  it("P2b-S3-001: recent-customers does not return phone or address", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new AdminDashboardService({ user: { findMany } } as never);
    await service.getRecentCustomers(5);
    const select = findMany.mock.calls[0][0].select;
    expect(Object.keys(select).sort()).toEqual(["createdAt", "email", "emailVerifiedAt", "fullName", "id"]);
  });
});
