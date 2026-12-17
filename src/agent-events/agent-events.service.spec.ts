import { AGENT_RETRY_DELAYS_MS, AgentEventsService, KEEP_FAILED_EVENT_TYPES } from "./agent-events.service";
import { verifyAgentEventSignature } from "./agent-events.signing";

const SECRET = "x".repeat(40);

function makePrisma(rows: any[] = []) {
  return {
    $queryRaw: jest.fn().mockResolvedValue(rows),
    agentOutbox: {
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      groupBy: jest.fn().mockResolvedValue([{ status: "failed", _count: { _all: 3 } }]),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    agentRequest: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
}

describe("AgentEventsService", () => {
  const env = { ...process.env };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.AGENT_EVENTS_ENABLED = "true";
    process.env.AGENT_BASE_URL = "https://agent.example.com/";
    process.env.RIVE_AGENT_WEBHOOK_SECRET = SECRET;
    process.env.AGENT_EVENTS_TEST = "true";
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
  });

  afterEach(() => {
    process.env = { ...env };
  });

  const row = (attempts = 0) => ({
    id: "evt_1",
    type: "order.created",
    attempts,
    leaseToken: "tok-1",
    payload: { event_id: "evt_1", type: "order.created", data: {} },
  });

  it("builds the contract envelope and writes it to the outbox", async () => {
    const prisma = makePrisma();
    const service = new AgentEventsService(prisma as any);
    const id = await service.enqueue(prisma as any, "order.created", { a: 1 });
    expect(id).toMatch(/^evt_/);
    const saved = prisma.agentOutbox.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({ id, type: "order.created", status: "pending" });
    expect(saved.payload).toMatchObject({
      event_id: id,
      version: 1,
      source: "backend",
      test: true,
      data: { a: 1 },
    });
  });

  it("enqueueInTx uses a savepoint and never throws", async () => {
    const tx = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      agentOutbox: { create: jest.fn().mockRejectedValue(new Error("no table")) },
    };
    const service = new AgentEventsService(makePrisma() as any);
    await expect(service.enqueueInTx(tx as any, "order.created", {})).resolves.toBeNull();
    expect(tx.$executeRawUnsafe.mock.calls.map((c) => c[0])).toEqual([
      "SAVEPOINT agent_outbox",
      "ROLLBACK TO SAVEPOINT agent_outbox",
    ]);
  });

  it("does not send anything while the kill switch is off", async () => {
    process.env.AGENT_EVENTS_ENABLED = "false";
    const prisma = makePrisma([row()]);
    const service = new AgentEventsService(prisma as any);
    const summary = await service.dispatchDue();
    expect(summary).toMatchObject({ enabled: false, claimed: 0 });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("signs, sends to /webhook/rive-events and marks delivered", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    const prisma = makePrisma([row()]);
    const service = new AgentEventsService(prisma as any);
    const summary = await service.dispatchDue();
    expect(summary.delivered).toBe(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://agent.example.com/webhook/rive-events");
    expect(init.headers["X-Rive-Event-Id"]).toBe("evt_1");
    const ts = Number(init.headers["X-Rive-Timestamp"]);
    expect(verifyAgentEventSignature(SECRET, ts, init.body, init.headers["X-Rive-Signature"])).toBe(true);
    expect(prisma.agentOutbox.updateMany.mock.calls[0][0].data.status).toBe("delivered");
  });

  it("schedules a retry on a server error", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 });
    const prisma = makePrisma([row(0)]);
    const service = new AgentEventsService(prisma as any);
    const before = Date.now();
    const summary = await service.dispatchDue();
    expect(summary.retried).toBe(1);
    const data = prisma.agentOutbox.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("pending");
    expect(data.attempts).toBe(1);
    expect(data.nextTryAt.getTime()).toBeGreaterThanOrEqual(before + AGENT_RETRY_DELAYS_MS[0]);
  });

  it("does not retry 400/401 and gives up after the last retry", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401 });
    let prisma = makePrisma([row(0)]);
    let summary = await new AgentEventsService(prisma as any).dispatchDue();
    expect(summary.failed).toBe(1);

    fetchMock.mockRejectedValue(new Error("timeout"));
    prisma = makePrisma([row(AGENT_RETRY_DELAYS_MS.length)]);
    summary = await new AgentEventsService(prisma as any).dispatchDue();
    expect(summary.failed).toBe(1);
    expect(prisma.agentOutbox.updateMany.mock.calls[0][0].data.status).toBe("failed");
  });

  it("reports stats and re-queues failed events", async () => {
    const prisma = makePrisma();
    const service = new AgentEventsService(prisma as any);
    await expect(service.stats()).resolves.toMatchObject({
      sending_enabled: true,
      counts: { failed: 3, pending: 0 },
    });
    await expect(service.resend("evt_1")).resolves.toBe(true);
    expect(prisma.agentOutbox.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "evt_1", status: "failed" } }),
    );
    await expect(service.cleanup()).resolves.toBe(3);
  });

  it("Phase 4B.1: a row interrupted more times than there are retries is parked as failed, not sent", async () => {
    const prisma = makePrisma([row(AGENT_RETRY_DELAYS_MS.length + 1)]);
    const summary = await new AgentEventsService(prisma as any).dispatchDue();
    expect(summary).toMatchObject({ claimed: 1, failed: 1, delivered: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.agentOutbox.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "failed",
      lastError: expect.stringMatching(/interrupted/),
    });
    // the claim counts an expired 'sending' lease as an attempt
    const sql = (prisma.$queryRaw.mock.calls[0][0] as string[]).join("?");
    expect(sql).toMatch(/"attempts" = CASE WHEN "status" = 'sending' THEN "attempts" \+ 1/);
  });

  it("Phase 4B.1: cleanup never removes failed payment.refunded rows", async () => {
    const prisma = makePrisma();
    await new AgentEventsService(prisma as any).cleanup();
    const where = prisma.agentOutbox.deleteMany.mock.calls[0][0].where;
    expect(where.OR[1]).toMatchObject({ status: "failed", type: { notIn: KEEP_FAILED_EVENT_TYPES } });
    expect(KEEP_FAILED_EVENT_TYPES).toContain("payment.refunded");
    expect(where.OR[0]).toMatchObject({ status: "delivered" }); // delivered rows: unchanged 7-day retention
  });

  it("kick never throws", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockRejectedValue(new Error("db down"));
    const service = new AgentEventsService(prisma as any);
    await expect(service.kick(50)).resolves.toBeUndefined();
  });

  // RIV-REV-056: a worker whose lease expired must not overwrite the state written by the worker that took the row over.
  describe("lease token (stale worker)", () => {
    function memoryOutbox() {
      const state = {
        id: "evt_1",
        status: "pending",
        attempts: 0,
        nextTryAt: new Date(0),
        leaseToken: null as string | null,
        lastError: null as string | null,
      };
      const prisma: any = {
        $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
          // claim: the token is the 2nd interpolated value (nextTryAt, token, ...)
          const now = vals[vals.length - 2] as Date;
          if (!["pending", "sending"].includes(state.status) || state.nextTryAt > now) return [];
          if (state.status === "sending") state.attempts += 1;
          state.status = "sending";
          state.nextTryAt = vals[0] as Date;
          state.leaseToken = vals[1] as string;
          return [
            {
              id: state.id,
              type: "order.created",
              attempts: state.attempts,
              leaseToken: state.leaseToken,
              payload: { event_id: "evt_1", type: "order.created", data: {} },
            },
          ];
        }),
        agentOutbox: {
          updateMany: jest.fn(async ({ where, data }: any) => {
            if (state.id !== where.id || state.status !== where.status || state.leaseToken !== where.leaseToken)
              return { count: 0 };
            Object.assign(state, data);
            return { count: 1 };
          }),
        },
      };
      return { state, prisma };
    }

    it("worker A is slow, its lease expires, worker B delivers; A's late failure and late success are both discarded", async () => {
      for (const aOutcome of ["fail", "ok"] as const) {
        const { state, prisma } = memoryOutbox();
        let releaseA!: (v: unknown) => void;
        const slowA = new Promise((resolve) => (releaseA = resolve));
        fetchMock.mockReset();
        fetchMock.mockImplementationOnce(() => slowA); // worker A hangs
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200 }); // worker B succeeds at once
        const a = new AgentEventsService(prisma as any);
        const b = new AgentEventsService(prisma as any);
        const t0 = new Date("2026-12-08T10:00:00Z");
        const aRun = a.dispatchDue(10, t0);
        await new Promise((r) => setImmediate(r)); // A has claimed and is waiting on the network
        const tokenA = state.leaseToken;
        // A's 5-minute lease expires: B takes the same row over
        const bSummary = await b.dispatchDue(10, new Date(t0.getTime() + 6 * 60_000));
        expect(bSummary).toMatchObject({ delivered: 1 });
        expect(state).toMatchObject({ status: "delivered", leaseToken: null });
        expect(state.leaseToken).not.toBe(tokenA);
        // now A finally gets its answer
        releaseA(aOutcome === "ok" ? { ok: true, status: 200 } : { ok: false, status: 503 });
        const aSummary = await aRun;
        expect(aSummary).toMatchObject({ claimed: 1, stale: 1, delivered: 0, retried: 0, failed: 0 });
        expect(state.status).toBe("delivered"); // B's state was NOT overwritten (no "pending" retry, no second "delivered")
      }
    });

    it("the normal path settles with the claim's own token and clears it", async () => {
      fetchMock.mockResolvedValue({ ok: true, status: 200 });
      const prisma = makePrisma([row()]);
      await new AgentEventsService(prisma as any).dispatchDue();
      const call = prisma.agentOutbox.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({ id: "evt_1", status: "sending", leaseToken: "tok-1" });
      expect(call.data.leaseToken).toBeNull();
    });
  });
});
