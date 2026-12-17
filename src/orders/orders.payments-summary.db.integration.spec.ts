import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-021: the totals cover every order, not the first 100 (real PostgreSQL). */
describeWithDatabase("OrdersService.paymentsSummary (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new OrdersService(prisma as never, { record: jest.fn(), recordStrict: jest.fn() } as never);
  const tag = `ps${Date.now()}`;
  const ids: string[] = [];

  afterAll(async () => {
    await prisma.order.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  it("sums 130 paid orders (more than one 100-row page) plus pending/refunded ones exactly", async () => {
    const before = await service.paymentsSummary();
    const mk = async (i: number, paymentStatus: PaymentStatus, amount: string, txn: string | null) => {
      const o = await prisma.order.create({
        data: {
          orderNumber: `RIV-${tag}-${i}`,
          totalAmount: amount,
          status: OrderStatus.DELIVERED,
          paymentStatus,
          paymobTransactionId: txn,
        },
      });
      ids.push(o.id);
    };
    for (let i = 0; i < 130; i++) await mk(i, PaymentStatus.PAID, "10.10", i % 2 === 0 ? `T-${tag}-${i}` : null);
    for (let i = 130; i < 135; i++) await mk(i, PaymentStatus.PENDING, "5.00", null);
    await mk(135, PaymentStatus.REFUNDED, "7.25", `T-${tag}-r`);
    const after = await service.paymentsSummary();
    const num = (v: string) => Math.round(Number(v) * 100);
    expect(after.byStatus.PAID.count - before.byStatus.PAID.count).toBe(130);
    expect(num(after.byStatus.PAID.totalAmount) - num(before.byStatus.PAID.totalAmount)).toBe(130 * 1010);
    expect(after.byStatus.PENDING.count - before.byStatus.PENDING.count).toBe(5);
    expect(num(after.byStatus.REFUNDED.totalAmount) - num(before.byStatus.REFUNDED.totalAmount)).toBe(725);
    expect(after.paid.withTransactionId - before.paid.withTransactionId).toBe(65);
    expect(after.paid.withoutTransactionId - before.paid.withoutTransactionId).toBe(65);
  });
});
