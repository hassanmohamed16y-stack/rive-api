import { NotFoundException } from "@nestjs/common";
import { hashGuestToken } from "../common/utils/order-ownership";
import { guestSessionHashFromHeader } from "../guest-sessions/guest-session-id";
import { OrdersService } from "./orders.service";

const SID = "S".repeat(43);
const order = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  orderNumber: "RIV-1",
  userId: null,
  guestAccessTokenHash: hashGuestToken("tok"),
  guestAccessTokenExpiresAt: new Date(Date.now() + 86_400_000),
  items: [],
  ...over,
});
const build = (row: unknown, entry: unknown) => {
  const prisma: any = {
    order: { findUnique: jest.fn().mockResolvedValue(row) },
    guestSessionEntry: { findFirst: jest.fn().mockResolvedValue(entry) },
  };
  return { prisma, service: new OrdersService(prisma, { record: jest.fn(), recordStrict: jest.fn() } as any) };
};

describe("guest browser session opens its own orders without a token", () => {
  it("S-01 the header value is hashed only when well formed", () => {
    expect(guestSessionHashFromHeader(SID)).toMatch(/^[0-9a-f]{64}$/);
    expect(guestSessionHashFromHeader("short")).toBeUndefined();
    expect(guestSessionHashFromHeader(undefined)).toBeUndefined();
    expect(guestSessionHashFromHeader(["a"])).toBeUndefined();
  });

  it("S-02 a live entry for this order opens it; the lookup is by session hash and order id", async () => {
    const { service, prisma } = build(order(), { id: "e1" });
    const h = guestSessionHashFromHeader(SID)!;
    await expect(service.findOne("RIV-1", { guestSessionHash: h })).resolves.toMatchObject({ id: "o1" });
    expect(prisma.guestSessionEntry.findFirst.mock.calls[0][0].where).toMatchObject({ sessionHash: h, orderId: "o1" });
  });

  it("S-03 no entry, or an expired token, gives the same 404 as a missing order", async () => {
    const h = guestSessionHashFromHeader(SID)!;
    await expect(build(order(), null).service.findOne("RIV-1", { guestSessionHash: h })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      build(order({ guestAccessTokenExpiresAt: new Date(Date.now() - 1) }), { id: "e1" }).service.findOne("RIV-1", {
        guestSessionHash: h,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("S-04 a request with neither token nor session never queries the session table", async () => {
    const { service, prisma } = build(order(), { id: "e1" });
    await expect(service.findOne("RIV-1", {})).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.guestSessionEntry.findFirst).not.toHaveBeenCalled();
  });
});
