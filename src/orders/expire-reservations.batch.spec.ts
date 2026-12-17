import { OrdersService } from "./orders.service";

/** RIV-REV-044: reservation expiry is bounded, resumable and failure-isolated. */
describe("OrdersService.expirePendingReservationsBatch", () => {
  function build(ids: string[]) {
    const prisma = {
      order: { findMany: jest.fn(async ({ take }: { take: number }) => ids.slice(0, take).map((id) => ({ id }))) },
    };
    const service = new OrdersService(prisma as never, { record: jest.fn(), recordStrict: jest.fn() } as never);
    const expire = jest.spyOn(service, "expireOrder");
    jest.spyOn(service as never, "kickAgent" as never).mockResolvedValue(undefined as never);
    return { service, prisma, expire };
  }
  const many = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);

  it("processes at most batchSize orders and reports hasMore", async () => {
    const { service, prisma, expire } = build(many(250));
    expire.mockResolvedValue(true as never);
    const r = await service.expirePendingReservationsBatch(new Date(), { batchSize: 100 });
    expect(r).toMatchObject({ expiredCount: 100, processed: 100, failed: 0, hasMore: true, timedOut: false });
    expect(prisma.order.findMany.mock.calls[0][0].take).toBe(101);
    expect(expire).toHaveBeenCalledTimes(100);
  });
  it("reports hasMore=false when the backlog fits in one batch", async () => {
    const { service, expire } = build(many(7));
    expire.mockResolvedValue(true as never);
    expect(await service.expirePendingReservationsBatch()).toMatchObject({ processed: 7, hasMore: false });
  });
  it("caps an oversized batchSize", async () => {
    const { service, prisma, expire } = build([]);
    expire.mockResolvedValue(true as never);
    await service.expirePendingReservationsBatch(new Date(), { batchSize: 1_000_000 });
    expect(prisma.order.findMany.mock.calls[0][0].take).toBe(501);
  });
  it("stops at the time budget and says more remain", async () => {
    const { service, expire } = build(many(10));
    expire.mockImplementation((async () => {
      await new Promise((r) => setTimeout(r, 15));
      return true;
    }) as never);
    const r = await service.expirePendingReservationsBatch(new Date(), { timeBudgetMs: 40 });
    expect(r.timedOut).toBe(true);
    expect(r.hasMore).toBe(true);
    expect(r.processed).toBeLessThan(10);
  });
  it("one failing order does not stop the others; an order already released by someone else is not counted", async () => {
    const { service, expire } = build(["a", "b", "c"]);
    expire
      .mockRejectedValueOnce(new Error("boom") as never)
      .mockResolvedValueOnce(false as never)
      .mockResolvedValueOnce(true as never);
    const r = await service.expirePendingReservationsBatch();
    expect(r).toMatchObject({ processed: 3, failed: 1, expiredCount: 1, hasMore: false });
  });
});
