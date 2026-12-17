/**
 * Reconciliation scan, lease and failure policy (F-03, F-09, N-1, N-2, N-5, time budget). Pure unit tests: in-memory fakes, no
 * database, no network (global.fetch is replaced), no Paymob write. The lease store has its own "database clock".
 */
import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import {
  PAYMOB_AUTH_FAILED,
  PaymobService,
  RECONCILE_BATCH_SIZE,
  RECONCILE_HEARTBEAT_MS,
  RECONCILE_LOCK_TTL_MS,
  RECONCILE_MAX_PAGES,
  RECONCILE_PAGE_SIZE,
  RECONCILE_RUN_BUDGET_MS,
  ReconcileLockLostException,
  decodeReconcileCursor,
  encodeReconcileCursor,
} from "./paymob.service";
import { makeLeaseStoreFake } from "./testing/reconcile-lease.fake.testing";

process.env.PAYMOB_API_KEY = "test-api-key-not-real";

type FakeOrder = {
  id: string;
  orderNumber: string;
  createdAt: Date;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod;
  paymobTransactionId: string | null;
  paymobIntentionId: string | null;
  totalAmount: string;
  items: [];
};

const T0 = Date.UTC(2026, 10, 14, 0, 0, 0);
const pad = (n: number) => String(n).padStart(6, "0");

function makeOrders(spec: Array<{ tx: boolean; intent?: boolean }>, offset = 0): FakeOrder[] {
  return spec.map((s, i) => {
    const n = offset + i;
    return {
      id: `o${pad(n)}`,
      orderNumber: `RV-${pad(n)}`,
      createdAt: new Date(T0 + n * 1000),
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      paymentMethod: PaymentMethod.ONLINE,
      paymobTransactionId: s.tx ? `tx${pad(n)}` : null,
      paymobIntentionId: s.tx || s.intent !== false ? `int${pad(n)}` : null,
      totalAmount: "100.00",
      items: [],
    };
  });
}
const txOrders = (n: number, offset = 0) =>
  makeOrders(
    Array.from({ length: n }, () => ({ tx: true })),
    offset,
  );

type Answer = { status?: number; body?: unknown; throws?: Error; hang?: boolean };

function harness(orders: FakeOrder[]) {
  const sorted = [...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const audit: Array<{ orderId: string; action: string; changes?: any }> = [];
  const lease = makeLeaseStoreFake();
  const order = {
    findMany: jest.fn(async (args: any) => {
      let rows = sorted;
      const clauses = args.where?.AND?.[1]?.OR as any[] | undefined;
      if (clauses) {
        const c = clauses[0].createdAt.gt as Date;
        const id = clauses[1].id.gt as string;
        rows = rows.filter(
          (o) => o.createdAt.getTime() > c.getTime() || (o.createdAt.getTime() === c.getTime() && o.id > id),
        );
      }
      return rows.slice(0, args.take);
    }),
  };
  const money = jest.fn();
  const prisma: any = {
    order,
    refund: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 0 })) },
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        audit.push({ orderId: data.entityId, action: data.action, changes: data.changes });
        return {};
      }),
      findMany: jest.fn(async () => []),
    },
    reconciliationLeaseStore: lease,
    $transaction: jest.fn(async (cb: any) => {
      money();
      return cb({});
    }),
  };
  const fetched: string[] = [];
  const overrides = new Map<string, Answer>();
  const hooks: { onFetch?: (id: string) => void } = {};
  global.fetch = jest.fn(async (url: any, init?: any) => {
    const id = String(url).split("/").pop()!;
    fetched.push(id);
    hooks.onFetch?.(id);
    const o = overrides.get(id);
    if (o?.hang) {
      return new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      ) as never;
    }
    if (o?.throws) throw o.throws;
    const n = id.replace("tx", "");
    const status = o?.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () =>
        o?.body ?? { success: false, pending: true, special_reference: `o${n}`, amount_cents: 10000, currency: "EGP" },
    } as any;
  }) as any;
  const service = new PaymobService(prisma, { expireOrder: jest.fn() } as any, undefined, undefined);
  return { service, prisma, lease, fetched, audit, money, order, overrides, hooks, rows: sorted };
}
const idOf = (n: number) => `o${pad(n)}`;

