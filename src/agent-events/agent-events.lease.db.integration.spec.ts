import { AgentEventsService } from "./agent-events.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-056 on real PostgreSQL: a worker that lost its lease cannot overwrite the new owner's result. */
describeWithDatabase("AgentEventsService lease token (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const id = `lease-${Date.now()}`;
  const env = { ...process.env };
  const realFetch = global.fetch;
  beforeAll(async () => {
    process.env.AGENT_EVENTS_ENABLED = "true";
    process.env.AGENT_BASE_URL = "https://agent.example.test/";
    process.env.RIVE_AGENT_WEBHOOK_SECRET = "s".repeat(40);
    await prisma.$connect();
    // park every other due row so this run only sees its own
    await prisma.agentOutbox.updateMany({
      where: { status: { in: ["pending", "sending"] }, id: { not: id } },
      data: { nextTryAt: new Date(Date.now() + 3_600_000) },
    });
  });
  afterAll(async () => {
    await prisma.agentOutbox.deleteMany({ where: { id } });
    process.env = { ...env };
    global.fetch = realFetch;
    await prisma.$disconnect();
  });

  it("stale worker A's late result is discarded; the row keeps worker B's delivered state", async () => {
    await prisma.agentOutbox.create({
      data: { id, type: "order.created", payload: { event_id: id, type: "order.created", data: {} } },
    });
    let releaseA!: (v: unknown) => void;
    const slowA = new Promise((resolve) => (releaseA = resolve));
    const fetchMock = jest
      .fn()
      .mockImplementationOnce(() => slowA)
      .mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as never;
    const a = new AgentEventsService(prisma as never);
    const b = new AgentEventsService(prisma as never);
    const t0 = new Date();
    const aRun = a.dispatchDue(1, t0);
    await new Promise((r) => setTimeout(r, 300)); // A has claimed and is waiting on the network
    const claimed = await prisma.agentOutbox.findUnique({ where: { id } });
    expect(claimed?.status).toBe("sending");
    expect(claimed?.leaseToken).toBeTruthy();
    const bSummary = await b.dispatchDue(1, new Date(t0.getTime() + 6 * 60_000));
    expect(bSummary.delivered).toBe(1);
    releaseA({ ok: false, status: 503 }); // A's late answer would have re-queued the row as "pending"
    const aSummary = await aRun;
    expect(aSummary).toMatchObject({ stale: 1, retried: 0, delivered: 0 });
    const final = await prisma.agentOutbox.findUnique({ where: { id } });
    expect(final).toMatchObject({ status: "delivered", leaseToken: null });
  });
});
