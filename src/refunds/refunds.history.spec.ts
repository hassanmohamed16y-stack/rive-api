import { RefundsService } from "./refunds.service";

/** RIV-REV-022: refund history is no longer cut silently (50 refunds / 1000 journal entries). */
describe("RefundsService history and per-order paging", () => {
  const refundRow = (i: number) => ({
    id: `rf-${i}`,
    orderId: "o1",
    status: "COMPLETED",
    amountCents: 100,
    paymobTransactionId: "t",
    paymobRefundId: null,
    failureReason: null,
    createdAt: new Date(2026, 0, 1, 0, 0, i),
    updatedAt: new Date(2026, 0, 1, 0, 0, i),
    processingAt: null,
    completedAt: null,
    order: { orderNumber: "RIV-1" },
    requestedBy: null,
  });
  const entry = (i: number) => ({
    id: `a${String(i).padStart(6, "0")}`,
    action: "payment.refund_requested",
    createdAt: new Date(2026, 0, 1, 0, 0, 0, i),
    entityId: "o1",
    changes: { refundId: "rf-1" },
    user: null,
  });

  it("forOrderPage returns 50 and says there are more when the order has 51 refunds", async () => {
    const prisma = {
      refund: { findMany: jest.fn().mockResolvedValue(Array.from({ length: 51 }, (_v, i) => refundRow(i))) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const page = await new RefundsService(prisma as never).forOrderPage("o1");
    expect(page.items).toHaveLength(50);
    expect(page.hasMore).toBe(true);
    expect(prisma.refund.findMany.mock.calls[0][0].take).toBe(51);
  });

  it("forOrderPage: exactly 50 refunds means no more", async () => {
    const prisma = {
      refund: { findMany: jest.fn().mockResolvedValue(Array.from({ length: 50 }, (_v, i) => refundRow(i))) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    };
    expect((await new RefundsService(prisma as never).forOrderPage("o1")).hasMore).toBe(false);
  });

  it("reads the journal past 1000 entries in pages and keeps every entry of the refund", async () => {
    const all = Array.from({ length: 1200 }, (_v, i) => entry(i));
    const auditFindMany = jest.fn(async (args: { take: number; cursor?: { id: string }; skip?: number }) => {
      const start = args.cursor ? all.findIndex((e) => e.id === args.cursor!.id) + (args.skip ?? 0) : 0;
      return all.slice(start, start + args.take);
    });
    const prisma = {
      refund: { findMany: jest.fn().mockResolvedValue([refundRow(1)]) },
      auditLog: { findMany: auditFindMany },
    };
    const [view] = await new RefundsService(prisma as never).forOrder("o1");
    expect(view.history).toHaveLength(1200);
    expect(view.historyTruncated).toBe(false);
    expect(auditFindMany.mock.calls.length).toBeGreaterThan(1);
  });

  it("flags historyTruncated when the safety ceiling is reached instead of pretending the history is complete", async () => {
    const page = Array.from({ length: 500 }, (_v, i) => entry(i));
    const prisma = {
      refund: { findMany: jest.fn().mockResolvedValue([refundRow(1)]) },
      auditLog: { findMany: jest.fn().mockResolvedValue(page) }, // never-ending journal
    };
    const [view] = await new RefundsService(prisma as never).forOrder("o1");
    expect(view.historyTruncated).toBe(true);
  });
});
