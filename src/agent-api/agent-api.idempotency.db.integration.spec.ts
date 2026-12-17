import { AgentApiService } from "./agent-api.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-001 / RIV-REV-002 against real PostgreSQL: concurrent requests with one key run the side effect once. */
describeWithDatabase("AgentApiService.idempotent (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AgentApiService(prisma as never, {} as never, { record: jest.fn() } as never);
  const tag = `idem${Date.now()}`;
  const keys: string[] = [];
  const key = (n: string) => {
    const k = `${tag}-${n}`;
    keys.push(k);
    return k;
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(() => prisma.$connect());
  afterAll(async () => {
    await prisma.agentRequest.deleteMany({ where: { key: { in: keys } } });
    await prisma.$disconnect();
  });

  it("ten concurrent requests with the same key and payload run the side effect exactly once", async () => {
    const k = key("same");
    let sideEffects = 0;
    const run = async () => {
      sideEffects++;
      await sleep(150);
      return { done: true };
    };
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => service.idempotent(k, "orders/o1/status", run, { to: "CONFIRMED" })),
    );
    expect(sideEffects).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x) => x.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason.getStatus()).toBe(409);
    }
    // the retry after completion replays the same result without running again
    await expect(service.idempotent(k, "orders/o1/status", run, { to: "CONFIRMED" })).resolves.toEqual({ done: true });
    expect(sideEffects).toBe(1);
  });

  it("the same key with a different endpoint or payload is 409 and never runs", async () => {
    const k = key("mismatch");
    const run = jest.fn().mockResolvedValue({ ok: 1 });
    await service.idempotent(k, "orders/o1/status", run, {
      to: "CONFIRMED",
      reason: "a",
    });
    expect(run).toHaveBeenCalledTimes(1);
    await expect(
      service.idempotent(k, "orders/o2/status", run, {
        to: "CONFIRMED",
        reason: "a",
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      service.idempotent(k, "orders/o1/status", run, {
        to: "PROCESSING",
        reason: "a",
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(service.idempotent(k, "orders/o1/status", run, { to: "CONFIRMED" })).rejects.toMatchObject({
      status: 409,
    });
    // property order does not change the fingerprint
    await expect(
      service.idempotent(k, "orders/o1/status", run, {
        reason: "a",
        to: "CONFIRMED",
      }),
    ).resolves.toEqual({ ok: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a failed run releases the claim: the retry runs and succeeds", async () => {
    const k = key("fail");
    await expect(
      service.idempotent(
        k,
        "e",
        async () => {
          throw new Error("boom");
        },
        { a: 1 },
      ),
    ).rejects.toThrow("boom");
    const run = jest.fn().mockResolvedValue({ ok: 1 });
    await expect(service.idempotent(k, "e", run, { a: 1 })).resolves.toEqual({
      ok: 1,
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a crashed worker's claim blocks a retry until the lease expires, then exactly one concurrent retry takes it over", async () => {
    const k = key("crash");
    await prisma.agentRequest.create({
      data: {
        key: k,
        endpoint: "e",
        requestHash: (await import("./agent-api.service")).fingerprintRequest("POST", "e", { a: 1 }),
        state: "IN_PROGRESS",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        statusCode: 0,
        response: {},
      },
    });
    const blocked = jest.fn();
    await expect(service.idempotent(k, "e", blocked, { a: 1 })).rejects.toMatchObject({ status: 409 });
    expect(blocked).not.toHaveBeenCalled();
    await prisma.agentRequest.update({
      where: { key: k },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });
    let runs = 0;
    const run = async () => {
      runs++;
      await sleep(100);
      return { ok: 1 };
    };
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => service.idempotent(k, "e", run, { a: 1 })),
    );
    expect(runs).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});
