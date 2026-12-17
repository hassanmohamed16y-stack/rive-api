import { PaymentMethod } from "../generated/prisma/client";
import { AgentApiService } from "./agent-api.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-041 / 042 / 043: the Agent API feeds never cut off silently; keyset cursors survive identical timestamps (real PostgreSQL). */
describeWithDatabase("AgentApiService feeds: cursor pagination beyond the old caps (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AgentApiService(prisma as never, {} as never, { record: jest.fn() } as never);
  const tag = `pg${Date.now()}`;
  const same = new Date(Date.now() - 3_600_000); // every row shares ONE updatedAt: the worst case for offset/timestamp paging
  const pad = (i: number) => String(i).padStart(5, "0");
  let categoryId = "";

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (
      await prisma.category.create({
        data: { name: `Cat ${tag}`, slug: `cat-${tag}` },
      })
    ).id;
  });
  afterAll(async () => {
    await prisma.product.deleteMany({ where: { slug: { startsWith: tag } } });
    await prisma.order.deleteMany({
      where: { orderNumber: { startsWith: tag } },
    });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  const mine = (ids: string[]) => ids.filter((id) => id.includes(tag));

  it("RIV-REV-041: 450 orders with the same updatedAt come back complete, in order, with no repeats over 3 pages of 200", async () => {
    await prisma.order.createMany({
      data: Array.from({ length: 450 }, (_, i) => ({
        id: `${tag}-o${pad(i)}`,
        orderNumber: `${tag}-${pad(i)}`,
        totalAmount: 100,
        paymentMethod: PaymentMethod.COD,
        createdAt: same,
        updatedAt: same,
      })) as never,
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const res = await service.listOrders({
        since: same.toISOString(),
        limit: 200,
        cursor,
      });
      pages++;
      seen.push(...res.data.map((o: { order_id?: string; id?: string }) => (o.order_id ?? o.id) as string));
      expect(res.count).toBeLessThanOrEqual(200);
      if (!res.has_more) {
        expect(res.next_cursor).toBeNull();
        break;
      }
      expect(typeof res.next_cursor).toBe("string");
      cursor = res.next_cursor!;
    }
    const ours = mine(seen);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(ours).toHaveLength(450);
    expect(new Set(ours).size).toBe(450); // no repeats
    expect(ours).toEqual([...ours].sort()); // ties are ordered by id
  });

  it("RIV-REV-042: 1,100 card payments with the same updatedAt are read completely with limit 500 (3 pages)", async () => {
    await prisma.order.createMany({
      data: Array.from({ length: 1100 }, (_, i) => ({
        id: `${tag}-p${pad(i)}`,
        orderNumber: `${tag}-p${pad(i)}`,
        totalAmount: 100,
        paymentMethod: PaymentMethod.ONLINE,
        paymobTransactionId: `tx-${tag}-${pad(i)}`,
        createdAt: same,
        updatedAt: same,
      })) as never,
    });
    const txns: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const res = await service.listPayments(same.toISOString(), {
        limit: 500,
        cursor,
      });
      txns.push(...res.data.map((p: { provider_txn_id: string | null }) => p.provider_txn_id ?? ""));
      if (!res.has_more) break;
      cursor = res.next_cursor!;
    }
    const ours = txns.filter((t) => t.includes(tag));
    expect(ours).toHaveLength(1100);
    expect(new Set(ours).size).toBe(1100);
  });

  it("an invalid cursor is a 400, not an empty page", async () => {
    await expect(service.listOrders({ cursor: "not-a-cursor" })).rejects.toMatchObject({ status: 400 });
    await expect(service.listPayments(undefined, { cursor: "e30" })).rejects.toMatchObject({ status: 400 });
    await expect(service.listProducts({ cursor: "###" })).rejects.toMatchObject({ status: 400 });
  });

  it("RIV-REV-043: 620 products: total is the true count, has_more is set, and paging returns every product once", async () => {
    await prisma.product.createMany({
      data: Array.from({ length: 620 }, (_, i) => ({
        name: `Prod ${tag} ${pad(i)}`,
        slug: `${tag}-${pad(i)}`,
        categoryId,
        price: 10,
      })),
    });
    const first = await service.listProducts({ limit: 500 });
    expect(first.count).toBe(500);
    expect(first.has_more).toBe(true);
    expect(first.total).toBeGreaterThanOrEqual(620);
    const slugs: string[] = first.data.map((p: { slug: string }) => p.slug);
    let cursor = first.next_cursor as string | null;
    while (cursor) {
      const res = await service.listProducts({ limit: 500, cursor });
      slugs.push(...res.data.map((p: { slug: string }) => p.slug));
      cursor = res.next_cursor;
    }
    const ours = slugs.filter((s) => s.startsWith(tag));
    expect(ours).toHaveLength(620);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs.length).toBe(first.total);
  });
});
