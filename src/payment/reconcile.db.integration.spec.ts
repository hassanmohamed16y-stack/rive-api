process.env.PAYMOB_API_KEY = "test-only-api-key";

import { ConflictException } from "@nestjs/common";
import { PaymentMethod, RefundStatus } from "../generated/prisma/client";
import { PaymobService, RECONCILE_LOCK_TTL_MS, RECONCILE_PAGE_SIZE } from "./paymob.service";
import { PrismaReconcileLeaseStore, RECONCILE_LOCK_ID } from "./reconcile-lease";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * F-03 / F-09 / F-10 on a real PostgreSQL (a THROWAWAY database only). The lease lock's compare-and-set, the keyset paging over
 * rows that share the same createdAt, and the refund recovery batches run against real SQL. Every Paymob call is a fetch mock; no
 * order is paid, repaired or refunded. Synthetic rows, tagged and removed afterwards.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("reconciliation lock, paging and refund recovery (real PostgreSQL)", () => {
  // Several of these tests insert thousands of rows; the 5 s default is too tight for a shared CI runner.
  jest.setTimeout(60_000);
  const db = createPrismaClient();
  const tag = `rcdb${Date.now()}`;
  const realFetch = global.fetch;
  const fetched: string[] = [];
  let service: PaymobService;
  const recentSince = () => new Date(Date.now() - 60_000);

  beforeAll(async () => {
    await db.$connect();
    service = new PaymobService(db as never, { expireOrder: jest.fn() } as never);
  });

  beforeEach(async () => {
    fetched.length = 0;
    global.fetch = jest.fn(async (url: unknown) => {
      const id = String(url).split("/").pop()!;
      fetched.push(id);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: false,
          pending: true,
          special_reference: id.replace("tx-", "ord-"),
          amount_cents: 10000,
          currency: "EGP",
        }),
      } as Response;
    }) as unknown as typeof fetch;
    await db.reconciliationState.deleteMany({ where: { id: RECONCILE_LOCK_ID } });
    await db.reconciliationCheckpoint.deleteMany({ where: { scopeKey: { startsWith: "scan:" } } });
  });

  afterEach(async () => {
    global.fetch = realFetch;
    await db.refund.deleteMany({ where: { idempotencyKey: { startsWith: tag } } });
    await db.auditLog.deleteMany({ where: { entityId: { startsWith: tag } } });
    await db.order.deleteMany({ where: { orderNumber: { startsWith: tag } } });
  });

  afterAll(async () => {
    await db.reconciliationState.deleteMany({ where: { id: RECONCILE_LOCK_ID } });
    await db.reconciliationCheckpoint.deleteMany({ where: { scopeKey: { startsWith: "scan:" } } });
    await db.$disconnect();
  });

  async function makeOrders(n: number, sameCreatedAt: boolean) {
    const base = Date.now() - 30_000;
    const rows = Array.from({ length: n }, (_, i) => ({
      id: `${tag}-o${String(i).padStart(5, "0")}`,
      orderNumber: `${tag}-${String(i).padStart(5, "0")}`,
      totalAmount: 100,
      paymentMethod: PaymentMethod.ONLINE,
      paymobTransactionId: `tx-${tag}-${String(i).padStart(5, "0")}`,
      paymobIntentionId: `int-${i}`,
      createdAt: new Date(sameCreatedAt ? base : base + i),
    }));
    await db.order.createMany({ data: rows as never });
    return rows;
  }

  it("D-01 eight simultaneous reconciliations: the database lets exactly one in", async () => {
    await makeOrders(5, false);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => service.reconcilePayments(1, false)));
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(7);
    for (const r of refused) expect(r.reason).toBeInstanceOf(ConflictException);
    const row = await db.reconciliationState.findUniqueOrThrow({ where: { id: RECONCILE_LOCK_ID } });
    expect(row.lockToken).toBeNull(); // released
    expect(fetched.filter((u) => u.includes(tag))).toHaveLength(5); // not 40: only the winner fetched
  });

  it("D-02 an expired lease (database clock) is taken over with a new generation; a live one is not", async () => {
    await db.reconciliationState.create({
      data: { id: RECONCILE_LOCK_ID, lockToken: "dead", lockGeneration: 7, lockedUntil: new Date(Date.now() - 60_000) },
    });
    await expect(service.reconcilePayments(1, false)).resolves.toBeDefined();
    const after = await db.reconciliationState.findUniqueOrThrow({ where: { id: RECONCILE_LOCK_ID } });
    expect(after.lockGeneration).toBe(8);
    await db.reconciliationState.update({
      where: { id: RECONCILE_LOCK_ID },
      data: { lockToken: "alive", lockedUntil: new Date(Date.now() + 60_000) },
    });
    await expect(service.reconcilePayments(1, false)).rejects.toBeInstanceOf(ConflictException);
    expect((await db.reconciliationState.findUniqueOrThrow({ where: { id: RECONCILE_LOCK_ID } })).lockToken).toBe(
      "alive",
    );
  });

  it("D-02b fencing on real SQL: the old holder can neither renew, checkpoint nor release once another worker took over", async () => {
    const store = new PrismaReconcileLeaseStore(db as never);
    const a = (await store.acquire("A", 1000))!;
    expect(await store.acquire("B", 1000)).toBeNull(); // live
    await db.$executeRaw`UPDATE "ReconciliationState" SET "lockedUntil" = timezone('UTC', now()) - interval '1 second' WHERE id = ${RECONCILE_LOCK_ID}`;
    const b = (await store.acquire("B", RECONCILE_LOCK_TTL_MS))!;
    expect(b.generation).toBe(a.generation + 1);
    expect(await store.renew(a, RECONCILE_LOCK_TTL_MS)).toBe(false);
    expect(await store.saveCheckpoint(a, "scan:2", { createdAt: new Date(), id: "x" }, RECONCILE_LOCK_TTL_MS)).toBe(
      false,
    );
    expect(await store.loadCheckpoint("scan:2")).toBeNull();
    await store.release(a);
    expect((await db.reconciliationState.findUniqueOrThrow({ where: { id: RECONCILE_LOCK_ID } })).lockToken).toBe("B");
    expect(await store.renew(b, RECONCILE_LOCK_TTL_MS)).toBe(true);
    const cursor = { createdAt: new Date("2026-11-14T10:00:00.123Z"), id: "ord-1" };
    expect(await store.saveCheckpoint(b, "scan:2", cursor, RECONCILE_LOCK_TTL_MS)).toBe(true);
    expect(await store.loadCheckpoint("scan:2")).toEqual(cursor); // millisecond precision survives the round trip
    expect(await store.loadCheckpoint("scan:30")).toBeNull(); // other scopes are separate
    await store.release(b);
  });

  it("D-02c the application clock is irrelevant: with Date.now an hour ahead a live lease still cannot be taken, and a dead one is recovered", async () => {
    const store = new PrismaReconcileLeaseStore(db as never);
    await store.acquire("A", RECONCILE_LOCK_TTL_MS);
    const real = Date.now;
    Date.now = () => real() + 3_600_000;
    try {
      expect(await store.acquire("B", RECONCILE_LOCK_TTL_MS)).toBeNull();
    } finally {
      Date.now = real;
    }
    Date.now = () => real() - 3_600_000;
    try {
      await db.$executeRaw`UPDATE "ReconciliationState" SET "lockedUntil" = timezone('UTC', now()) - interval '1 second' WHERE id = ${RECONCILE_LOCK_ID}`;
      expect(await store.acquire("C", RECONCILE_LOCK_TTL_MS)).not.toBeNull();
    } finally {
      Date.now = real;
    }
  });

  it("D-03 rows with the SAME createdAt are paged by (createdAt, id): every one is checked exactly once", async () => {
    const total = RECONCILE_PAGE_SIZE + 90; // two pages, all with an identical createdAt
    await makeOrders(total, true);
    const r = await service.reconcilePayments(1, false);
    const mine = fetched.filter((u) => u.includes(tag));
    expect(mine).toHaveLength(total);
    expect(new Set(mine).size).toBe(total);
    expect(r.scan.hasMore).toBe(false);
  });

  it("D-04 a scan that stops early resumes from the stored checkpoint on real rows, and finishes with no repeat and no gap", async () => {
    const total = RECONCILE_PAGE_SIZE * 5 + 120;
    await makeOrders(total, false);
    const first = await service.reconcilePayments(1, false);
    expect(first.scan.hasMore).toBe(true);
    expect(first.complete).toBe(false);
    const cp = await db.reconciliationCheckpoint.findUniqueOrThrow({ where: { scopeKey: "scan:1" } });
    expect(cp.cursorId).toBe(`${tag}-o${String(RECONCILE_PAGE_SIZE * 5 - 1).padStart(5, "0")}`);
    const second = await service.reconcilePayments(1, false);
    expect(second.scan).toMatchObject({ hasMore: false, resumed: true });
    const mine = fetched.filter((u) => u.includes(tag));
    expect(mine).toHaveLength(total);
    expect(new Set(mine).size).toBe(total);
    const done = await db.reconciliationCheckpoint.findUniqueOrThrow({ where: { scopeKey: "scan:1" } });
    expect(done.cursorId).toBeNull();
    expect(done.lastCompletedAt).not.toBeNull();
    void recentSince;
  });

  it("D-05 refund recovery drains more than one batch on real rows; each stale refund moves once", async () => {
    const orders = await makeOrders(1, false);
    const old = new Date(Date.now() - 3_600_000);
    // Refund has a unique-active-per-order index, so one stale PENDING per order: create orders for them
    const extra = Array.from({ length: 130 }, (_, i) => ({
      id: `${tag}-r${String(i).padStart(4, "0")}`,
      orderNumber: `${tag}-r${String(i).padStart(4, "0")}`,
      totalAmount: 50,
      paymentMethod: PaymentMethod.ONLINE,
      paymobTransactionId: `tx-${tag}-r${i}`,
    }));
    await db.order.createMany({ data: extra as never });
    await db.refund.createMany({
      data: extra.map((o, i) => ({
        orderId: o.id,
        status: RefundStatus.PENDING,
        amountCents: 5000,
        paymobTransactionId: o.paymobTransactionId,
        idempotencyKey: `${tag}-k${i}`,
        createdAt: old,
      })) as never,
    });
    void orders;
    const [a, b] = await Promise.all([
      service.recoverStaleRefunds(new Date()),
      service.recoverStaleRefunds(new Date()),
    ]);
    expect(a.released + b.released).toBe(130);
    expect(a.failed + b.failed).toBe(0);
    const left = await db.refund.count({
      where: { idempotencyKey: { startsWith: tag }, status: RefundStatus.PENDING },
    });
    expect(left).toBe(0);
    const journal = await db.auditLog.count({
      where: { entityId: { startsWith: `${tag}-r` }, action: "payment.refund_released" },
    });
    expect(journal).toBe(130); // one entry per refund, never two
  });
});
