/** RIV-REV-090 on real PostgreSQL: the server-side guest session never loses an order, is bounded, expires, and is isolated per browser. */
import { UnauthorizedException, BadRequestException } from "@nestjs/common";
import { randomBytes } from "crypto";
import { GuestSessionsService, MAX_GUEST_SESSION_ENTRIES, hashSessionId } from "./guest-sessions.service";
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
  const mkOrder = (over: Record<string, unknown> = {}) => {
    const n = `${tag}-${++seq}`;
    return prisma.order.create({
      data: {
        orderNumber: n,
        customerName: "c",
        shippingAddress: "a",
        subtotal: 1,
        totalAmount: 1,
        guestAccessToken: `tok-${n}-${"x".repeat(12)}`,
        guestAccessTokenExpiresAt: new Date(Date.now() + 90 * 86_400_000),
        ...over,
      },
    });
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
      await Promise.all([
        service.append(s, a.orderNumber, a.guestAccessToken!),
        service.append(s, b.orderNumber, b.guestAccessToken!),
      ]);
      const got = (await service.list(s)).map((e) => e.orderNumber).sort();
      expect(got).toEqual([a.orderNumber, b.orderNumber].sort());
    }
  });

  it("many parallel appends: nothing lost up to the bound, never more than the bound", async () => {
    const s = newSession();
    const orders = await Promise.all(Array.from({ length: MAX_GUEST_SESSION_ENTRIES + 4 }, () => mkOrder()));
    await Promise.all(orders.map((o) => service.append(s, o.orderNumber, o.guestAccessToken!)));
    const list = await service.list(s);
    expect(list).toHaveLength(MAX_GUEST_SESSION_ENTRIES);
    expect(await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(s) } })).toBe(
      MAX_GUEST_SESSION_ENTRIES,
    );
    // every surviving entry is one of the orders, and carries that order's own id/token
    for (const e of list) {
      const o = orders.find((x) => x.orderNumber === e.orderNumber)!;
      expect(e).toEqual({ orderNumber: o.orderNumber, orderId: o.id, token: o.guestAccessToken });
    }
  });

  it("sequentially the oldest entries fall off first", async () => {
    const s = newSession();
    const orders: Awaited<ReturnType<typeof mkOrder>>[] = [];
    for (let i = 0; i < MAX_GUEST_SESSION_ENTRIES + 2; i++) {
      const o = await mkOrder();
      orders.push(o);
      await service.append(s, o.orderNumber, o.guestAccessToken!, new Date(Date.now() + i * 1000));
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
    await Promise.all([
      service.append(s, o.orderNumber, o.guestAccessToken!),
      service.append(s, o.orderNumber, o.guestAccessToken!),
    ]);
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
      await expect(service.append(s, uo.orderNumber, uo.guestAccessToken!)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    } finally {
      await prisma.order.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
    }
    expect(await service.list(s)).toEqual([]);
  });

  it("an expired order token cannot be added, and expired entries are neither listed nor kept", async () => {
    const s = newSession();
    const expired = await mkOrder({ guestAccessTokenExpiresAt: new Date(Date.now() - 1000) });
    await expect(service.append(s, expired.orderNumber, expired.guestAccessToken!)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.guestAccessToken!);
    expect(await service.list(s)).toHaveLength(1);
    expect(await service.list(s, new Date(Date.now() + 31 * 86_400_000))).toEqual([]); // past the 30-day session lifetime
    const later = await mkOrder();
    await service.append(s, later.orderNumber, later.guestAccessToken!, new Date(Date.now() + 31 * 86_400_000));
    expect(
      await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(s), orderNumber: o.orderNumber } }),
    ).toBe(0); // pruned
  });

  it("one browser never sees another browser's orders; clear removes one or all", async () => {
    const s1 = newSession();
    const s2 = newSession();
    const [a, b] = await Promise.all([mkOrder(), mkOrder()]);
    await service.append(s1, a.orderNumber, a.guestAccessToken!);
    await service.append(s2, b.orderNumber, b.guestAccessToken!);
    expect((await service.list(s1)).map((e) => e.orderNumber)).toEqual([a.orderNumber]);
    expect((await service.list(s2)).map((e) => e.orderNumber)).toEqual([b.orderNumber]);
    await service.append(s1, b.orderNumber, b.guestAccessToken!);
    expect(await service.clear(s1, a.orderNumber)).toEqual({ cleared: 1, remaining: 1 });
    expect((await service.list(s1)).map((e) => e.orderNumber)).toEqual([b.orderNumber]);
    expect(await service.clear(s1)).toEqual({ cleared: 1, remaining: 0 });
    expect((await service.list(s2)).map((e) => e.orderNumber)).toEqual([b.orderNumber]); // untouched
  });

  it("the raw session id is never stored (only its hash); malformed ids are refused", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.guestAccessToken!);
    const rows = await prisma.$queryRaw<
      Array<{ sessionHash: string }>
    >`SELECT "sessionHash" FROM "GuestSessionEntry" WHERE "orderNumber" = ${o.orderNumber}`;
    expect(rows[0].sessionHash).toBe(hashSessionId(s));
    expect(rows[0].sessionHash).not.toContain(s);
    for (const bad of [undefined, "", "short", "a".repeat(200), "has space ".repeat(6)]) {
      await expect(service.list(bad)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.append(bad, o.orderNumber, o.guestAccessToken!)).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  // ------------------------------------------------------------- P2-E-001 (batch 3.3)

  it("GS-1 the access token is not copied into the session table; the order's own token is returned from the order", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.guestAccessToken!);
    const row = await prisma.guestSessionEntry.findFirstOrThrow({ where: { sessionHash: hashSessionId(s) } });
    expect(row.token).toBeNull();
    expect(await service.list(s)).toEqual([{ orderNumber: o.orderNumber, orderId: o.id, token: o.guestAccessToken }]);
  });

  it("GS-2 the entry follows the order: a rotated token is what is returned, an expired token hides the entry", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.guestAccessToken!);
    await prisma.order.update({ where: { id: o.id }, data: { guestAccessToken: `rotated-${o.guestAccessToken}` } });
    expect((await service.list(s))[0].token).toBe(`rotated-${o.guestAccessToken}`);
    await prisma.order.update({
      where: { id: o.id },
      data: { guestAccessTokenExpiresAt: new Date(Date.now() - 1000) },
    });
    expect(await service.list(s)).toEqual([]);
  });

  it("GS-3 deleting an order deletes its session entries (foreign key, cascade)", async () => {
    const s = newSession();
    const o = await mkOrder();
    await service.append(s, o.orderNumber, o.guestAccessToken!);
    await prisma.order.delete({ where: { id: o.id } });
    expect(await prisma.guestSessionEntry.count({ where: { sessionHash: hashSessionId(s) } })).toBe(0);
  });

  it("GS-4 the purge deletes expired entries of every session and keeps the live ones", async () => {
    const live = newSession();
    const stale = newSession();
    const a = await mkOrder();
    const b = await mkOrder();
    await service.append(live, a.orderNumber, a.guestAccessToken!);
    await service.append(stale, b.orderNumber, b.guestAccessToken!);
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