describe("scan: stable paging, resumable, no repeat, no gap (F-03)", () => {
  it("S-01 more than 200 candidates are all checked in one call, each exactly once", async () => {
    const h = harness(txOrders(450));
    const r = await h.service.reconcilePayments(2);
    expect(h.fetched).toHaveLength(450);
    expect(new Set(h.fetched).size).toBe(450);
    expect(r.scan).toMatchObject({
      pages: 3,
      scanned: 450,
      hasMore: false,
      nextCursor: null,
      resumed: false,
      stoppedReason: null,
    });
    expect(r.complete).toBe(true);
  });

  it("S-02 a backlog beyond one call: hasMore + nextCursor, the next call resumes and finishes with no repeat and no gap", async () => {
    const total = RECONCILE_PAGE_SIZE * RECONCILE_MAX_PAGES + 300;
    const h = harness(txOrders(total));
    const first = await h.service.reconcilePayments(2);
    expect(first.scan).toMatchObject({
      pages: RECONCILE_MAX_PAGES,
      scanned: 1000,
      hasMore: true,
      resumed: false,
      stoppedReason: "page_limit",
    });
    expect(first.complete).toBe(false);
    expect(decodeReconcileCursor(first.scan.nextCursor!).id).toBe(idOf(999));
    const second = await h.service.reconcilePayments(2);
    expect(second.scan).toMatchObject({ scanned: 300, hasMore: false, nextCursor: null, resumed: true });
    expect(second.complete).toBe(true);
    expect(h.fetched).toHaveLength(total);
    expect(new Set(h.fetched).size).toBe(total);
    expect(h.lease.checkpoints.get("scan:2")).toBeNull();
    // a finished scan is followed by a fresh one from the beginning (retry of what was never resolved)
    h.fetched.length = 0;
    const third = await h.service.reconcilePayments(2);
    expect(third.scan).toMatchObject({ resumed: false, hasMore: true });
    expect(h.fetched[0]).toBe("tx000000");
  });

  it("S-03 many old unlinked intentions never keep the newest payments from being checked", async () => {
    const unlinked = makeOrders(Array.from({ length: 900 }, () => ({ tx: false, intent: true })));
    const h = harness([...unlinked, ...txOrders(50, 900)]);
    const r = await h.service.reconcilePayments(2);
    expect(r.unlinkedIntentions).toBe(900);
    expect(h.fetched).toHaveLength(50);
    expect(r.complete).toBe(true);
  });

  it("S-04 an unlinked backlog larger than one call still reaches the newest orders on the next call", async () => {
    const unlinked = makeOrders(Array.from({ length: 1500 }, () => ({ tx: false, intent: true })));
    const h = harness([...unlinked, ...txOrders(50, 1500)]);
    const first = await h.service.reconcilePayments(2);
    expect(first.scan.hasMore).toBe(true);
    expect(h.fetched).toHaveLength(0);
    const second = await h.service.reconcilePayments(2);
    expect(second.scan).toMatchObject({ hasMore: false, resumed: true });
    expect(h.fetched).toHaveLength(50);
  });

  it("S-05 an explicit cursor continues exactly there and never touches any saved checkpoint", async () => {
    const h = harness(txOrders(1100));
    const first = await h.service.reconcilePayments(2, false);
    const saved = h.lease.checkpoints.get("scan:2");
    h.fetched.length = 0;
    const next = await h.service.reconcilePayments(2, false, first.scan.nextCursor!);
    expect(next.scan).toMatchObject({ scanned: 100, hasMore: false, resumed: false });
    expect(h.fetched[0]).toBe("tx001000");
    expect(h.lease.checkpoints.get("scan:2")).toEqual(saved);
  });

  it("S-06 a malformed cursor is a 400 before anything is leased, read or fetched", async () => {
    const h = harness(txOrders(1));
    for (const bad of [
      "not base64 !!",
      "Zm9v",
      Buffer.from("2026-01-01T00:00:00.000Z|bad id!", "utf8").toString("base64url"),
      "a".repeat(500),
    ]) {
      const err: any = await h.service.reconcilePayments(2, false, bad).then(
        () => null,
        (e) => e,
      );
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse()).toMatchObject({ code: "RECONCILE_CURSOR_INVALID" });
    }
    expect(h.lease.calls.acquire).toBe(0);
    expect(h.fetched).toHaveLength(0);
  });

  it("S-07 cursor encode/decode round-trips and rejects anything not produced by encode", () => {
    const c = { createdAt: new Date("2026-11-14T10:00:00.000Z"), id: "clx1abc_-9" };
    expect(decodeReconcileCursor(encodeReconcileCursor(c))).toEqual(c);
    expect(() => decodeReconcileCursor(Buffer.from("2026-11-14T10:00:00Z|x", "utf8").toString("base64url"))).toThrow();
  });

  it("S-08 an error while reading a page: the lease is freed, finished batches are kept, nothing is checked twice after the retry", async () => {
    const h = harness(txOrders(450));
    const original = h.order.findMany.getMockImplementation()!;
    let calls = 0;
    h.order.findMany.mockImplementation(async (args: any) => {
      if (++calls === 2) throw new Error("db hiccup on page 2");
      return original(args);
    });
    await expect(h.service.reconcilePayments(2)).rejects.toThrow("db hiccup on page 2");
    expect(h.lease.state.token).toBeNull();
    expect(h.fetched).toHaveLength(200);
    expect(h.lease.checkpoints.get("scan:2")!.id).toBe(idOf(199));
    h.order.findMany.mockImplementation(original);
    const r = await h.service.reconcilePayments(2);
    expect(r.scan.resumed).toBe(true);
    expect(new Set(h.fetched).size).toBe(450);
    expect(h.fetched).toHaveLength(450);
  });

  it("S-10 a stored transaction id that is not safe in a URL is never fetched: manual review + invalidRecords + not complete", async () => {
    const orders = txOrders(3);
    orders[1].paymobTransactionId = "../../admin/secret?x=1";
    const h = harness(orders);
    const r = await h.service.reconcilePayments(2);
    expect(h.fetched).toEqual(["tx000000", "tx000002"]);
    expect(r.invalidRecords).toBe(1);
    expect(r.complete).toBe(false);
    expect(h.audit).toContainEqual(
      expect.objectContaining({ orderId: idOf(1), action: "payment.reconciliation_needs_manual_review" }),
    );
  });

  it("S-11 audit mode never reads or writes a checkpoint", async () => {
    const h = harness(txOrders(1100));
    const r = await h.service.reconcilePayments(2, true);
    expect(r.scan.hasMore).toBe(true);
    expect(h.lease.checkpoints.size).toBe(0);
  });

  it("S-12 reading candidates and checking Paymob moves no money and makes no POST", async () => {
    const h = harness(txOrders(300));
    await h.service.reconcilePayments(2);
    expect(h.money).not.toHaveBeenCalled();
    expect((global.fetch as jest.Mock).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(
      true,
    );
  });

  it("S-13 rows with the same createdAt are paged by (createdAt, id); a record added or removed mid-scan never repeats or skips another", async () => {
    const same = txOrders(250).map((o) => ({ ...o, createdAt: new Date(T0) }));
    const h = harness(same);
    // a record "arrives" with a later key while the first page is being processed
    const original = h.order.findMany.getMockImplementation()!;
    let calls = 0;
    h.order.findMany.mockImplementation(async (args: any) => {
      calls++;
      const rows = await original(args);
      if (calls === 1) h.rows.push({ ...txOrders(1, 900)[0], createdAt: new Date(T0 + 5000) });
      return rows;
    });
    const r = await h.service.reconcilePayments(2);
    expect(new Set(h.fetched).size).toBe(h.fetched.length); // never twice
    expect(h.fetched).toContain("tx000900"); // the late arrival is picked up in the same scan
    expect(h.fetched.filter((u) => u !== "tx000900")).toHaveLength(250);
    expect(r.complete).toBe(true);
  });
});

