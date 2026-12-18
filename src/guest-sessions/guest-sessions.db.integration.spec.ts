/** RIV-REV-090 on real PostgreSQL: the server-side guest session never loses an order, is bounded, expires, and is isolated per browser. */
import { UnauthorizedException, BadRequestException } from "@nestjs/common";
import { randomBytes } from "crypto";
import { GuestSessionsService, MAX_GUEST_SESSION_ENTRIES, hashSessionId } from "./guest-sessions.service";
import { hashGuestToken } from "../common/utils/order-ownership";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;
const sid = () => randomBytes(32).toString("base64url");

describeWithDatabase("GuestSessionsService (real PostgreSQL, concurrent)", () => {
  const prisma = createPrismaClient();
  const service = new GuestSessionsService(prisma as never);
  const tag = `gs${Date.now()}`;
  const sessions: string[] = [];
  const newSession = () => {
    const s = sid();
    sessions.push(hashSessionId(s));
    return s;
  };
  let seq = 0;
  const mkOrder = async (over: Record<string, unknown> = {}) => {
    const n = `${tag}-${++seq}`;
    const token = `tok-${n}-${"x".repeat(12)}`;
    const order = await prisma.order.create({
      data: {
        orderNumber: n,
        customerName: "c",
        shippingAddress: "a",
        subtotal: 1,
        totalAmount: 1,
        guestAccessTokenHash: hashGuestToken(token),
        guestAccessTokenExpiresAt: new Date(Date.now() + 90 * 86_400_000),
        ...over,
      },
    });
    return { ...order, token };
  };
  beforeAll(() => prisma.$connect());
  afterAll(async () => {
    await prisma.guestSessionEntry.deleteMany({ where: { sessionHash: { in: sessions } } });
    await prisma.order.deleteMany({ where: { orderNumber: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  it("two orders appended at the same moment: BOTH are kept, in either completion order (repeated)", async () => {
    for (let i = 0; i < 15; i++) {
      const s = newSession();
      const [a, b] = await Promise.all([mkOrder(), mkOrder()]);
      await Promise.all([service.append(s, a.orderNumber, a.token), service.append(s, b.orderNumber, b.token)]);
      const got = (await service.list(s)).map((e) => e.orderNumber).sort();
      expect(got).toEqual([a.orderNumber, b.orderNumber].sort());
    }
  });

  it("many parallel appends: nothing lost up to the bound, never more than the bound", async () => {
    const s = newSession();
    const orders = await Promise.all(Array.from({ length: MAX_GUEST_SESSION_ENTRIES + 4 }, () => mkOrder()));
    await Promise.all(orders.map((o) => service.append(s, o.orderNumber, o.token)));
    const list = await service.list(s);
    expect(list).toHaveLength(MAX_GUEST_SESSION_ENTRIES);
    expect(await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(s) } })).toBe(
      MAX_GUEST_SESSION_ENTRIES,
    );
    // every surviving entry is one of the orders, and carries that order's own id/token
    for (const e of list) {
      const o = orders.find((x) => x.orderNumber === e.orderNumber)!;
      expect(e).toEqual({ orderNumber: o.orderNumber, orderId: o.id });
    }
  });

  it("sequentially the oldest entries fall off first", async () => {
    const s = newSession();
    const orders: Awaited<ReturnType<typeof mkOrder>>[] = [];
    for (let i = 0; i < MAX_GUEST_SESSION_ENTRIES + 2; i++) {
      const o = await mkOrder();
      orders.push(o);
      await service.append(s, o.orderNumber, o.token, new Date(Date.now() + i * 1000));
    }
    const names = (await service.list(s, new Date(Date.now() + 60_000))).map((e) => e.orderNumber);
    expect(names).toEqual(
      orders
        .slice(2)
        .map((o) => o.orderNumber)
        .reverse(),
    );
  });

  it("re-appending the same order refreshes it (no duplicate row)", async () => {
    const s = newSession();
    const o = await mkOrder();
    await Promise.all([service.append(s, o.orderNumber, o.token), service.append(s, o.orderNumber, o.token)]);
    expect(await service.list(s)).toHaveLength(1);
  });

  it("a wrong token, an unknown order or a USER order is refused and nothing is stored", async () => {
    const s = newSession();
    const o = await mkOrder();
    await expect(service.append(s, o.orderNumber, "wrong-token-value")).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.append(s, `${tag}-nope`, "whatever-token")).rejects.toBeInstanceOf(UnauthorizedException);
    const user = await prisma.user.create({
      data: { email: `${tag}@example.test`, passwordHash: "x", fullName: "u", role: "CUSTOMER" },
    });
    try {
      const uo = await mkOrder({ userId: user.id });
      await expect(service.append(s, uo.orderNumber, uo.token)).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      await prisma.order.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
    }
    expect(await service.list(s)).toEqual([]);
  });

  it("an expired order token cannot be added, and expired entries are neither listed nor kept", async () => {
    const s = newSession();
    const expired = await mkOrder({ guestAccessTokenExpiresAt: new Date(Date.now() - 1000) });
    await expect(service.append(s, expired.orderNumber, expired.token)).rejects.toBeInstanceOf(UnauthorizedException);
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.token);
    expect(await service.list(s)).toHaveLength(1);
    expect(await service.list(s, new Date(Date.now() + 31 * 86_400_000))).toEqual([]); // past the 30-day session lifetime
    const later = await mkOrder();
    await service.append(s, later.orderNumber, later.token, new Date(Date.now() + 31 * 86_400_000));
    expect(
      await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(s), orderNumber: o.orderNumber } }),
    ).toBe(0); // pruned
  });

  it("one browser never sees another browser's orders; clear removes one or all", async () => {
    const s1 = newSession();
    const s2 = newSession();
    const [a, b] = await Promise.all([mkOrder(), mkOrder()]);
    await service.append(s1, a.orderNumber, a.token);
    await service.append(s2, b.orderNumber, b.token);
    expect((await service.list(s1)).map((e) => e.orderNumber)).toEqual([a.orderNumber]);
    expect((await service.list(s2)).map((e) => e.orderNumber)).toEqual([b.orderNumber]);
    await service.append(s1, b.orderNumber, b.token);
    expect(await service.clear(s1, a.orderNumber)).toEqual({ cleared: 1, remaining: 1 });
    expect((await service.list(s1)).map((e) => e.orderNumber)).toEqual([b.orderNumber]);
    expect(await service.clear(s1)).toEqual({ cleared: 1, remaining: 0 });
    expect((await service.list(s2)).map((e) => e.orderNumber)).toEqual([b.orderNumber]); // untouched
  });

  it("the raw session id is never stored (only its hash); malformed ids are refused", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.token);
    const rows = await prisma.$queryRaw<
      Array<{ sessionHash: string }>
    >`SELECT "sessionHash" FROM "GuestSessionEntry" WHERE "orderNumber" = ${o.orderNumber}`;
    expect(rows[0].sessionHash).toBe(hashSessionId(s));
    expect(rows[0].sessionHash).not.toContain(s);
    for (const bad of [undefined, "", "short", "a".repeat(200), "has space ".repeat(6)]) {
      await expect(service.list(bad)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.append(bad, o.orderNumber, o.token)).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  // ------------------------------------------------------------- P2-E-001 (batch 3.3)

  it("GS-1 no token (plain or copied) is kept in the session table or returned by the list", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.token);
    const row = await prisma.guestSessionEntry.findFirstOrThrow({ where: { sessionHash: hashSessionId(s) } });
    expect(row.token).toBeNull();
    expect(await service.list(s)).toEqual([{ orderNumber: o.orderNumber, orderId: o.id }]);
    expect(JSON.stringify(await service.list(s))).not.toContain(o.token);
  });

  it("GS-2 the entry follows the order: a replaced token hash does not hide it, an expired token does", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.token);
    await prisma.order.update({
      where: { id: o.id },
      data: { guestAccessTokenHash: hashGuestToken(`rotated-${o.token}`) },
    });
    expect((await service.list(s))[0].orderId).toBe(o.id);
    await prisma.order.update({
      where: { id: o.id },
      data: { guestAccessTokenExpiresAt: new Date(Date.now() - 1000) },
    });
    expect(await service.list(s)).toEqual([]);
  });

  it("GS-3 deleting an order deletes its session entries (foreign key, cascade)", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.token);
    await prisma.order.delete({ where: { id: o.id } });
    expect(await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(s) } })).toBe(0);
  });

  it("GS-4 the purge deletes expired entries of every session and keeps the live ones", async () => {
    const live = newSession();
    const stale = newSession();
    const a = await mkOrder();
    const b = await mkOrder();
    await service.append(live, a.orderNumber, a.token);
    await service.append(stale, b.orderNumber, b.token);
    await prisma.guestSessionEntry.updateMany({
      where: { sessionHash: hashSessionId(stale) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const r = await service.purgeExpired();
    expect(r.deleted).toBeGreaterThanOrEqual(1);
    expect(await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(stale) } })).toBe(0);
    expect(await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(live) } })).toBe(1);
  });
});

