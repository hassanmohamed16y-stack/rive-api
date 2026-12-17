import { PrismaService } from "./prisma.service";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** The soft-delete rules on real PostgreSQL, through the real PrismaService (same client the app injects). */
describeWithDatabase("soft-delete rules (real PostgreSQL)", () => {
  const prisma = new PrismaService();
  const tag = `sd${Date.now()}`;
  const num = (n: number) => `RIV-${tag}-${n}`;

  beforeAll(() => prisma.onModuleInit());
  afterAll(async () => {
    await prisma.$executeRaw`DELETE FROM "Order" WHERE "orderNumber" LIKE ${`RIV-${tag}%`}`;
    await prisma.$executeRaw`DELETE FROM "User" WHERE "email" = ${`${tag}@t.test`}`;
    await prisma.$disconnect();
  });

  const mk = (n: number, deletedAt: Date | null = null) =>
    prisma.order.create({ data: { orderNumber: num(n), totalAmount: 10, deletedAt } });
  const where = { orderNumber: { startsWith: `RIV-${tag}` } };

  it("reads hide soft-deleted rows; includeDeleted shows them", async () => {
    const live = await mk(1);
    const gone = await mk(2, new Date());
    expect((await prisma.order.findMany({ where })).map((o) => o.id)).toEqual([live.id]);
    expect(await prisma.order.findUnique({ where: { id: gone.id } })).toBeNull();
    expect(await prisma.order.findUnique({ where: { id: live.id } })).not.toBeNull();
    expect(await prisma.order.findFirst({ where: { id: gone.id } })).toBeNull();
    await expect(prisma.order.findUniqueOrThrow({ where: { id: gone.id } })).rejects.toMatchObject({ code: "P2025" });
    await expect(prisma.order.findFirstOrThrow({ where: { id: gone.id } })).rejects.toMatchObject({ code: "P2025" });
    expect(await prisma.order.count({ where })).toBe(1);
    expect((await prisma.order.aggregate({ where, _count: true }))._count).toBe(1);
    expect(
      (await prisma.order.groupBy({ by: ["status"], where, _count: true })).reduce((n, g) => n + g._count, 0),
    ).toBe(1);
    expect(await prisma.order.count({ where, includeDeleted: true } as never)).toBe(2);
    expect(await prisma.order.findUnique({ where: { id: gone.id }, includeDeleted: true } as never)).not.toBeNull();
  });

  it("update and updateMany are not filtered (same as before)", async () => {
    const gone = await mk(3, new Date());
    await expect(prisma.order.update({ where: { id: gone.id }, data: { notes: "x" } as never })).resolves.toBeTruthy();
  });

  it("delete soft-deletes (row stays, deletedAt set) and returns the row", async () => {
    const o = await mk(4);
    const r = await prisma.order.delete({ where: { id: o.id } });
    expect(r.id).toBe(o.id);
    expect(r.deletedAt).toBeInstanceOf(Date);
    expect(await prisma.order.findUnique({ where: { id: o.id } })).toBeNull();
    expect(
      (await prisma.order.findUnique({ where: { id: o.id }, includeDeleted: true } as never))?.deletedAt,
    ).not.toBeNull();
  });

  it("deleteMany soft-deletes the matching rows only", async () => {
    await mk(5);
    await mk(6);
    const r = await prisma.order.deleteMany({ where: { orderNumber: { in: [num(5)] } } });
    expect(r.count).toBe(1);
    expect(await prisma.order.count({ where: { orderNumber: num(6) } })).toBe(1);
  });

  it("inside an interactive transaction the delete is soft and rolls back with it", async () => {
    const o = await mk(7);
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.order.delete({ where: { id: o.id } });
        expect(await tx.order.findUnique({ where: { id: o.id } })).toBeNull();
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await prisma.order.findUnique({ where: { id: o.id } })).not.toBeNull();
    await prisma.$transaction(async (tx) => {
      await tx.order.delete({ where: { id: o.id } });
    });
    expect(await prisma.order.findUnique({ where: { id: o.id } })).toBeNull();
  });

  it("other models are not touched (Category keeps a real delete)", async () => {
    const c = await prisma.category.create({ data: { name: `c${tag}`, slug: `c-${tag}` } });
    await prisma.category.delete({ where: { id: c.id } });
    expect(await prisma.category.findUnique({ where: { id: c.id } })).toBeNull();
  });

  it("nested includes are not filtered by the rules (unchanged from the old middleware)", async () => {
    const u = await prisma.user.create({ data: { email: `${tag}@t.test`, passwordHash: "x", fullName: "T" } as never });
    const o = await prisma.order.create({
      data: { orderNumber: num(8), totalAmount: 1, userId: u.id, deletedAt: new Date() },
    });
    const withOrders = await prisma.user.findUnique({ where: { id: u.id }, include: { orders: true } });
    expect(withOrders?.orders.map((x) => x.id)).toEqual([o.id]);
    await prisma.user.delete({ where: { id: u.id } });
  });
});
