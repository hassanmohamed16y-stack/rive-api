import { OrderStatus, PaymentStatus, UserRole } from "../generated/prisma/client";
import { CustomersService } from "./customers.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-018 on real PostgreSQL: the activity timeline is read with a (date, id) cursor, newest first, nothing missed or repeated. */
describeWithDatabase("CustomersService.getCustomerActivity cursor (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new CustomersService(prisma as never, { record: jest.fn() } as never, {} as never);
  const tag = `ca${Date.now()}`;
  let customerId = "";
  const orderIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
    customerId = (
      await prisma.user.create({
        data: {
          email: `${tag}@example.test`,
          fullName: "Activity",
          passwordHash: "x",
          role: UserRole.CUSTOMER,
          createdAt: new Date("2025-01-01T00:00:00Z"),
        },
      })
    ).id;
    // 40 orders, each with a status-history row; several share the SAME timestamp to exercise the id tie-break
    for (let i = 0; i < 40; i++) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 3))); // groups of three identical timestamps
      const o = await prisma.order.create({
        data: {
          orderNumber: `RIV-${tag}-${i}`,
          totalAmount: "10.00",
          status: i % 10 === 0 ? OrderStatus.REFUNDED : OrderStatus.DELIVERED,
          paymentStatus: i % 10 === 0 ? PaymentStatus.REFUNDED : PaymentStatus.PAID,
          userId: customerId,
          createdAt: at,
          statusHistory: { create: [{ status: OrderStatus.CONFIRMED, createdAt: at }] },
        },
      });
      orderIds.push(o.id);
    }
  });
  afterAll(async () => {
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.user.delete({ where: { id: customerId } });
    await prisma.$disconnect();
  });

  async function readAll(limit: number) {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 300; guard++) {
      const page = await service.getCustomerActivity(customerId, { limit, cursor });
      expect(page.data.length).toBeLessThanOrEqual(limit);
      seen.push(...page.data.map((d) => d.id));
      if (!page.meta.hasMore) {
        expect(page.meta.nextCursor).toBeNull();
        return seen;
      }
      cursor = page.meta.nextCursor!;
    }
    throw new Error(
      `cursor never ended: ${seen.length} items, ${new Set(seen).size} distinct, last ${seen.slice(-3).join(",")}`,
    );
  }

  it("walking the cursor yields every item exactly once, in newest-first order, whatever the page size", async () => {
    const everything = await readAll(100);
    // 1 registration + 40 orders + 40 status rows + 4 refund events (orders 0,10,20,30)
    expect(everything).toHaveLength(1 + 40 + 40 + 4);
    expect(new Set(everything).size).toBe(everything.length);
    for (const size of [1, 2, 7, 13]) {
      expect(await readAll(size)).toEqual(everything);
    }
    expect(everything[everything.length - 1]).toBe(`reg-${customerId}`); // oldest last
  });

  it("a page costs limit+1 rows per source, not the whole history", async () => {
    const page = await service.getCustomerActivity(customerId, { limit: 5 });
    expect(page.data).toHaveLength(5);
    expect(page.meta.hasMore).toBe(true);
  });

  it("a forged or damaged cursor is a 400, not a 500 or a full scan", async () => {
    await expect(service.getCustomerActivity(customerId, { limit: 5, cursor: "not-a-cursor" })).rejects.toThrow(
      /cursor/,
    );
  });
});