describe("failure policy: one broken record never stops the others (N-1)", () => {
  it("P-01 one 404 in a small page: manual-review case, not a failure; the run completes and the cursor moves", async () => {
    const h = harness(txOrders(3));
    h.overrides.set("tx000001", { status: 404 });
    const r = await h.service.reconcilePayments(2);
    expect(r).toMatchObject({
      providerRejected: 1,
      failedChecks: 0,
      deferredChecks: 0,
      checkedCount: 2,
      manualReviewCount: 1,
      complete: true,
    });
    expect(r.scan).toMatchObject({ scanned: 3, hasMore: false });
    expect(h.audit).toContainEqual(
      expect.objectContaining({
        orderId: idOf(1),
        action: "payment.reconciliation_needs_manual_review",
        changes: expect.objectContaining({ reason: "paymob_transaction_not_found", httpStatus: 404 }),
      }),
    );
    expect(h.lease.checkpoints.get("scan:2")).toBeNull(); // finished
    expect(h.money).not.toHaveBeenCalled();
  });

  it("P-02 one timeout in a small page: deferred, the others are processed, the result is NOT complete, the cursor still moves", async () => {
    const h = harness(txOrders(3));
    h.overrides.set("tx000001", { throws: Object.assign(new Error("timed out"), { name: "TimeoutError" }) });
    const r = await h.service.reconcilePayments(2);
    expect(r).toMatchObject({ failedChecks: 1, deferredChecks: 1, checkedCount: 2, complete: false });
    expect(r.scan.scanned).toBe(3);
  });

  it("P-03 one 500: same as a timeout (deferred, not complete, run continues)", async () => {
    const h = harness(txOrders(4));
    h.overrides.set("tx000002", { status: 500 });
    const r = await h.service.reconcilePayments(2);
    expect(r).toMatchObject({ deferredChecks: 1, checkedCount: 3, complete: false });
  });

  it("P-04 one 401: fail closed with a 502 PAYMOB_AUTH_FAILED; the batch is NOT recorded as scanned; nothing is repaired", async () => {
    const h = harness(txOrders(12));
    h.overrides.set("tx000007", { status: 401 });
    const err: any = await h.service.reconcilePayments(2).then(
      () => null,
      (e) => e,
    );
    expect(err.getStatus()).toBe(502);
    expect(err.getResponse()).toMatchObject({
      code: PAYMOB_AUTH_FAILED,
      phases: { paymob: "failed" },
      complete: false,
    });
    // batch 0 (orders 0-4) finished; the batch holding order 7 (5-9) did not count
    expect(h.lease.checkpoints.get("scan:2")!.id).toBe(idOf(4));
    expect(h.lease.state.token).toBeNull();
    expect(h.money).not.toHaveBeenCalled();
  });

  it("P-05 one 429: the run stops gracefully (hasMore, rate_limited), the cursor stays before the unverified batch, never complete", async () => {
    const h = harness(txOrders(12));
    h.overrides.set("tx000007", { status: 429 });
    const r = await h.service.reconcilePayments(2);
    expect(r.scan).toMatchObject({ hasMore: true, stoppedReason: "rate_limited", scanned: 5 });
    expect(decodeReconcileCursor(r.scan.nextCursor!).id).toBe(idOf(4));
    expect(r.complete).toBe(false);
    expect(h.fetched.filter((u) => u === "tx000010" || u === "tx000011")).toHaveLength(0); // nothing after it
    // the next run re-reads that batch
    h.overrides.clear();
    h.fetched.length = 0;
    const next = await h.service.reconcilePayments(2);
    expect(next.scan.resumed).toBe(true);
    expect(h.fetched[0]).toBe("tx000005");
  });

  it("P-06 a page where most records are unknown to Paymob (404) is a list for a person, not an outage", async () => {
    const h = harness(txOrders(40));
    for (let n = 0; n < 40; n++) if (n % 4 !== 0) h.overrides.set(`tx${pad(n)}`, { status: 404 });
    const r = await h.service.reconcilePayments(2);
    expect(r).toMatchObject({ providerRejected: 30, checkedCount: 10, failedChecks: 0, complete: true });
    expect(r.scan.hasMore).toBe(false);
  });

  it("P-07 a whole batch failing transiently means the provider is down: 502, the batch is not recorded, earlier batches are", async () => {
    const h = harness(txOrders(12));
    for (let n = 5; n < 10; n++) h.overrides.set(`tx${pad(n)}`, { status: 503 });
    const err: any = await h.service.reconcilePayments(2).then(
      () => null,
      (e) => e,
    );
    expect(err.getStatus()).toBe(502);
    expect(err.message).toMatch(/5 out of 10 provider calls failed/);
    expect(h.lease.checkpoints.get("scan:2")!.id).toBe(idOf(4));
  });

  it("P-08 failures spread among successes trip the breaker only on a big enough sample (>= 50% of 20)", async () => {
    const h = harness(txOrders(60));
    for (let n = 0; n < 60; n++) if (n % 2 === 1) h.overrides.set(`tx${pad(n)}`, { status: 500 }); // alternating: never 5 in a row
    const err: any = await h.service.reconcilePayments(2).then(
      () => null,
      (e) => e,
    );
    expect(err.getStatus()).toBe(502);
    expect(h.fetched.length).toBeLessThanOrEqual(25); // stopped at the first full sample, not after 60
  });

  it("P-09 a poisoned order in the MIDDLE of a long scan does not block the ones after it", async () => {
    const h = harness(txOrders(400));
    h.overrides.set("tx000203", { status: 404 });
    const r = await h.service.reconcilePayments(2);
    expect(r).toMatchObject({ providerRejected: 1, checkedCount: 399, complete: true });
    expect(h.fetched).toContain("tx000399");
  });

  it("P-10 a malformed 200 body is a deferred check (not success, not a failure of the run)", async () => {
    const h = harness(txOrders(2));
    (global.fetch as jest.Mock).mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("bad json");
      },
    }));
    const r = await h.service.reconcilePayments(2);
    expect(r).toMatchObject({ deferredChecks: 1, complete: false });
  });
});

