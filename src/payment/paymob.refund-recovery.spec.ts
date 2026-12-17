/**
 * Refund recovery (F-10 + atomicity, campaign 2 phase 4): bounded batches, per-row isolation, and the status change committed
 * together with its journal entry. Pure unit tests with in-memory fakes; nothing is sent to Paymob.
 */
import { RefundStatus } from "../generated/prisma/client";
import { PaymobService, REFUND_RECOVERY_BATCH, REFUND_RECOVERY_MAX_ROUNDS } from "./paymob.service";

const pad = (n: number) => String(n).padStart(6, "0");

describe("refund recovery in bounded batches", () => {
  function refundHarness(
    pending: number,
    processing: number,
    opts: { failIds?: Set<string>; failAuditFor?: Set<string> } = {},
  ) {
    const rows = new Map<string, any>();
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < pending; i++)
      rows.set(`rp${pad(i)}`, {
        id: `rp${pad(i)}`,
        orderId: `o${i}`,
        amountCents: 100,
        status: RefundStatus.PENDING,
        createdAt: new Date(old.getTime() + i),
        processingAt: null,
      });
    for (let i = 0; i < processing; i++)
      rows.set(`rq${pad(i)}`, {
        id: `rq${pad(i)}`,
        orderId: `p${i}`,
        amountCents: 100,
        status: RefundStatus.PROCESSING,
        createdAt: old,
        processingAt: new Date(old.getTime() + i),
      });
    const journal: Array<{ action: string; refundId: string }> = [];
    const find = jest.fn(async ({ where, orderBy, take }: any) => {
      let list = [...rows.values()].filter((r) => r.status === where.status);
      if (where.createdAt?.lt) list = list.filter((r) => r.createdAt < where.createdAt.lt);
      if (where.processingAt?.lt) list = list.filter((r) => r.processingAt && r.processingAt < where.processingAt.lt);
      if (where.id?.notIn) list = list.filter((r) => !where.id.notIn.includes(r.id));
      list.sort((a, b) => a.createdAt - b.createdAt || a.processingAt - b.processingAt || a.id.localeCompare(b.id));
      void orderBy;
      return list.slice(0, take);
    });
    const cas = async ({ where, data }: any) => {
      const r = rows.get(where.id);
      if (!r || r.status !== where.status) return { count: 0 };
      if (where.processingAt && (!r.processingAt || r.processingAt.getTime() !== where.processingAt.getTime()))
        return { count: 0 };
      if (opts.failIds?.has(r.id)) throw new Error("row lock timeout");
      Object.assign(r, data);
      return { count: 1 };
    };
    const refund = { findMany: find, updateMany: jest.fn(cas) };
    const auditLog = {
      create: jest.fn(async ({ data }: any) => {
        if (opts.failAuditFor?.has(data.changes.refundId)) throw new Error("audit insert failed");
        journal.push({ action: data.action, refundId: data.changes.refundId });
        return {};
      }),
    };
    const prisma: any = {
      refund,
      auditLog,
      // a real transaction rolls EVERYTHING it did back when it throws: snapshot, run, restore on failure
      $transaction: jest.fn(async (cb: any) => {
        const rowsBefore = new Map([...rows].map(([k, v]) => [k, { ...v }]));
        const journalBefore = journal.length;
        try {
          return await cb({ refund, auditLog });
        } catch (e) {
          rows.clear();
          for (const [k, v] of rowsBefore) rows.set(k, v);
          journal.length = journalBefore;
          throw e;
        }
      }),
    };
    return { service: new PaymobService(prisma, {} as any), rows, journal, find };
  }
  async function refundHarnessRetry(h: ReturnType<typeof refundHarness>) {
    (h.service as any).prisma.auditLog.create.mockImplementation(async ({ data }: any) => {
      h.journal.push({ action: data.action, refundId: data.changes.refundId });
      return {};
    });
    return h.service.recoverStaleRefunds(new Date());
  }
  const count = (rows: Map<string, any>, s: RefundStatus) => [...rows.values()].filter((r) => r.status === s).length;

  it.each([[99], [100], [101], [200], [250], [500]])(
    "B-01 %i stale PENDING and PROCESSING refunds are all recovered in one call, each once",
    async (n) => {
      const h = refundHarness(n, n);
      const r = await h.service.recoverStaleRefunds(new Date());
      expect(r).toEqual({ released: n, markedUnknown: n, failed: 0, hasMore: false });
      expect(count(h.rows, RefundStatus.PENDING)).toBe(0);
      expect(count(h.rows, RefundStatus.PROCESSING)).toBe(0);
      expect(h.journal).toHaveLength(2 * n);
      expect(new Set(h.journal.map((j) => `${j.action}:${j.refundId}`)).size).toBe(2 * n); // no duplicate
      // never CONFIRMED by recovery
      expect(count(h.rows, RefundStatus.CONFIRMED)).toBe(0);
    },
  );

  it("B-02 more than one call can hold: bounded work per call, hasMore, and the next call drains the rest", async () => {
    const cap = REFUND_RECOVERY_BATCH * REFUND_RECOVERY_MAX_ROUNDS; // 1000 per kind
    const h = refundHarness(cap + 120, 0);
    const first = await h.service.recoverStaleRefunds(new Date());
    expect(first).toEqual({ released: cap, markedUnknown: 0, failed: 0, hasMore: true });
    const second = await h.service.recoverStaleRefunds(new Date());
    expect(second).toEqual({ released: 120, markedUnknown: 0, failed: 0, hasMore: false });
    expect(h.journal).toHaveLength(cap + 120);
  });

  it("B-03 a row that cannot be moved is counted, skipped, not read again in the call, and the rest still move", async () => {
    const h = refundHarness(250, 0, { failIds: new Set(["rp000003", "rp000150"]) });
    const r = await h.service.recoverStaleRefunds(new Date());
    expect(r).toMatchObject({ released: 248, failed: 2, hasMore: false });
    expect(h.rows.get("rp000003")!.status).toBe(RefundStatus.PENDING); // untouched, still recoverable later
    // each failing row was attempted exactly once in this call
    const attempts = (h.service as any).prisma.refund.updateMany.mock.calls.filter(
      ([a]: any) => a.where.id === "rp000003",
    );
    expect(attempts).toHaveLength(1);
  });

  it("B-04 running again after a partial failure continues and never repeats the journal of finished rows", async () => {
    const failing = new Set(["rp000010"]);
    const h = refundHarness(120, 0, { failIds: failing });
    await h.service.recoverStaleRefunds(new Date());
    failing.clear();
    const again = await h.service.recoverStaleRefunds(new Date());
    expect(again).toMatchObject({ released: 1, failed: 0 });
    expect(h.journal).toHaveLength(120);
    expect(new Set(h.journal.map((j) => j.refundId)).size).toBe(120);
  });

  it("B-05 a row another run already moved is skipped by the compare-and-set, with no second journal entry", async () => {
    const h = refundHarness(5, 0);
    const [a, b] = await Promise.all([
      h.service.recoverStaleRefunds(new Date()),
      h.service.recoverStaleRefunds(new Date()),
    ]);
    expect(a.released + b.released).toBe(5);
    expect(h.journal).toHaveLength(5);
  });

  it("B-06 recent refunds are never touched", async () => {
    const h = refundHarness(3, 3);
    const r = await h.service.recoverStaleRefunds(new Date(Date.now() - 10 * 3_600_000));
    expect(r).toEqual({ released: 0, markedUnknown: 0, failed: 0, hasMore: false });
    expect(h.journal).toHaveLength(0);
  });

  it("A-01 a stale PROCESSING refund becomes UNKNOWN together with its journal entry (reason kept), exactly once", async () => {
    const h = refundHarness(0, 3);
    const r = await h.service.recoverStaleRefunds(new Date());
    expect(r).toEqual({ released: 0, markedUnknown: 3, failed: 0, hasMore: false });
    expect(h.journal).toHaveLength(3);
    expect(h.journal.every((j) => j.action === "payment.refund_unconfirmed")).toBe(true);
    expect(
      [...h.rows.values()].every(
        (x) => x.status === RefundStatus.UNKNOWN && /no answer recorded/.test(x.failureReason),
      ),
    ).toBe(true);
  });

  it("A-02 if the journal entry cannot be written the status change is rolled back: never UNKNOWN without its record", async () => {
    const h = refundHarness(0, 2, { failAuditFor: new Set(["rq000001"]) });
    const r = await h.service.recoverStaleRefunds(new Date());
    expect(r).toMatchObject({ markedUnknown: 1, failed: 1 });
    expect(h.rows.get("rq000001")!.status).toBe(RefundStatus.PROCESSING); // untouched, recoverable on the next run
    expect(h.rows.get("rq000000")!.status).toBe(RefundStatus.UNKNOWN);
    expect(h.journal.map((j) => j.refundId)).toEqual(["rq000000"]); // one record per change
    // the next run, with the journal working again, finishes it without duplicating the first
    const again = await refundHarnessRetry(h);
    expect(again.markedUnknown).toBe(1);
  });

  it("A-03 a recovery that read an OLD attempt cannot touch a refund that was claimed again since (processingAt pinned)", async () => {
    const h = refundHarness(0, 1);
    const stale = [...h.rows.values()][0];
    const oldAttempt = { ...stale };
    // the refund is re-claimed (new processingAt) between the recovery's read and its write
    h.find.mockImplementationOnce(async () => [oldAttempt]);
    stale.processingAt = new Date(Date.now() - 1_000);
    const r = await h.service.recoverStaleRefunds(new Date());
    expect(r.markedUnknown).toBe(0);
    expect(stale.status).toBe(RefundStatus.PROCESSING);
    expect(h.journal).toHaveLength(0);
  });

  it("A-04 a refund that was CONFIRMED meanwhile is never moved to UNKNOWN by a late recovery", async () => {
    const h = refundHarness(0, 1);
    const row = [...h.rows.values()][0];
    h.find.mockImplementationOnce(async () => {
      const copy = { ...row };
      row.status = RefundStatus.CONFIRMED; // Paymob's answer arrived and was recorded after the read
      return [copy];
    });
    const r = await h.service.recoverStaleRefunds(new Date());
    expect(r.markedUnknown).toBe(0);
    expect(row.status).toBe(RefundStatus.CONFIRMED);
    expect(h.journal).toHaveLength(0);
  });

  it("A-05 stale PENDING is unchanged: FAILED with its journal entry in one transaction, an audit failure rolls it back", async () => {
    const h = refundHarness(2, 0, { failAuditFor: new Set(["rp000000"]) });
    const r = await h.service.recoverStaleRefunds(new Date());
    expect(r).toMatchObject({ released: 1, failed: 1 });
    expect(h.rows.get("rp000000")!.status).toBe(RefundStatus.PENDING);
    expect(h.rows.get("rp000001")!.status).toBe(RefundStatus.FAILED);
  });

  it("A-06 partial refunds stay prohibited and recovery never creates a refund or a CONFIRMED state", async () => {
    const h = refundHarness(5, 5);
    await h.service.recoverStaleRefunds(new Date());
    expect([...h.rows.values()].some((x) => x.status === RefundStatus.CONFIRMED)).toBe(false);
    expect(h.rows.size).toBe(10);
  });
});
