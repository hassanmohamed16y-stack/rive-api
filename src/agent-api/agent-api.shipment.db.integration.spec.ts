/** RIV-REV-089 on real PostgreSQL: parallel shipment assignments - first writer wins, nothing is overwritten. */
import { ConflictException } from "@nestjs/common";
import { AgentApiService } from "./agent-api.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("AgentApiService.setShipment (real PostgreSQL, concurrent)", () => {
  const prisma = createPrismaClient();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new AgentApiService(prisma as never, { transitionStatus: jest.fn() } as never, audit as never);
  const tag = `ship${Date.now()}`;
  const mk = (n: string) =>
    prisma.order.create({
      data: { orderNumber: `${tag}-${n}`, customerName: "c", shippingAddress: "a", subtotal: 1, totalAmount: 1 },
    });
  afterAll(async () => {
    await prisma.order.deleteMany({ where: { orderNumber: { startsWith: tag } } });
    await prisma.$disconnect();
  });
  beforeAll(() => prisma.$connect());
  beforeEach(() => audit.record.mockClear());

  it("two different tracking numbers at once: exactly one succeeds; carrier, number and URL all belong to the winner; one audit entry", async () => {
    for (let i = 0; i < 10; i++) {
      audit.record.mockClear();
      const o = await mk(`d${i}`);
      const results = await Promise.allSettled([
        service.setShipment(o.id, "bosta", "AAAA1111"),
        service.setShipment(o.id, "aramex", "BBBB2222"),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(ConflictException);
      const row = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
      const winnerIsBosta = row.trackingNumber === "AAAA1111";
      expect(row.carrier).toBe(winnerIsBosta ? "bosta" : "aramex"); // never a mix of the two requests
      expect(["AAAA1111", "BBBB2222"]).toContain(row.trackingNumber);
      if (row.trackingUrl) expect(row.trackingUrl).toContain(row.trackingNumber as string);
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record.mock.calls[0][0].changes).toMatchObject({ trackingNumber: row.trackingNumber });
    }
  });

  it("the same number sent in parallel is idempotent: both succeed, one audit entry", async () => {
    const o = await mk("same");
    const results = await Promise.allSettled([
      service.setShipment(o.id, "bosta", "SAME9999"),
      service.setShipment(o.id, "bosta", "SAME9999"),
      service.setShipment(o.id, "bosta", "SAME9999"),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it("sequential behaviour is unchanged: a different number later is refused, the stored one stays", async () => {
    const o = await mk("seq");
    await service.setShipment(o.id, "bosta", "FIRST123");
    await expect(service.setShipment(o.id, "aramex", "OTHER456")).rejects.toBeInstanceOf(ConflictException);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).trackingNumber).toBe("FIRST123");
  });
});
