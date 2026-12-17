import { NotFoundException } from "@nestjs/common";
import { createPrismaClient } from "../prisma/client-factory";
import { PushService } from "./push.service";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** R2 on real PostgreSQL: mark ONE notification as read, per admin, with the same visibility rule as the inbox. */
describeWithDatabase("PushService mark one notification read (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new PushService(prisma as never);
  const tag = `inb${Date.now()}`;
  const ids: string[] = [];
  const a = { id: `${tag}-a`, roleName: "full_admin", permissions: [] as string[] };
  const b = { id: `${tag}-b`, roleName: "support", permissions: ["orders.view"] };
  const mk = async (key: string, permission: string | null) => {
    const row = await prisma.adminNotification.create({
      data: { sourceKey: `${tag}-${key}`, kind: "order.created", title: key, permission },
    });
    ids.push(row.id);
    return row.id;
  };
  let open1: string;
  let open2: string;
  let secret: string;

  beforeAll(async () => {
    await prisma.$connect();
    open1 = await mk("open1", null);
    open2 = await mk("open2", "orders.view");
    secret = await mk("secret", "settings.view");
  });
  afterAll(async () => {
    await prisma.adminNotification.deleteMany({ where: { id: { in: ids } } }); // cascades the read marks
    await prisma.$disconnect();
  });

  const mine = async (u: typeof a) => {
    const r = await service.inbox(u, { limit: 100 });
    return {
      unread: r.items
        .filter((i) => ids.includes(i.id) && i.unread)
        .map((i) => i.title)
        .sort(),
    };
  };

  it("marking one changes only that item, only for that admin, and is repeatable", async () => {
    expect((await mine(a)).unread).toEqual(["open1", "open2", "secret"]);
    expect((await mine(b)).unread).toEqual(["open1", "open2"]);
    const before = (await service.inbox(a, { limit: 100 })).unread;

    expect(await service.markNotificationRead(a, open1)).toEqual({ id: open1, read: true });
    await service.markNotificationRead(a, open1); // again: still fine
    expect((await mine(a)).unread).toEqual(["open2", "secret"]);
    expect((await mine(b)).unread).toEqual(["open1", "open2"]); // another admin is unaffected
    expect((await service.inbox(a, { limit: 100 })).unread).toBe(before - 1); // the badge count follows
  });

  it("a notification the admin may not see is a 404 and leaves no mark", async () => {
    await expect(service.markNotificationRead(b, secret)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.markNotificationRead(b, "does-not-exist")).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.adminNotificationRead.count({ where: { userId: b.id } })).toBe(0);
  });

  it("'mark all' still works on top of single marks", async () => {
    await service.markNotificationRead(b, open2);
    await service.markInboxRead(b.id, new Date(Date.now() + 1000));
    expect((await mine(b)).unread).toEqual([]);
  });
});