describeWithDatabase("guest token hash on real PostgreSQL", () => {
  const prisma = createPrismaClient();
  const tag = `gh${Date.now()}`;
  const base = { customerName: "c", shippingAddress: "a", subtotal: 1, totalAmount: 1 };
  beforeAll(() => prisma.$connect());
  afterAll(async () => {
    await prisma.order.deleteMany({ where: { orderNumber: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  it("GH-1 the stored value is the hash, the unique index refuses a second order with the same hash", async () => {
    const token = "t".repeat(64);
    const a = await prisma.order.create({
      data: { ...base, orderNumber: `${tag}-a`, guestAccessTokenHash: hashGuestToken(token) },
    });
    expect(a.guestAccessTokenHash).toBe(hashGuestToken(token));
    expect(a.guestAccessTokenHash).not.toBe(token);
    await expect(
      prisma.order.create({ data: { ...base, orderNumber: `${tag}-b`, guestAccessTokenHash: hashGuestToken(token) } }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("GH-2 session ownership: a live entry opens the order through the service, another session does not", async () => {
    const { OrdersService } = await import("../orders/orders.service");
    const service = new OrdersService(prisma as never, { record: jest.fn(), recordStrict: jest.fn() } as never);
    const token = "u".repeat(64);
    const o = await prisma.order.create({
      data: {
        ...base,
        orderNumber: `${tag}-s`,
        guestAccessTokenHash: hashGuestToken(token),
        guestAccessTokenExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const sessions = new GuestSessionsService(prisma as never);
    const mine = sid();
    const other = sid();
    await sessions.append(mine, o.orderNumber, token);
    await expect(service.findOne(o.orderNumber, { guestSessionHash: hashSessionId(mine) })).resolves.toMatchObject({
      id: o.id,
    });
    await expect(service.findOne(o.orderNumber, { guestSessionHash: hashSessionId(other) })).rejects.toThrow();
    await expect(service.findOne(o.orderNumber, { guestAccessToken: token })).resolves.toMatchObject({ id: o.id });
    await expect(service.findOne(o.orderNumber, { guestAccessToken: "x".repeat(64) })).rejects.toThrow();
    await prisma.guestSessionEntry.deleteMany({ where: { sessionHash: hashSessionId(mine) } });
  });
});
