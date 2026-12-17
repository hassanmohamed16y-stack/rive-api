/**
 * P3 batch 3.3: P2-A-007 (order tracking: misses are not written to the audit table; the limiter is keyed on
 * order number + caller address, with a higher per-order ceiling) and P2-A-009 (public coupon validation answers
 * the same for an unknown, inactive, expired or used-up code). P2-A-008 is documented, not changed (see report).
 */
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { ThrottlerException } from "@nestjs/throttler";
import { CouponType } from "../generated/prisma/client";
import { CouponsService } from "../coupons/coupons.service";
import { OrdersService } from "./orders.service";

function makeOrders(order: unknown = null) {
  const prisma: any = { order: { findUnique: jest.fn().mockResolvedValue(order) } };
  const audit = { record: jest.fn().mockResolvedValue(undefined), recordStrict: jest.fn() };
  return { service: new OrdersService(prisma, audit as any), audit };
}
const track = (s: OrdersService, orderNumber: string, ip?: string) =>
  s.trackOrder({ orderNumber, phone: "01000000000" } as any, ip);

describe("P2-A-007: order tracking", () => {
  it("a failed lookup is not written to the audit table", async () => {
    const { service, audit } = makeOrders(null);
    await expect(track(service, "RIV-NOPE-1", "203.0.113.1")).rejects.toBeInstanceOf(NotFoundException);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("3 lookups a minute per (order, address): the 4th from the SAME address is refused", async () => {
    const { service } = makeOrders(null);
    for (let i = 0; i < 3; i++) await track(service, "RIV-A-1", "203.0.113.1").catch(() => undefined);
    await expect(track(service, "RIV-A-1", "203.0.113.1")).rejects.toBeInstanceOf(ThrottlerException);
  });

  it("a stranger using up his 3 lookups does not lock the real customer out (another address)", async () => {
    const { service } = makeOrders(null);
    for (let i = 0; i < 3; i++) await track(service, "RIV-A-2", "203.0.113.66").catch(() => undefined);
    await expect(track(service, "RIV-A-2", "203.0.113.66")).rejects.toBeInstanceOf(ThrottlerException);
    await expect(track(service, "RIV-A-2", "198.51.100.5")).rejects.toBeInstanceOf(NotFoundException); // not 429
  });

  it("many addresses together are still capped per order (30 a minute): phone guessing stays bounded", async () => {
    const { service } = makeOrders(null);
    for (let i = 0; i < 30; i++) await track(service, "RIV-A-3", `10.0.0.${i}`).catch(() => undefined);
    await expect(track(service, "RIV-A-3", "10.0.1.1")).rejects.toBeInstanceOf(ThrottlerException);
  });
});

describe("P2-A-009: public coupon validation does not tell the states apart", () => {
  const now = Date.now();
  const base = {
    id: "c1",
    code: "SAVE10",
    type: CouponType.PERCENTAGE,
    value: { toNumber: () => 10 },
    isActive: true,
    expiresAt: null,
    usageLimit: null,
    usageCount: 0,
    minOrderAmount: null,
  };
  const message = async (coupon: unknown) => {
    const prisma: any = { coupon: { findUnique: jest.fn().mockResolvedValue(coupon) } };
    const service = new CouponsService(prisma, { record: jest.fn() } as any);
    const error: any = await service.validateCoupon("SAVE10", 500).catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    return JSON.stringify(error.getResponse());
  };

  it("unknown, inactive, expired and used-up codes get exactly the same answer", async () => {
    const answers = await Promise.all([
      message(null),
      message({ ...base, isActive: false }),
      message({ ...base, expiresAt: new Date(now - 1000) }),
      message({ ...base, usageLimit: 5, usageCount: 5 }),
    ]);
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain("Coupon is invalid or inactive");
  });
});