describe("lease: database clock, fencing, heartbeat (F-09, N-2)", () => {
  it("L-01 simultaneous calls: exactly one runs, the rest get 409 RECONCILE_ALREADY_RUNNING and do nothing", async () => {
    const h = harness(txOrders(50));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => h.service.reconcilePayments(2)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(refused).toHaveLength(4);
    for (const r of refused) expect(r.reason.getResponse()).toMatchObject({ code: "RECONCILE_ALREADY_RUNNING" });
    expect(h.fetched).toHaveLength(50);
  });

  it("L-02 a live lease refuses the run and is left untouched; an expired one (database clock) is taken over with a new generation", async () => {
    const h = harness(txOrders(1));
    const held = await h.lease.acquire("other", RECONCILE_LOCK_TTL_MS);
    const err: any = await h.service.reconcilePayments(2).then(
      () => null,
      (e) => e,
    );
    expect(err.getStatus()).toBe(409);
    expect(h.lease.state.token).toBe("other");
    h.lease.db.now += RECONCILE_LOCK_TTL_MS + 1; // the database clock moves past the lease
    const r = await h.service.reconcilePayments(2);
    expect(r.checkedCount).toBe(1);
    expect(held!.generation).toBe(1);
    expect(h.lease.state.generation).toBe(2);
  });

  it("L-03 the APPLICATION clock does not matter: a skewed Date.now neither frees a live lease nor extends a dead one", async () => {
    const h = harness(txOrders(1));
    await h.lease.acquire("other", RECONCILE_LOCK_TTL_MS);
    const real = Date.now;
    Date.now = () => real() + 3_600_000; // this instance's clock is an hour ahead
    try {
      const err: any = await h.service.reconcilePayments(2).then(
        () => null,
        (e) => e,
      );
      expect(err.getStatus()).toBe(409);
    } finally {
      Date.now = real;
    }
    Date.now = () => real() - 3_600_000; // an hour behind: a dead lease is still recoverable
    try {
      h.lease.db.now += RECONCILE_LOCK_TTL_MS + 1;
      await expect(h.service.reconcilePayments(2)).resolves.toBeDefined();
    } finally {
      Date.now = real;
    }
  });

  it("L-04 an old worker that comes back after another one took over can neither renew, checkpoint nor release the new lease", async () => {
    const h = harness([]);
    const a = (await h.lease.acquire("A", RECONCILE_LOCK_TTL_MS))!;
    h.lease.db.now += RECONCILE_LOCK_TTL_MS + 1000;
    const b = (await h.lease.acquire("B", RECONCILE_LOCK_TTL_MS))!;
    expect(b.generation).toBe(a.generation + 1);
    expect(await h.lease.renew(a, RECONCILE_LOCK_TTL_MS)).toBe(false);
    expect(await h.lease.saveCheckpoint(a, "scan:2", { createdAt: new Date(T0), id: "x" }, RECONCILE_LOCK_TTL_MS)).toBe(
      false,
    );
    expect(h.lease.checkpoints.has("scan:2")).toBe(false);
    await h.lease.release(a);
    expect(h.lease.state.token).toBe("B"); // not freed by A
    expect(await h.lease.renew(b, RECONCILE_LOCK_TTL_MS)).toBe(true);
  });

  it("L-05 the lease is renewed before EVERY batch (and the checkpoint written after each), not once per page", async () => {
    const h = harness(txOrders(100)); // 20 batches
    await h.service.reconcilePayments(2);
    const batches = 100 / RECONCILE_BATCH_SIZE;
    expect(h.lease.calls.renew).toBeGreaterThanOrEqual(batches);
    expect(h.lease.calls.save).toBeGreaterThanOrEqual(batches);
  });

  it("L-06 a slow page with many batches never lets the lease lapse: every batch starts with a lease that has most of its time left", async () => {
    const h = harness(txOrders(40));
    const seen: number[] = [];
    h.hooks.onFetch = () => {
      seen.push((h.lease.state.until ?? 0) - h.lease.db.now);
      h.lease.db.now += 8_000; // each lookup "takes" 8 s of database time
    };
    const r = await h.service.reconcilePayments(2);
    expect(r.checkedCount).toBe(40);
    // 40 lookups x 8 s = 320 s of database time, far past one 90 s lease: it was extended again and again
    expect(Math.min(...seen)).toBeGreaterThan(0);
  });

  it("L-07 the lease is lost in the middle: the run stops before the next batch, writes no checkpoint, frees nothing of the new owner", async () => {
    const h = harness(txOrders(30));
    let batchesStarted = 0;
    h.hooks.onFetch = (id) => {
      if (id === "tx000005" && ++batchesStarted === 1) {
        h.lease.db.now += RECONCILE_LOCK_TTL_MS + 1; // the lease expires while batch 2 is in flight...
        h.lease.state = {
          token: "B",
          generation: h.lease.state.generation + 1,
          until: h.lease.db.now + RECONCILE_LOCK_TTL_MS,
        }; // ...and B takes it
      }
    };
    const err: any = await h.service.reconcilePayments(2).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(ReconcileLockLostException);
    expect(err.getResponse()).toMatchObject({ code: "RECONCILE_LOCK_UNAVAILABLE" });
    expect(h.lease.checkpoints.get("scan:2")!.id).toBe(idOf(4)); // only batch 1 (written while we still held the lease)
    expect(h.fetched.filter((u) => Number(u.slice(2)) >= 10)).toHaveLength(0);
    expect(h.lease.state.token).toBe("B");
    expect(h.money).not.toHaveBeenCalled();
  });

  it("L-08 the heartbeat extends the lease while a batch runs, and aborts the lookups when it finds the lease gone", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
    try {
      const h = harness(txOrders(5));
      h.overrides.set("tx000002", { hang: true });
      const run = h.service.reconcilePayments(2).then(
        () => null,
        (e) => e,
      );
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const before = h.lease.calls.renew;
      await jest.advanceTimersByTimeAsync(RECONCILE_HEARTBEAT_MS + 10);
      expect(h.lease.calls.renew).toBeGreaterThan(before); // the heartbeat renewed while the batch was still running
      // now the lease is taken over: the next heartbeat finds it gone and cuts the hanging lookup
      h.lease.state = {
        token: "B",
        generation: h.lease.state.generation + 1,
        until: h.lease.db.now + RECONCILE_LOCK_TTL_MS,
      };
      await jest.advanceTimersByTimeAsync(RECONCILE_HEARTBEAT_MS + 10);
      const err: any = await run;
      expect(err).toBeInstanceOf(ReconcileLockLostException);
    } finally {
      jest.useRealTimers();
    }
  });

  it("L-09 a database error while renewing stops the run (fail closed) and the lease is released", async () => {
    const h = harness(txOrders(30));
    let n = 0;
    const real = h.lease.renew.bind(h.lease);
    h.lease.renew = async (hd, ttl) => {
      if (++n === 4) throw new Error("connection reset");
      return real(hd, ttl);
    };
    await expect(h.service.reconcilePayments(2)).rejects.toThrow("connection reset");
    expect(h.lease.state.token).toBeNull();
    expect(h.fetched.length).toBeLessThan(30);
  });

  it("L-10 if the lease store itself is down the run is refused with 503 RECONCILE_LOCK_UNAVAILABLE and nothing happens", async () => {
    const h = harness(txOrders(3));
    h.lease.failNext.acquire = new Error('relation "ReconciliationState" does not exist');
    const err: any = await h.service.reconcilePayments(2).then(
      () => null,
      (e) => e,
    );
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ code: "RECONCILE_LOCK_UNAVAILABLE" });
    expect(JSON.stringify(err.getResponse())).not.toContain("does not exist");
    expect(h.fetched).toHaveLength(0);
  });

  it("L-11 a failed release is not fatal (the lease expires on the database clock)", async () => {
    const h = harness(txOrders(1));
    h.lease.release = async () => {
      throw new Error("db down");
    };
    await expect(h.service.reconcilePayments(2)).resolves.toBeDefined();
    expect(h.lease.state.token).not.toBeNull();
    h.lease.db.now += RECONCILE_LOCK_TTL_MS + 1;
    expect(await h.lease.acquire("next", RECONCILE_LOCK_TTL_MS)).not.toBeNull();
  });
});

describe("checkpoint scope (N-5)", () => {
  it("C-01 days=30 in progress, then days=2: the short scan neither reads nor erases the long scan's progress", async () => {
    const h = harness(txOrders(1300));
    const long1 = await h.service.reconcilePayments(30);
    expect(long1.scan.hasMore).toBe(true);
    const progress = h.lease.checkpoints.get("scan:30");
    h.fetched.length = 0;
    const short = await h.service.reconcilePayments(2);
    expect(short.scan.resumed).toBe(false); // started from the beginning of ITS scope
    expect(h.lease.checkpoints.get("scan:30")).toEqual(progress);
    h.fetched.length = 0;
    const long2 = await h.service.reconcilePayments(30);
    expect(long2.scan).toMatchObject({ resumed: true, hasMore: false, scanned: 300 });
    expect(h.fetched[0]).toBe("tx001000");
  });

  it("C-02 days=2 in progress, then days=30: independent in the other direction", async () => {
    const h = harness(txOrders(1300));
    await h.service.reconcilePayments(2);
    const progress = h.lease.checkpoints.get("scan:2");
    const long = await h.service.reconcilePayments(30);
    expect(long.scan.resumed).toBe(false);
    expect(h.lease.checkpoints.get("scan:2")).toEqual(progress);
    h.fetched.length = 0;
    const short = await h.service.reconcilePayments(2);
    expect(short.scan.resumed).toBe(true);
    expect(h.fetched[0]).toBe("tx001000");
  });

  it("C-03 an audit scan and an explicit-cursor scan have no scope: they never write", async () => {
    const h = harness(txOrders(1100));
    await h.service.reconcilePayments(2, true);
    const first = await h.service.reconcilePayments(2, false);
    const keep = h.lease.checkpoints.get("scan:2");
    await h.service.reconcilePayments(2, false, first.scan.nextCursor!);
    expect([...h.lease.checkpoints.keys()]).toEqual(["scan:2"]);
    expect(h.lease.checkpoints.get("scan:2")).toEqual(keep ?? null);
  });

  it("C-04 a checkpoint older than the window is harmless: the scan starts at the window (no missed record, no crash)", async () => {
    const h = harness(txOrders(10));
    h.lease.checkpoints.set("scan:2", { createdAt: new Date(T0 - 86_400_000 * 40), id: "o000000" });
    const r = await h.service.reconcilePayments(2);
    expect(r.checkedCount).toBe(10);
    expect(r.scan.resumed).toBe(true);
  });
});

describe("time budget (between batches, not only between pages)", () => {
  const withClock = (h: ReturnType<typeof harness>, start: number) => {
    const clock = { now: start };
    const spy = jest.spyOn(Date, "now").mockImplementation(() => clock.now);
    return { clock, restore: () => spy.mockRestore() };
  };

  it("B-01 no new batch starts once the budget is nearly spent: it stops on a batch boundary, with the checkpoint saved and not complete", async () => {
    const h = harness(txOrders(100));
    const c = withClock(h, 1_000_000);
    h.hooks.onFetch = (id) => {
      if (id === "tx000004") c.clock.now += RECONCILE_RUN_BUDGET_MS; // batch 1 "took" the whole budget
    };
    try {
      const r = await h.service.reconcilePayments(2);
      expect(r.scan).toMatchObject({ hasMore: true, stoppedReason: "time_budget", scanned: 5 });
      expect(decodeReconcileCursor(r.scan.nextCursor!).id).toBe(idOf(4));
      expect(h.lease.checkpoints.get("scan:2")!.id).toBe(idOf(4));
      expect(r.complete).toBe(false);
      expect(h.fetched).toHaveLength(5);
    } finally {
      c.restore();
    }
  });

  it("B-02 an already spent budget starts nothing: hasMore, nothing fetched, the previous checkpoint is kept", async () => {
    const h = harness(txOrders(20));
    h.lease.checkpoints.set("scan:2", { createdAt: new Date(T0 + 4000), id: idOf(4) });
    const seq = [5_000_000, 5_000_000, 5_000_000 + RECONCILE_RUN_BUDGET_MS]; // sinceDate, startedAt, then the first budget check
    let i = 0;
    const spy = jest.spyOn(Date, "now").mockImplementation(() => seq[Math.min(i++, seq.length - 1)]);
    try {
      const r = await h.service.reconcilePayments(2);
      expect(r.scan).toMatchObject({ hasMore: true, stoppedReason: "time_budget", scanned: 0 });
      expect(h.fetched).toHaveLength(0);
      expect(h.lease.checkpoints.get("scan:2")!.id).toBe(idOf(4));
    } finally {
      spy.mockRestore();
    }
  });

  it("B-03 the stop and the continuation are consistent: stopped run + the next run cover every order once", async () => {
    const h = harness(txOrders(40));
    const c = withClock(h, 1_000_000);
    h.hooks.onFetch = (id) => {
      if (id === "tx000009") c.clock.now += RECONCILE_RUN_BUDGET_MS;
    };
    try {
      const first = await h.service.reconcilePayments(2);
      expect(first.scan.stoppedReason).toBe("time_budget");
    } finally {
      c.restore();
    }
    h.hooks.onFetch = undefined;
    await h.service.reconcilePayments(2);
    expect(h.fetched).toHaveLength(40);
    expect(new Set(h.fetched).size).toBe(40);
  });
});
