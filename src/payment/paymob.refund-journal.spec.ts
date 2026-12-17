/**
 * F-04: durable refund lifecycle (Refund rows PENDING -> PROCESSING -> CONFIRMED / FAILED / UNKNOWN)
 * plus the AuditLog refund journal, which is still written. Paymob is always mocked: no real refund.
 *
 * The fake database keeps state, rolls a transaction back when it throws, and enforces the same
 * unique rules as PostgreSQL (idempotencyKey; one active refund per order). The real database
 * constraints are tested in phase2c.migrations.e2e.spec.ts.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { OrderStatus, RefundStatus } from "../generated/prisma/client";
import { BadGatewayException, ServiceUnavailableException } from "@nestjs/common";
import {
  PAYMOB_RECONCILE_FETCH_TIMEOUT_MS,
  PaymobService,
  REFUND_HTTP_TIMEOUT_MS,
  REFUND_JOURNAL,
  REFUND_STALE_PENDING_MS,
  REFUND_STALE_PROCESSING_MS,
  paymentRefundedEventId,
} from "./paymob.service";
import { makeLeaseStoreFake } from "./testing/reconcile-lease.fake.testing";

// P2-A-003: only IN-FLIGHT refunds are unique per order now (Refund_one_inflight_per_order); CONFIRMED ones add up.
const ACTIVE: string[] = [RefundStatus.PENDING, RefundStatus.PROCESSING, RefundStatus.UNKNOWN];
const paid = (id: string) => ({
  id,
  orderNumber: `RIV-${id}`,
  status: OrderStatus.PAID,
  paymentStatus: "PAID",
  paymentMethod: "ONLINE",
  totalAmount: "150.00",
  paymobTransactionId: `tx-${id}`,
});

function matches(value: unknown, cond: any): boolean {
  if (cond === undefined) return true;
  if (cond && typeof cond === "object" && !(cond instanceof Date)) {
    if ("in" in cond) return cond.in.includes(value);
    if ("not" in cond) return value !== cond.not;
    if ("lt" in cond) return value instanceof Date && value.getTime() < cond.lt.getTime();
  }
  return value === cond;
}
const where = (row: any, w: any) => Object.entries(w ?? {}).every(([k, c]) => matches(row[k], c));
const p2002 = () => Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

function build(orderIds = ["o1"], opts: { withEvents?: boolean } = {}) {
  let state = {
    orders: Object.fromEntries(orderIds.map((id) => [id, paid(id)])) as Record<string, any>,
    refunds: [] as any[],
    journal: [] as any[],
  };
  let clock = 1_000_000;
  let seq = 0;
  const tick = () => new Date(++clock);

  const order = {
    findUnique: jest.fn(async ({ where: w }: any) => (state.orders[w.id] ? { ...state.orders[w.id] } : null)),
    findUniqueOrThrow: jest.fn(async ({ where: w }: any) => ({ ...state.orders[w.id] })),
    findMany: jest.fn(async ({ where: w }: any) =>
      Object.values(state.orders)
        .filter((o) => where(o, { ...w, id: w.id }))
        .map((o) => ({ id: o.id, orderNumber: o.orderNumber })),
    ),
    updateMany: jest.fn(async ({ where: w, data }: any) => {
      const o = state.orders[w.id];
      if (!o || !where(o, w)) return { count: 0 };
      Object.assign(o, data);
      return { count: 1 };
    }),
  };
  const refund = {
    create: jest.fn(async ({ data }: any) => {
      if (state.refunds.some((r) => r.idempotencyKey === data.idempotencyKey)) throw p2002();
      if (state.refunds.some((r) => r.orderId === data.orderId && ACTIVE.includes(r.status))) throw p2002();
      const now = tick();
      const row = {
        id: `rf-${++seq}`,
        status: RefundStatus.PENDING,
        paymobRefundId: null,
        failureReason: null,
        processingAt: null,
        completedAt: null,
        requestedById: null,
        createdAt: now,
        updatedAt: now,
        ...data,
      };
      state.refunds.push(row);
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where: w, data }: any) => {
      const rows = state.refunds.filter((r) => where(r, w));
      if (
        data.paymobRefundId &&
        state.refunds.some((r) => r.paymobRefundId === data.paymobRefundId && !rows.includes(r))
      )
        throw p2002();
      rows.forEach((r) => Object.assign(r, data, { updatedAt: tick() }));
      return { count: rows.length };
    }),
    findUnique: jest.fn(async ({ where: w }: any) => {
      const r = state.refunds.find((x) => where(x, w));
      return r ? { ...r } : null;
    }),
    findFirst: jest.fn(async ({ where: w }: any) => {
      const r = state.refunds.find((x) => where(x, w));
      return r ? { ...r } : null;
    }),
    findMany: jest.fn(async ({ where: w, include }: any) =>
      state.refunds
        .filter((r) => where(r, w))
        .map((r) => ({
          ...r,
          ...(include?.order ? { order: { id: r.orderId, orderNumber: state.orders[r.orderId].orderNumber } } : {}),
        })),
    ),
  };
  const auditLog = {
    create: jest.fn(async ({ data }: any) => {
      const e = { id: `al-${++seq}`, ...data, createdAt: tick() };
      state.journal.push(e);
      return e;
    }),
    findMany: jest.fn(async ({ where: w }: any) =>
      state.journal
        .filter((e) => w.action.in.includes(e.action))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    ),
  };
  const txCalls: string[][] = [];
  const prisma: any = {
    order,
    refund,
    auditLog,
    reconciliationLeaseStore: makeLeaseStoreFake(),
    $transaction: jest.fn(async (fn: any) => {
      // Rollback undoes only this transaction's own writes (like a database), so concurrent
      // transactions do not erase each other.
      const undo: Array<() => void> = [];
      const seen: string[] = [];
      txCalls.push(seen);
      const txModels = {
        orderItem: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
        productVariant: { update: async () => ({}) },
        order: {
          ...order,
          updateMany: async (a: any) => {
            seen.push("order.updateMany");
            const o = state.orders[a.where.id];
            const before = o ? { ...o } : undefined;
            const res = await order.updateMany(a);
            if (res.count && before)
              undo.push(() => {
                state.orders[a.where.id] = before;
              });
            return res;
          },
        },
        refund: {
          ...refund,
          create: async (a: any) => {
            seen.push("refund.create");
            const row = await refund.create(a);
            undo.push(() => {
              state.refunds = state.refunds.filter((r) => r.id !== row.id);
            });
            return row;
          },
          updateMany: async (a: any) => {
            seen.push("refund.updateMany");
            const before = state.refunds.map((r) => ({ ...r }));
            const res = await refund.updateMany(a);
            if (res.count)
              undo.push(() => {
                state.refunds = before;
              });
            return res;
          },
        },
        auditLog: {
          ...auditLog,
          create: async (a: any) => {
            seen.push("auditLog.create");
            const e = await auditLog.create(a);
            undo.push(() => {
              state.journal = state.journal.filter((x) => x.id !== e.id);
            });
            return e;
          },
        },
      };
      try {
        return await fn({ ...txModels, __undo: undo });
      } catch (e) {
        for (const u of undo.reverse()) u();
        throw e;
      }
    }),
  };
  // Outbox: rows written through the transaction client; primary key on the event id; a write
  // made inside a transaction that fails is undone with it.
  const outbox: Array<{ id: string; type: string; data: any }> = [];
  const agentEvents = {
    failNext: false,
    enqueue: jest.fn(async (client: any, type: string, data: any, _source?: string, eventId?: string) => {
      if (agentEvents.failNext) {
        agentEvents.failNext = false;
        throw new Error("outbox unavailable");
      }
      const id = eventId ?? `evt_${outbox.length + 1}`;
      if (outbox.some((e) => e.id === id)) throw p2002();
      outbox.push({ id, type, data });
      client.__undo?.push(() =>
        outbox.splice(
          outbox.findIndex((e) => e.id === id),
          1,
        ),
      );
      return id;
    }),
    enqueueSafe: jest.fn(async (type: string, data: any, _source?: string, eventId?: string) => {
      const id = eventId ?? `evt_${outbox.length + 1}`;
      if (outbox.some((e) => e.id === id)) return null;
      outbox.push({ id, type, data });
      return id;
    }),
    enqueueInTx: jest.fn(),
    kick: jest.fn(async () => undefined),
  };
  const service = new PaymobService(
    prisma,
    {} as any,
    undefined,
    undefined,
    opts.withEvents ? (agentEvents as any) : undefined,
  );
  const actions = (id = "o1") => state.journal.filter((e) => e.entityId === id).map((e) => e.action);
  return {
    service,
    prisma,
    txCalls,
    outbox,
    agentEvents,
    actions,
    get orders() {
      return state.orders;
    },
    get refunds() {
      return state.refunds;
    },
    get journal() {
      return state.journal;
    },
  };
}

/** Resolution inputs as the admin sends them (Phase 4B rules: note, reference, verification). */
const confirmIt = (paymobReference: string) => ({
  outcome: "CONFIRMED" as const,
  note: "Seen as refunded in Paymob",
  paymobReference,
  confirmVerified: true,
});
const failIt = () => ({ outcome: "FAILED" as const, note: "Not in Paymob refunds list", confirmVerified: true });

const okFetch = (id: number | string = 55) =>
  jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id }) }) as any;

beforeEach(() => {
  process.env.PAYMOB_API_KEY = "test-key";
});

describe("F-04 refund lifecycle", () => {
  it("F04-01 claim, PENDING row and journal entry are written in one transaction; PROCESSING is committed before Paymob is called", async () => {
    const w = build();
    let stateAtCall: string | undefined;
    global.fetch = jest.fn(async () => {
      stateAtCall = w.refunds[0].status;
      return { ok: true, json: async () => ({ id: 55 }) };
    }) as any;
    await w.service.refundTransaction("o1", undefined, { actorUserId: "admin-1" });
    expect(w.txCalls[0]).toEqual(["order.updateMany", "refund.create", "auditLog.create"]);
    expect(stateAtCall).toBe(RefundStatus.PROCESSING);
    expect(w.refunds[0]).toMatchObject({ requestedById: "admin-1", amountCents: 15000, paymobTransactionId: "tx-o1" });
  });

  it("F04-02 confirmed: row CONFIRMED with the Paymob refund id, journal claimed -> confirmed, nothing reported", async () => {
    const w = build();
    global.fetch = okFetch(777);
    const res = await w.service.refundTransaction("o1");
    expect(res).toMatchObject({
      success: true,
      status: RefundStatus.CONFIRMED,
      refundedAmount: 150,
      refundId: w.refunds[0].id,
    });
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.CONFIRMED, paymobRefundId: "777" });
    expect(w.refunds[0].completedAt).toBeInstanceOf(Date);
    expect(w.actions()).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.confirmed]);
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.REFUNDED, paymentStatus: "REFUNDED" });
    await expect(w.service.findUnconfirmedRefunds()).resolves.toEqual([]);
  });

  it("F04-03 Paymob refuses (4xx): FAILED, order PAID again, journal released; a retry is a second attempt row", async () => {
    const w = build();
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400, text: async () => "no" }) as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow("Failed to process refund with Paymob");
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.FAILED, failureReason: "Paymob HTTP 400" });
    expect(w.orders.o1.status).toBe(OrderStatus.PAID);
    expect(w.actions()).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.released]);
    await expect(w.service.findUnconfirmedRefunds()).resolves.toEqual([]);

    global.fetch = okFetch(9);
    await w.service.refundTransaction("o1");
    expect(w.refunds.map((r) => r.status)).toEqual([RefundStatus.FAILED, RefundStatus.CONFIRMED]);
  });

  it("F04-04 network error: UNKNOWN, the order is NOT marked refunded (stays PAID), reported for a check in Paymob", async () => {
    const w = build();
    global.fetch = jest.fn().mockRejectedValue(new Error("socket hang up")) as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow(/Check the Paymob dashboard/);
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.UNKNOWN, failureReason: "socket hang up" });
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
    expect(w.actions()).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.unconfirmed]);
    await expect(w.service.findUnconfirmedRefunds()).resolves.toEqual([
      expect.objectContaining({
        orderId: "o1",
        orderNumber: "RIV-o1",
        lastEntry: REFUND_JOURNAL.unconfirmed,
        status: RefundStatus.UNKNOWN,
      }),
    ]);
  });

  it("F04-04b a Paymob 5xx does not prove no money moved: UNKNOWN, order not marked refunded", async () => {
    const w = build();
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502, text: async () => "bad gateway" }) as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow(/Check the Paymob dashboard/);
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
  });

  it("F04-04c the Paymob call has a timeout; a timeout is an UNKNOWN outcome", async () => {
    const w = build();
    global.fetch = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
      ) as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow(/Check the Paymob dashboard/);
    const init = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(REFUND_HTTP_TIMEOUT_MS).toBe(30_000);
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
  });

  it("F04-05 crash during the Paymob call: PROCESSING is reported, and recovery marks it UNKNOWN after the stale window", async () => {
    const w = build();
    global.fetch = jest.fn(() => new Promise(() => undefined)) as any; // process stops while waiting
    void w.service.refundTransaction("o1");
    await new Promise((r) => setImmediate(r));
    expect(w.refunds[0].status).toBe(RefundStatus.PROCESSING);
    await expect(w.service.findUnconfirmedRefunds()).resolves.toEqual([
      expect.objectContaining({ orderId: "o1", lastEntry: REFUND_JOURNAL.claimed, status: RefundStatus.PROCESSING }),
    ]);
    // not yet stale
    await expect(w.service.recoverStaleRefunds(new Date())).resolves.toEqual({
      released: 0,
      markedUnknown: 0,
      failed: 0,
      hasMore: false,
    });
    const later = new Date(w.refunds[0].processingAt.getTime() + REFUND_STALE_PROCESSING_MS + 1);
    await expect(w.service.recoverStaleRefunds(later)).resolves.toEqual({
      released: 0,
      markedUnknown: 1,
      failed: 0,
      hasMore: false,
    });
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
    expect(w.actions()).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.unconfirmed]);
  });

  it("F04-05b crash before the call (row still PENDING): recovery marks it FAILED, the order stays PAID, Paymob never called", async () => {
    const w = build();
    global.fetch = jest.fn() as any;
    // the claim committed, then the process stopped before PROCESSING
    w.prisma.refund.updateMany.mockImplementationOnce(async () => {
      throw new Error("process killed");
    });
    await expect(w.service.refundTransaction("o1")).rejects.toThrow("process killed");
    expect(w.refunds[0].status).toBe(RefundStatus.PENDING);
    expect(global.fetch).not.toHaveBeenCalled();
    const later = new Date(w.refunds[0].createdAt.getTime() + REFUND_STALE_PENDING_MS + 1);
    await expect(w.service.recoverStaleRefunds(later)).resolves.toEqual({
      released: 1,
      markedUnknown: 0,
      failed: 0,
      hasMore: false,
    });
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.FAILED });
    expect(w.orders.o1.status).toBe(OrderStatus.PAID);
    expect(w.actions()).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.released]);
  });

  it("F04-06 an already refunded order: no row, no journal entry, no Paymob call", async () => {
    const w = build();
    w.orders.o1.status = OrderStatus.REFUNDED;
    w.orders.o1.paymentStatus = "REFUNDED";
    global.fetch = jest.fn() as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow("Order has already been refunded");
    expect(w.journal).toEqual([]);
    expect(w.refunds).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("F04-07 journal-only refunds (before the Refund table) are still reported; a PAID order is not", async () => {
    const w = build(["o1", "o2"]);
    w.journal.push({ action: REFUND_JOURNAL.claimed, entityType: "Order", entityId: "o1", createdAt: new Date(1) });
    w.orders.o1.status = OrderStatus.REFUNDED;
    w.journal.push({ action: REFUND_JOURNAL.claimed, entityType: "Order", entityId: "o2", createdAt: new Date(2) });
    await expect(w.service.findUnconfirmedRefunds()).resolves.toEqual([
      expect.objectContaining({ orderId: "o1", lastEntry: REFUND_JOURNAL.claimed }),
    ]);
  });

  it("F04-08 the same Idempotency-Key after success returns the stored result and never calls Paymob again", async () => {
    const w = build();
    global.fetch = okFetch();
    await w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0001" });
    const again = await w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0001" });
    expect(again).toMatchObject({ success: true, replayed: true, status: RefundStatus.CONFIRMED, refundedAmount: 150 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(w.refunds).toHaveLength(1);
    expect(w.refunds[0].idempotencyKey).toBe("client:refund-key-0001");
  });

  it("F04-09 the same key sent twice at once: one Paymob call", async () => {
    const w = build();
    global.fetch = okFetch();
    const results = await Promise.allSettled([
      w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0002" }),
      w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0002" }),
    ]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(w.refunds).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/still being processed/);
  });

  it("F04-10 a key reused for another order or amount is refused without calling Paymob", async () => {
    const w = build(["o1", "o2"]);
    global.fetch = okFetch();
    await w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0003" });
    await expect(w.service.refundTransaction("o2", undefined, { idempotencyKey: "refund-key-0003" })).rejects.toThrow(
      /different refund/,
    );
    await expect(w.service.refundTransaction("o1", 10, { idempotencyKey: "refund-key-0003" })).rejects.toThrow(
      /different refund/,
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(w.orders.o2.status).toBe(OrderStatus.PAID);
  });

  it("F04-11 replaying a FAILED attempt asks for a new key; replaying an UNKNOWN one says check Paymob", async () => {
    const w = build(["o1", "o2"]);
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400, text: async () => "no" }) as any;
    await expect(w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0004" })).rejects.toThrow();
    await expect(w.service.refundTransaction("o1", undefined, { idempotencyKey: "refund-key-0004" })).rejects.toThrow(
      /new Idempotency-Key/,
    );
    global.fetch = jest.fn().mockRejectedValue(new Error("reset")) as any;
    await expect(w.service.refundTransaction("o2", undefined, { idempotencyKey: "refund-key-0005" })).rejects.toThrow();
    await expect(w.service.refundTransaction("o2", undefined, { idempotencyKey: "refund-key-0005" })).rejects.toThrow(
      /Check the Paymob dashboard and resolve/,
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("F04-12 two admins with different keys at once: one claim, one Paymob call", async () => {
    const w = build();
    global.fetch = okFetch();
    const results = await Promise.allSettled([
      w.service.refundTransaction("o1", undefined, { idempotencyKey: "admin-a-key-1" }),
      w.service.refundTransaction("o1", undefined, { idempotencyKey: "admin-b-key-1" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(w.refunds).toHaveLength(1);
  });

  it("F04-12b the database rule 'one active refund per order' rolls the claim back", async () => {
    const w = build();
    // an active refund exists although the order looks PAID (e.g. data repaired by hand)
    w.refunds.push({
      id: "rf-x",
      orderId: "o1",
      status: RefundStatus.UNKNOWN,
      idempotencyKey: "auto:x",
      createdAt: new Date(1),
      updatedAt: new Date(1),
    });
    global.fetch = jest.fn() as any;
    await expect(w.service.refundTransaction("o1")).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    expect(w.orders.o1.status).toBe(OrderStatus.PAID); // claim rolled back
    expect(w.journal).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("F04-13 amount validation: only whole piasters, more than 0, not more than the total", async () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 10.005, 150.01]) {
      const w = build();
      global.fetch = jest.fn() as any;
      await expect(w.service.refundTransaction("o1", bad)).rejects.toThrow(/Refund amount/);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(w.refunds).toEqual([]);
      expect(w.orders.o1.status).toBe(OrderStatus.PAID);
    }
    // F-01: the full amount is the only accepted amount (a partial one is refused, see the F01 tests)
    const w = build();
    global.fetch = okFetch();
    await w.service.refundTransaction("o1", 150);
    expect(JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body)).toEqual({
      transaction_id: "tx-o1",
      amount_cents: 15000,
    });
    expect(w.refunds[0].amountCents).toBe(15000);
  });

  describe("F-01 partial refunds are refused by the backend", () => {
    const PARTIAL = { response: { code: "REFUND_PARTIAL_NOT_SUPPORTED" }, status: 400 };

    it("F01-1 the full amount is accepted, written out or left out", async () => {
      for (const amount of [undefined, 150, 150.0]) {
        const w = build();
        global.fetch = okFetch();
        const res = await w.service.refundTransaction("o1", amount);
        expect(res).toMatchObject({ success: true, status: RefundStatus.CONFIRMED, refundedAmount: 150 });
        expect(w.refunds[0].amountCents).toBe(15000);
        expect(w.orders.o1.status).toBe(OrderStatus.REFUNDED);
      }
    });

    it("F01-2 any amount below the total is refused with a stable code, before any row, journal entry or Paymob call", async () => {
      for (const amount of [0.01, 10, 50.25, 149.99]) {
        const w = build();
        global.fetch = jest.fn() as any;
        await expect(w.service.refundTransaction("o1", amount)).rejects.toMatchObject(PARTIAL);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(w.refunds).toEqual([]);
        expect(w.journal).toEqual([]);
        expect(w.orders.o1.status).toBe(OrderStatus.PAID); // never REFUNDED without a confirmed refund
      }
    });

    it("F01-3 an amount above the total, zero, negative or not a number keeps its own refusal (not the partial code)", async () => {
      for (const bad of [150.01, 1_000_000, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 10.005]) {
        const w = build();
        global.fetch = jest.fn() as any;
        const err = await w.service.refundTransaction("o1", bad).then(
          () => null,
          (e) => e,
        );
        expect(err).toBeTruthy();
        expect(err.response?.code).not.toBe("REFUND_PARTIAL_NOT_SUPPORTED");
        expect(String(err.message)).toMatch(/Refund amount/);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(w.refunds).toEqual([]);
      }
    });

    it("F01-4 a refused partial amount does not use up the key: the same key can still refund the full amount", async () => {
      const w = build();
      global.fetch = okFetch();
      await expect(w.service.refundTransaction("o1", 20, { idempotencyKey: "partial-key-0001" })).rejects.toMatchObject(
        PARTIAL,
      );
      await expect(
        w.service.refundTransaction("o1", 150, { idempotencyKey: "partial-key-0001" }),
      ).resolves.toMatchObject({ status: RefundStatus.CONFIRMED });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("F01-5 a partial and a full request at the same time: only the full one reaches Paymob", async () => {
      const w = build();
      global.fetch = okFetch();
      const results = await Promise.allSettled([
        w.service.refundTransaction("o1", 40, { idempotencyKey: "race-partial-01" }),
        w.service.refundTransaction("o1", undefined, { idempotencyKey: "race-full-0001" }),
        w.service.refundTransaction("o1", 150, { idempotencyKey: "race-full-0002" }),
      ]);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(w.refunds).toHaveLength(1);
      expect(w.refunds[0].amountCents).toBe(15000);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((results[0] as PromiseRejectedResult).reason.response.code).toBe("REFUND_PARTIAL_NOT_SUPPORTED");
    });

    it("F01-6 an order already refunded stays refused (a confirmed refund is never repeated)", async () => {
      const w = build();
      global.fetch = okFetch();
      await w.service.refundTransaction("o1");
      global.fetch = jest.fn() as any;
      for (const amount of [undefined, 150, 20]) {
        await expect(w.service.refundTransaction("o1", amount)).rejects.toMatchObject({
          response: { code: "REFUND_ALREADY_REFUNDED" },
        });
      }
      expect(global.fetch).not.toHaveBeenCalled();
      expect(w.refunds).toHaveLength(1);
    });

    it("F01-7 an unresolved (UNKNOWN) refund blocks a new full refund, and a partial one is still refused", async () => {
      const w = build();
      w.refunds.push({
        id: "rf-u",
        orderId: "o1",
        status: RefundStatus.UNKNOWN,
        idempotencyKey: "auto:u",
        amountCents: 15000,
        createdAt: new Date(1),
        updatedAt: new Date(1),
      });
      global.fetch = jest.fn() as any;
      await expect(w.service.refundTransaction("o1")).rejects.toMatchObject({
        response: { code: "REFUND_OUTCOME_UNKNOWN" },
      });
      await expect(w.service.refundTransaction("o1", 20)).rejects.toMatchObject(PARTIAL);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(w.refunds).toHaveLength(1);
    });

    it("F01-8 every route that can start a refund goes through this one method, and only it writes Refund rows", () => {
      const walk = (dir: string): string[] =>
        readdirSync(dir).flatMap((n: string) => {
          const f = join(dir, n);
          return statSync(f).isDirectory() ? walk(f) : /\.ts$/.test(n) && !/\.spec\.ts$/.test(n) ? [f] : [];
        });
      const src = walk(join(__dirname, "..")).filter((f: string) => !f.includes("/generated/"));
      const creators = src.filter((f) => /\brefund\.create\(/.test(readFileSync(f, "utf8")));
      expect(creators.map((f: string) => f.split("/").pop())).toEqual(["paymob.service.ts"]);
      const callers = src
        .filter((f) => /refundTransaction\(/.test(readFileSync(f, "utf8")))
        .map((f: string) => f.split("/").pop())
        .sort();
      expect(callers).toEqual(["admin-orders.controller.ts", "payment.controller.ts", "paymob.service.ts"]);
    });
  });

  it("F04-14 an admin resolves an UNKNOWN refund after checking Paymob (CONFIRMED marks it refunded; FAILED leaves it PAID)", async () => {
    const w = build(["o1", "o2"]);
    global.fetch = jest.fn().mockRejectedValue(new Error("reset")) as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow();
    await expect(w.service.refundTransaction("o2")).rejects.toThrow();
    const [r1, r2] = w.refunds;

    await expect(w.service.resolveUnknownRefund(r1.id, confirmIt("PMB-1"), "admin-1", "o1")).resolves.toMatchObject({
      status: "CONFIRMED",
    });
    expect(w.refunds[0].status).toBe(RefundStatus.CONFIRMED);
    expect(w.orders.o1.status).toBe(OrderStatus.REFUNDED);

    await w.service.resolveUnknownRefund(r2.id, failIt(), "admin-1", "o2");
    expect(w.refunds[1].status).toBe(RefundStatus.FAILED);
    expect(w.orders.o2.status).toBe(OrderStatus.PAID);
    expect(w.journal.filter((e) => e.changes?.manual)).toHaveLength(2);
    await expect(w.service.findUnconfirmedRefunds()).resolves.toEqual([]);

    await expect(w.service.resolveUnknownRefund(r1.id, failIt(), "admin-1")).rejects.toThrow(
      /Only refunds with an unknown outcome/,
    );
    await expect(w.service.resolveUnknownRefund(r1.id, failIt(), "admin-1", "o2")).rejects.toThrow("Refund not found");
    await expect(w.service.resolveUnknownRefund("nope", failIt())).rejects.toThrow("Refund not found");
  });

  it("F04-15 invalid Idempotency-Key values are refused before anything changes", async () => {
    const w = build();
    global.fetch = jest.fn() as any;
    for (const key of ["short", "has space key", "x".repeat(129), "legacy:abcdefgh", "auto:abcdefgh"]) {
      await expect(w.service.refundTransaction("o1", undefined, { idempotencyKey: key })).rejects.toThrow(
        /Idempotency-Key/,
      );
    }
    expect(w.refunds).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("F04-16 Paymob accepted but the result cannot be recorded: UNKNOWN, the order is not marked refunded", async () => {
    const w = build();
    global.fetch = okFetch(42);
    const real = w.prisma.refund.updateMany.getMockImplementation();
    w.prisma.refund.updateMany.mockImplementation(async (args: any) => {
      if (args.data.status === RefundStatus.CONFIRMED)
        throw Object.assign(new Error("Unique constraint failed on paymobRefundId"), { code: "P2002" });
      return real(args);
    });
    await expect(w.service.refundTransaction("o1")).rejects.toThrow(/Check the Paymob dashboard/);
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
    expect(w.refunds[0].failureReason).toMatch(/Paymob accepted the refund \(id 42\) but it could not be recorded/);
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
    expect(w.actions()).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.unconfirmed]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("F04-17 a retry with the same key that arrives after the claim gets the stored outcome, not 'already refunded'", async () => {
    const w = build();
    global.fetch = okFetch();
    await w.service.refundTransaction("o1", undefined, { idempotencyKey: "late-retry-key" });
    // the retry's first key lookup misses (it ran before the first request committed)
    w.prisma.refund.findUnique.mockImplementationOnce(async () => null);
    await expect(
      w.service.refundTransaction("o1", undefined, { idempotencyKey: "late-retry-key" }),
    ).resolves.toMatchObject({ replayed: true });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("F04-18 every refund outcome carries a machine-readable code (ADM-01: the admin never guesses from text)", async () => {
    const codeOf = async (p: Promise<unknown>) => {
      try {
        await p;
        return "resolved";
      } catch (e: any) {
        return e.getResponse?.().code;
      }
    };
    let w = build();
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400, text: async () => "no" }) as any;
    expect(await codeOf(w.service.refundTransaction("o1"))).toBe("REFUND_FAILED");
    w = build();
    global.fetch = jest.fn().mockRejectedValue(new Error("reset")) as any;
    expect(await codeOf(w.service.refundTransaction("o1", undefined, { idempotencyKey: "code-key-01" }))).toBe(
      "REFUND_OUTCOME_UNKNOWN",
    );
    expect(await codeOf(w.service.refundTransaction("o1", undefined, { idempotencyKey: "code-key-01" }))).toBe(
      "REFUND_OUTCOME_UNKNOWN",
    );
    expect(await codeOf(w.service.refundTransaction("o1"))).toBe("REFUND_OUTCOME_UNKNOWN"); // the unknown refund blocks a new one;
    w = build();
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, text: async () => "down" }) as any;
    expect(await codeOf(w.service.refundTransaction("o1"))).toBe("REFUND_OUTCOME_UNKNOWN");
    w = build(["o1", "o2"]);
    global.fetch = okFetch();
    await w.service.refundTransaction("o1", undefined, { idempotencyKey: "code-key-02" });
    expect(await codeOf(w.service.refundTransaction("o2", undefined, { idempotencyKey: "code-key-02" }))).toBe(
      "REFUND_KEY_REUSED",
    );
    // a pending row replayed by key
    w = build();
    global.fetch = jest.fn(() => new Promise(() => undefined)) as any;
    void w.service.refundTransaction("o1", undefined, { idempotencyKey: "code-key-03" });
    await new Promise((r) => setImmediate(r));
    expect(await codeOf(w.service.refundTransaction("o1", undefined, { idempotencyKey: "code-key-03" }))).toBe(
      "REFUND_IN_PROGRESS",
    );
  });

  it("F04-19 BL-01: an UNKNOWN refund blocks a new refund until resolved; after FAILED a new refund works", async () => {
    const w = build();
    global.fetch = jest.fn().mockRejectedValue(new Error("reset")) as any;
    await expect(w.service.refundTransaction("o1")).rejects.toThrow();
    global.fetch = okFetch(77);
    await expect(w.service.refundTransaction("o1")).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
    await w.service.resolveUnknownRefund(w.refunds[0].id, failIt(), "admin-1");
    await expect(w.service.refundTransaction("o1")).resolves.toMatchObject({ status: RefundStatus.CONFIRMED });
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.REFUNDED, paymentStatus: "REFUNDED" });
    expect(w.refunds.map((r) => r.status)).toEqual([RefundStatus.FAILED, RefundStatus.CONFIRMED]);
  });

  it("F04-20 legacy rows (order set REFUNDED by the Phase 2A claim): FAILED puts the order back to PAID, CONFIRMED keeps it", async () => {
    const w = build(["o1", "o2"]);
    for (const id of ["o1", "o2"]) {
      Object.assign(w.orders[id], { status: OrderStatus.REFUNDED, paymentStatus: "REFUNDED" });
      w.refunds.push({
        id: `legacy_${id}`,
        orderId: id,
        status: RefundStatus.UNKNOWN,
        idempotencyKey: `legacy:${id}`,
        amountCents: 15000,
        createdAt: new Date(1),
        updatedAt: new Date(1),
      });
    }
    await w.service.resolveUnknownRefund("legacy_o1", failIt(), "admin-1");
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
    await w.service.resolveUnknownRefund("legacy_o2", confirmIt("PMB-L2"), "admin-1");
    expect(w.orders.o2).toMatchObject({ status: OrderStatus.REFUNDED, paymentStatus: "REFUNDED" });
  });
});

describe("Phase 4B: resolving an UNKNOWN refund", () => {
  /** An order whose refund ended UNKNOWN (Paymob did not answer). */
  async function unknownRefund(orderIds = ["o1"]) {
    const w = build(orderIds, { withEvents: true });
    global.fetch = jest.fn().mockRejectedValue(new Error("socket hang up")) as any;
    for (const id of orderIds) await expect(w.service.refundTransaction(id)).rejects.toThrow();
    global.fetch = jest.fn() as any; // nothing below may call Paymob
    return w;
  }
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "resolved";
    } catch (e: any) {
      return e.getResponse?.().code ?? e.message;
    }
  };

  it("R4B-01 CONFIRMED needs a Paymob reference, a note and the verification; nothing changes otherwise", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    expect(
      await codeOf(
        w.service.resolveUnknownRefund(
          id,
          { outcome: "CONFIRMED", note: "seen it", confirmVerified: true },
          "a1",
          "o1",
        ),
      ),
    ).toBe("REFUND_RESOLUTION_REFERENCE_REQUIRED");
    expect(
      await codeOf(
        w.service.resolveUnknownRefund(
          id,
          { outcome: "CONFIRMED", note: "   ", paymobReference: "PMB-1", confirmVerified: true },
          "a1",
          "o1",
        ),
      ),
    ).toBe("REFUND_RESOLUTION_NOTE_REQUIRED");
    expect(
      await codeOf(w.service.resolveUnknownRefund(id, { ...confirmIt("PMB-1"), confirmVerified: false }, "a1", "o1")),
    ).toBe("REFUND_RESOLUTION_UNVERIFIED");
    expect(await codeOf(w.service.resolveUnknownRefund(id, confirmIt("bad ref!"), "a1", "o1"))).toBe(
      "REFUND_RESOLUTION_REFERENCE_REQUIRED",
    );
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
    expect(w.outbox).toEqual([]);
  });

  it("R4B-02 FAILED needs a note and refuses a Paymob reference (that would mean the refund happened)", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    expect(await codeOf(w.service.resolveUnknownRefund(id, { ...failIt(), note: "no" }, "a1", "o1"))).toBe(
      "REFUND_RESOLUTION_NOTE_REQUIRED",
    );
    expect(
      await codeOf(w.service.resolveUnknownRefund(id, { ...failIt(), paymobReference: "PMB-9" }, "a1", "o1")),
    ).toBe("REFUND_RESOLUTION_REFERENCE_CONFLICT");
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
  });

  it("R4B-03 CONFIRMED: order and refund updated, decision journalled, payment.refunded written once in the same transaction", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    const res = await w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "admin-9", "o1");
    expect(res).toMatchObject({ refundId: id, orderId: "o1", status: "CONFIRMED" });
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.CONFIRMED, paymobRefundId: "PMB-77" });
    expect(w.orders.o1).toMatchObject({
      status: OrderStatus.REFUNDED,
      paymentStatus: "REFUNDED",
      updatedById: "admin-9",
    });
    const decision = w.journal.find((e) => e.changes?.manual);
    expect(decision).toMatchObject({
      action: REFUND_JOURNAL.confirmed,
      userId: "admin-9",
      changes: expect.objectContaining({
        refundId: id,
        outcome: "CONFIRMED",
        note: "Seen as refunded in Paymob",
        paymobReference: "PMB-77",
        verifiedInPaymob: true,
        resolvedBy: "admin-9",
      }),
    });
    const refunded = w.outbox.filter((e) => e.type === "payment.refunded");
    expect(refunded).toHaveLength(1);
    expect(refunded[0]).toMatchObject({
      id: paymentRefundedEventId(id),
      data: expect.objectContaining({
        refund_id: "paymob_refund_PMB-77",
        amount_piasters: 15000,
        reason_code: "admin_refund",
      }),
    });
    expect(w.outbox.filter((e) => e.type === "order.status_changed")).toHaveLength(1);
    // written through the transaction client, not after the commit
    expect(w.agentEvents.enqueue.mock.calls.every((c: any[]) => Array.isArray(c[0].__undo))).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("R4B-04 the same decision sent again is a replay: no second journal entry, no second event", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    await w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1");
    const journalLen = w.journal.length;
    await expect(w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1")).resolves.toMatchObject({
      status: "CONFIRMED",
      replayed: true,
    });
    expect(w.journal).toHaveLength(journalLen);
    expect(w.outbox.filter((e) => e.type === "payment.refunded")).toHaveLength(1);
  });

  it("R4B-05 a resolved refund cannot be resolved differently (FAILED never overwrites CONFIRMED)", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    await w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1");
    expect(await codeOf(w.service.resolveUnknownRefund(id, failIt(), "a2", "o1"))).toBe("REFUND_NOT_RESOLVABLE");
    expect(await codeOf(w.service.resolveUnknownRefund(id, confirmIt("PMB-OTHER"), "a2", "o1"))).toBe(
      "REFUND_NOT_RESOLVABLE",
    );
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.CONFIRMED, paymobRefundId: "PMB-77" });
    expect(w.orders.o1.status).toBe(OrderStatus.REFUNDED);
  });

  it("R4B-06 two admins resolve at once: one decision, one event", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    const results = await Promise.allSettled([
      w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1"),
      w.service.resolveUnknownRefund(id, failIt(), "a2", "o1"),
      w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a3", "o1"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled" && !(r.value as any).replayed)).toHaveLength(1);
    expect(w.journal.filter((e) => e.changes?.manual)).toHaveLength(1);
    expect(w.outbox.filter((e) => e.type === "payment.refunded").length).toBeLessThanOrEqual(1);
    const final = w.refunds[0].status;
    expect([RefundStatus.CONFIRMED, RefundStatus.FAILED]).toContain(final);
    expect(w.outbox.filter((e) => e.type === "payment.refunded")).toHaveLength(
      final === RefundStatus.CONFIRMED ? 1 : 0,
    );
  });

  it("R4B-07 if the event cannot be written, nothing is committed; a later retry confirms with exactly one event", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    w.agentEvents.failNext = true;
    await expect(w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1")).rejects.toThrow();
    expect(w.refunds[0]).toMatchObject({ status: RefundStatus.UNKNOWN, paymobRefundId: null });
    expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
    expect(w.journal.filter((e) => e.changes?.manual)).toHaveLength(0);
    expect(w.outbox).toEqual([]);
    await w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1");
    expect(w.outbox.filter((e) => e.type === "payment.refunded")).toHaveLength(1);
  });

  it("R4B-08 an outbox that already holds payment.refunded for this refund blocks a second confirmation", async () => {
    const w = await unknownRefund();
    const id = w.refunds[0].id;
    w.outbox.push({ id: paymentRefundedEventId(id), type: "payment.refunded", data: {} });
    expect(await codeOf(w.service.resolveUnknownRefund(id, confirmIt("PMB-77"), "a1", "o1"))).toBe(
      "REFUND_REFERENCE_IN_USE",
    );
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
    expect(w.outbox.filter((e) => e.type === "payment.refunded")).toHaveLength(1);
  });

  it("R4B-09 a Paymob reference already recorded for another refund is refused; nothing changes", async () => {
    const w = await unknownRefund(["o1", "o2"]);
    const [r1, r2] = w.refunds;
    await w.service.resolveUnknownRefund(r1.id, confirmIt("PMB-77"), "a1", "o1");
    expect(await codeOf(w.service.resolveUnknownRefund(r2.id, confirmIt("PMB-77"), "a1", "o2"))).toBe(
      "REFUND_REFERENCE_IN_USE",
    );
    expect(w.refunds[1].status).toBe(RefundStatus.UNKNOWN);
    expect(w.orders.o2.status).toBe(OrderStatus.PAID);
  });

  it("R4B-10 a refund of another order is not found; a refund that is not UNKNOWN cannot be resolved", async () => {
    const w = await unknownRefund(["o1", "o2"]);
    expect(await codeOf(w.service.resolveUnknownRefund(w.refunds[0].id, failIt(), "a1", "o2"))).toBe(
      "REFUND_NOT_FOUND",
    );
    w.refunds[1].status = RefundStatus.PROCESSING;
    expect(await codeOf(w.service.resolveUnknownRefund(w.refunds[1].id, failIt(), "a1", "o2"))).toBe(
      "REFUND_NOT_RESOLVABLE",
    );
  });

  it("R4B-11 FAILED: the order stays PAID and can be refunded again with a new attempt (one Paymob call)", async () => {
    const w = await unknownRefund();
    await w.service.resolveUnknownRefund(w.refunds[0].id, failIt(), "a1", "o1");
    expect(w.refunds[0].failureReason).toMatch(/^Resolved by admin: not refunded\. Not in Paymob/);
    expect(w.outbox.filter((e) => e.type === "payment.refunded")).toHaveLength(0);
    global.fetch = okFetch(5);
    await w.service.refundTransaction("o1", undefined, { idempotencyKey: "new-attempt-1" });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(w.refunds.map((r) => r.status)).toEqual([RefundStatus.FAILED, RefundStatus.CONFIRMED]);
  });

  it("R4B-12 the automatic confirmation uses the same per-refund event id (no second payment.refunded for one refund)", async () => {
    const w = build(["o1"], { withEvents: true });
    global.fetch = okFetch(5);
    await w.service.refundTransaction("o1");
    const id = w.refunds[0].id;
    // Phase 4B.1: written inside the confirmation transaction (enqueue on the tx client), not after it
    expect(w.agentEvents.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ __undo: expect.any(Array) }),
      "payment.refunded",
      expect.anything(),
      "paymob",
      paymentRefundedEventId(id),
    );
    expect(w.agentEvents.enqueueSafe).not.toHaveBeenCalled();
    expect(w.outbox.filter((e) => e.type === "payment.refunded")).toHaveLength(1);
  });

  it("R4B1-01 automatic confirmation: if the outbox write fails nothing is committed and the attempt is UNKNOWN (order stays PAID)", async () => {
    const w = build(["o1"], { withEvents: true });
    global.fetch = okFetch(5);
    w.agentEvents.failNext = true; // the first event of the confirmation transaction
    await expect(w.service.refundTransaction("o1")).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
    expect(w.refunds[0].paymobRefundId).toBeNull();
    expect(w.orders.o1.status).toBe(OrderStatus.PAID);
    expect(w.outbox).toEqual([]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

/**
 * Reconciliation: refund crash recovery is independent of the Paymob half (key, answers, timeouts), runs once per
 * call, and a GET that never answers is only a failed check. Paymob is always mocked; nothing is ever sent to it
 * but read-only transaction lookups.
 */
describe("reconcilePayments: refund recovery decoupled from Paymob, GET timeout", () => {
  const candidate = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    orderNumber: `RIV-${id}`,
    status: OrderStatus.PENDING,
    paymentStatus: "PENDING",
    paymentMethod: "ONLINE",
    totalAmount: "120.00",
    paymobTransactionId: `tx-${id}`,
    paymobIntentionId: null,
    customerName: "Jane",
    shippingPhone: "+20123456789",
    items: [],
    ...over,
  });
  /** Paymob says: still pending. Matches a PENDING order, so nothing is repaired and nothing is audited. */
  const pendingAnswer = (id: string) => ({
    ok: true,
    json: async () => ({ success: false, pending: true, amount_cents: 12000, currency: "EGP", special_reference: id }),
  });
  const staleRows = (w: ReturnType<typeof build>) => {
    w.refunds.push(
      {
        id: "rf-pending",
        orderId: "o1",
        status: RefundStatus.PENDING,
        idempotencyKey: "auto:p",
        amountCents: 15000,
        createdAt: new Date(1),
        updatedAt: new Date(1),
      },
      {
        id: "rf-processing",
        orderId: "o2",
        status: RefundStatus.PROCESSING,
        idempotencyKey: "auto:q",
        amountCents: 15000,
        createdAt: new Date(1),
        processingAt: new Date(1),
        updatedAt: new Date(1),
      },
    );
  };
  /** Candidate list for the Paymob half only (the unconfirmed-refund list also calls order.findMany). */
  const withCandidates = (w: ReturnType<typeof build>, rows: unknown[]) => {
    const original = w.prisma.order.findMany;
    w.prisma.order.findMany = jest.fn(async (args: any) => (args?.include?.items ? rows : original(args)));
  };
  const notifier = (w: ReturnType<typeof build>) => {
    const notify = jest.fn().mockResolvedValue(undefined);
    (w.service as any).notificationsService = { notifyPaymentCompleted: notify };
    return notify;
  };
  /** `recoveryTransactions`: transactions the refund recovery itself legitimately used (one per stale PENDING refund). */
  const noMoney = (w: ReturnType<typeof build>, notify: jest.Mock, recoveryTransactions = 0) => {
    expect(w.prisma.$transaction).toHaveBeenCalledTimes(recoveryTransactions); // no repair transaction, no ProcessedPaymobEvent
    expect(w.outbox).toEqual([]);
    expect(w.agentEvents.enqueueInTx).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled(); // no WhatsApp
  };
  const onlyReads = () => {
    for (const [url, init] of (global.fetch as jest.Mock).mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/accept\.paymob\.com\/api\/acceptance\/transactions\/tx-/);
      expect(String(url)).not.toMatch(/refund|void/);
      expect(init?.method ?? "GET").toBe("GET");
      expect(init?.body).toBeUndefined();
    }
  };
  const failureOf = async (p: Promise<unknown>) =>
    p.then(
      () => null as any,
      (e) => e,
    );

  // Safety net: a test that forgets to mock fetch fails loudly instead of reaching the network.
  const realFetch = global.fetch;
  beforeEach(() => {
    global.fetch = jest.fn(async () => {
      throw new Error("unexpected network call in a reconciliation test");
    }) as any;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    global.fetch = realFetch;
  });

  describe("fix 2: refund recovery does not depend on Paymob", () => {
    it("R-01 no API key: stale refunds are still recovered, Paymob is never contacted, and the failure says so", async () => {
      process.env.PAYMOB_API_KEY = "";
      const w = build(["o1", "o2"]);
      staleRows(w);
      global.fetch = jest.fn() as any;
      const err = await failureOf(w.service.reconcilePayments(2));
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.message).toBe("Paymob API key is not configured");
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse()).toMatchObject({
        statusCode: 503,
        phases: { paymob: "not_configured", refundRecovery: "ok" },
        complete: false,
        refundRecovery: { released: 1, markedUnknown: 1, failed: 0, hasMore: false },
      });
      expect(w.refunds.find((r) => r.id === "rf-pending")!.status).toBe(RefundStatus.FAILED);
      expect(w.refunds.find((r) => r.id === "rf-processing")!.status).toBe(RefundStatus.UNKNOWN);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(w.orders.o1.status).toBe(OrderStatus.PAID);
      expect(w.orders.o2.status).toBe(OrderStatus.PAID);
    });

    it("R-02 every Paymob lookup fails (the 502): refunds are recovered anyway and no order changes", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      const notify = notifier(w);
      withCandidates(w, [candidate("c1"), candidate("c2"), candidate("c3"), candidate("c4"), candidate("c5")]);
      global.fetch = jest.fn().mockRejectedValue(new Error("network down")) as any;
      const err = await failureOf(w.service.reconcilePayments(2));
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err.getStatus()).toBe(502);
      expect(err.message).toMatch(/5 out of 5 provider calls failed/);
      expect(err.getResponse()).toMatchObject({
        phases: { paymob: "failed", refundRecovery: "ok" },
        complete: false,
        refundRecovery: { released: 1, markedUnknown: 1, failed: 0, hasMore: false },
      });
      expect(w.refunds.map((r) => r.status).sort()).toEqual([RefundStatus.FAILED, RefundStatus.UNKNOWN]);
      noMoney(w, notify, 2); // the two recovery transactions: stale PENDING -> FAILED, stale PROCESSING -> UNKNOWN (each with its journal entry)
      expect(w.orders.o1.status).toBe(OrderStatus.PAID);
    });

    it("R-03 Paymob answers: the result is unchanged, and the recovery ran exactly once", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      withCandidates(w, [candidate("c1")]);
      const recover = jest.spyOn(w.service, "recoverStaleRefunds");
      global.fetch = jest.fn().mockResolvedValue(pendingAnswer("c1")) as any;
      const result = await w.service.reconcilePayments(2);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        checkedCount: 1,
        repairedCount: 0,
        manualReviewCount: 0,
        mismatchesCount: 0,
        failedChecks: 0,
        refundRecovery: { released: 1, markedUnknown: 1, failed: 0, hasMore: false },
        phases: { paymob: "ok", refundRecovery: "ok" },
        complete: true,
      });
      expect(Array.isArray(result.unconfirmedRefunds)).toBe(true);
      onlyReads();
    });

    it("R-04 a PENDING refund older than 5 minutes becomes FAILED (the order stays PAID, Paymob is not called for it)", async () => {
      const w = build(["o1"]);
      w.refunds.push({
        id: "rf-1",
        orderId: "o1",
        status: RefundStatus.PENDING,
        idempotencyKey: "auto:1",
        amountCents: 15000,
        createdAt: new Date(Date.now() - REFUND_STALE_PENDING_MS - 1000),
        updatedAt: new Date(),
      });
      global.fetch = jest.fn() as any;
      const result = await w.service.reconcilePayments(2);
      expect(result.refundRecovery).toEqual({ released: 1, markedUnknown: 0, failed: 0, hasMore: false });
      expect(w.refunds[0].status).toBe(RefundStatus.FAILED);
      expect(w.orders.o1.status).toBe(OrderStatus.PAID);
      expect(w.actions()).toEqual([REFUND_JOURNAL.released]);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("R-05 a PROCESSING refund older than 10 minutes becomes UNKNOWN, never CONFIRMED", async () => {
      const w = build(["o1"]);
      const old = new Date(Date.now() - REFUND_STALE_PROCESSING_MS - 1000);
      w.refunds.push({
        id: "rf-1",
        orderId: "o1",
        status: RefundStatus.PROCESSING,
        idempotencyKey: "auto:1",
        amountCents: 15000,
        createdAt: old,
        processingAt: old,
        updatedAt: old,
      });
      const result = await w.service.reconcilePayments(2);
      expect(result.refundRecovery).toEqual({ released: 0, markedUnknown: 1, failed: 0, hasMore: false });
      expect(w.refunds[0].status).toBe(RefundStatus.UNKNOWN);
      expect(w.orders.o1).toMatchObject({ status: OrderStatus.PAID, paymentStatus: "PAID" });
      expect(w.actions()).toEqual([REFUND_JOURNAL.unconfirmed]);
    });

    it("R-06 recent refunds are not touched (5 and 10 minute windows are unchanged)", async () => {
      const w = build(["o1", "o2"]);
      const recent = new Date(Date.now() - 60_000);
      const edge = new Date(Date.now() - REFUND_STALE_PROCESSING_MS + 60_000); // 9 minutes old
      w.refunds.push(
        {
          id: "rf-p",
          orderId: "o1",
          status: RefundStatus.PENDING,
          idempotencyKey: "auto:p",
          amountCents: 15000,
          createdAt: recent,
          updatedAt: recent,
        },
        {
          id: "rf-q",
          orderId: "o2",
          status: RefundStatus.PROCESSING,
          idempotencyKey: "auto:q",
          amountCents: 15000,
          createdAt: edge,
          processingAt: edge,
          updatedAt: edge,
        },
      );
      const result = await w.service.reconcilePayments(2);
      expect(result.refundRecovery).toEqual({ released: 0, markedUnknown: 0, failed: 0, hasMore: false });
      expect(w.refunds.map((r) => r.status)).toEqual([RefundStatus.PENDING, RefundStatus.PROCESSING]);
      expect(w.journal).toEqual([]);
      expect(REFUND_STALE_PENDING_MS).toBe(5 * 60_000);
      expect(REFUND_STALE_PROCESSING_MS).toBe(10 * 60_000);
    });

    it("R-07 running it twice: the second run changes nothing and writes nothing", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      global.fetch = jest.fn() as any;
      await w.service.reconcilePayments(2);
      const afterFirst = JSON.stringify(w.refunds);
      const journalAfterFirst = w.journal.length;
      const second = await w.service.reconcilePayments(2);
      expect(second.refundRecovery).toEqual({ released: 0, markedUnknown: 0, failed: 0, hasMore: false });
      expect(JSON.stringify(w.refunds)).toBe(afterFirst);
      expect(w.journal).toHaveLength(journalAfterFirst);
    });

    it("R-07b two reconciliations at the same time: the lock lets one run and refuses the other (F-09), each stale refund moves once", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      global.fetch = jest.fn() as any;
      const results = await Promise.allSettled([w.service.reconcilePayments(2), w.service.reconcilePayments(2)]);
      const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
      const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(ok).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason.getStatus()).toBe(409);
      expect(refused[0].reason.getResponse()).toMatchObject({ code: "RECONCILE_ALREADY_RUNNING" });
      expect(ok[0].value.refundRecovery).toEqual({ released: 1, markedUnknown: 1, failed: 0, hasMore: false });
      expect(w.journal.filter((e) => e.action === REFUND_JOURNAL.released)).toHaveLength(1);
      expect(w.journal.filter((e) => e.action === REFUND_JOURNAL.unconfirmed)).toHaveLength(1);
    });

    it("R-07c the refund recovery itself is still compare-and-set when two callers reach it directly", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      const [a, b] = await Promise.all([
        w.service.recoverStaleRefunds(new Date(Date.now() + 3_600_000)),
        w.service.recoverStaleRefunds(new Date(Date.now() + 3_600_000)),
      ]);
      expect(a.released + b.released).toBe(1);
      expect(a.markedUnknown + b.markedUnknown).toBe(1);
      expect(w.journal.filter((e) => e.action === REFUND_JOURNAL.released)).toHaveLength(1);
      expect(w.journal.filter((e) => e.action === REFUND_JOURNAL.unconfirmed)).toHaveLength(1);
    });

    it("R-08 an unexpected error in the Paymob half does not stop the recovery, and is not hidden", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      w.prisma.order.findMany = jest.fn(async (args: any) => {
        if (args?.include?.items) throw new Error("candidate query failed");
        return [];
      });
      global.fetch = jest.fn() as any;
      await expect(w.service.reconcilePayments(2)).rejects.toThrow("candidate query failed");
      expect(w.refunds.map((r) => r.status).sort()).toEqual([RefundStatus.FAILED, RefundStatus.UNKNOWN]);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("R-09 a failure of the recovery is reported (null + failed + not complete), and Paymob is still checked", async () => {
      const w = build(["o1"]);
      withCandidates(w, [candidate("c1")]);
      const recover = jest.spyOn(w.service, "recoverStaleRefunds").mockRejectedValue(new Error("db hiccup"));
      global.fetch = jest.fn().mockResolvedValue(pendingAnswer("c1")) as any;
      const result = await w.service.reconcilePayments(2);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(result.refundRecovery).toBeNull();
      expect(result.phases).toEqual({ paymob: "ok", refundRecovery: "failed" });
      expect(result.complete).toBe(false);
      expect(result.checkedCount).toBe(1);
    });

    it("R-09b both halves failing: the Paymob error is thrown and says the recovery failed too", async () => {
      process.env.PAYMOB_API_KEY = "";
      const w = build(["o1"]);
      jest.spyOn(w.service, "recoverStaleRefunds").mockRejectedValue(new Error("db hiccup"));
      const err = await failureOf(w.service.reconcilePayments(2));
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toMatchObject({
        phases: { paymob: "not_configured", refundRecovery: "failed" },
        complete: false,
        refundRecovery: null,
      });
    });

    it("R-10 nothing but read-only GETs ever reaches Paymob: no refund, no void, no POST, no new Refund row", async () => {
      const w = build(["o1"]);
      withCandidates(w, [candidate("c1"), candidate("c2")]);
      global.fetch = jest.fn(async (url: string) => pendingAnswer(String(url).endsWith("tx-c1") ? "c1" : "c2")) as any;
      await w.service.reconcilePayments(2);
      expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
      onlyReads();
      expect(w.refunds).toEqual([]);
    });
  });

  describe("fix 1: timeout on the Paymob transaction GET", () => {
    /** Replaces AbortSignal.timeout with controllable signals; no real waiting. */
    const controllableTimeouts = () => {
      const controllers: AbortController[] = [];
      const ms: number[] = [];
      jest.spyOn(AbortSignal, "timeout").mockImplementation((delay: number) => {
        const c = new AbortController();
        controllers.push(c);
        ms.push(delay);
        return c.signal;
      });
      return { controllers, ms };
    };
    /** A fetch that never answers on its own: it only ends when its signal aborts. */
    const hangingUntilAborted = (init?: RequestInit) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted")));
      });
    const timeoutError = () =>
      Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const settle = () => new Promise((r) => setImmediate(r));

    it("T-01 the timeout is a named constant (15s) and every lookup carries a signal built from it", async () => {
      expect(PAYMOB_RECONCILE_FETCH_TIMEOUT_MS).toBe(15_000);
      expect(PAYMOB_RECONCILE_FETCH_TIMEOUT_MS).not.toBe(REFUND_HTTP_TIMEOUT_MS); // not the refund call's timeout by accident
      const w = build(["o1"]);
      withCandidates(w, [candidate("c1")]);
      const t = controllableTimeouts();
      global.fetch = jest.fn().mockResolvedValue(pendingAnswer("c1")) as any;
      await w.service.reconcilePayments(2);
      expect(t.ms).toEqual([PAYMOB_RECONCILE_FETCH_TIMEOUT_MS]);
      // the lookup's signal is the 15 s timeout combined with the run's "lease lost" signal: it fires when the timeout fires
      const lookupSignal = (global.fetch as jest.Mock).mock.calls[0][1].signal as AbortSignal;
      expect(lookupSignal.aborted).toBe(false);
      t.controllers[0].abort(timeoutError());
      expect(lookupSignal.aborted).toBe(true);
    });

    it("T-02 an answer before the timeout is processed normally", async () => {
      const w = build(["o1"]);
      withCandidates(w, [candidate("c1")]);
      controllableTimeouts();
      global.fetch = jest.fn().mockResolvedValue(pendingAnswer("c1")) as any;
      const result = await w.service.reconcilePayments(2);
      expect(result).toMatchObject({ checkedCount: 1, failedChecks: 0 });
    });

    it("T-03 a lookup that never answers is a failed check and the other candidates are still processed", async () => {
      const w = build(["o1"]);
      const notify = notifier(w);
      const rows = ["c1", "c2", "c3", "c4", "c5"].map((id) => candidate(id));
      withCandidates(w, rows);
      const t = controllableTimeouts();
      global.fetch = jest.fn((url: string, init?: RequestInit) =>
        /tx-c(1|2)$/.test(url)
          ? hangingUntilAborted(init)
          : Promise.resolve(pendingAnswer(String(url).split("tx-")[1])),
      ) as any;
      const run = w.service.reconcilePayments(2);
      await settle();
      expect(global.fetch).toHaveBeenCalledTimes(5); // the whole batch started; two are hanging
      t.controllers[0].abort(timeoutError());
      t.controllers[1].abort(timeoutError());
      const result = await run;
      expect(result).toMatchObject({ checkedCount: 3, failedChecks: 2, repairedCount: 0, phases: { paymob: "ok" } });
      noMoney(w, notify);
    });

    it("T-04 a timeout changes no order and creates no event, outbox row or message", async () => {
      const w = build(["o1"]);
      const notify = notifier(w);
      const stuck = candidate("c1", { status: OrderStatus.CANCELLED, paymentStatus: "PENDING" });
      withCandidates(w, [stuck, candidate("c2"), candidate("c3"), candidate("c4"), candidate("c5")]);
      const t = controllableTimeouts();
      global.fetch = jest.fn((url: string, init?: RequestInit) =>
        url.endsWith("tx-c1") ? hangingUntilAborted(init) : Promise.resolve(pendingAnswer(String(url).split("tx-")[1])),
      ) as any;
      const run = w.service.reconcilePayments(2);
      await settle();
      t.controllers[0].abort(timeoutError());
      await run;
      expect(stuck).toMatchObject({ status: OrderStatus.CANCELLED, paymentStatus: "PENDING" });
      noMoney(w, notify);
    });

    it("T-05 a whole batch of lookups timing out is the 502 (provider down), and the refunds were recovered first", async () => {
      const w = build(["o1", "o2"]);
      staleRows(w);
      withCandidates(w, [candidate("c1"), candidate("c2"), candidate("c3"), candidate("c4"), candidate("c5")]);
      const t = controllableTimeouts();
      global.fetch = jest.fn((url: string, init?: RequestInit) => hangingUntilAborted(init)) as any;
      const run = failureOf(w.service.reconcilePayments(2));
      await settle();
      for (const i of [0, 1, 2, 3, 4]) t.controllers[i].abort(timeoutError());
      const err = await run;
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err.message).toMatch(/5 out of 5 provider calls failed/);
      expect(err.getResponse()).toMatchObject({
        phases: { paymob: "failed", refundRecovery: "ok" },
        refundRecovery: { released: 1, markedUnknown: 1, failed: 0, hasMore: false },
      });
      expect(w.refunds.map((r) => r.status).sort()).toEqual([RefundStatus.FAILED, RefundStatus.UNKNOWN]);
    });

    it("T-06 exactly half failing is not a 502 (the existing rule: more than 50%)", async () => {
      const w = build(["o1"]);
      withCandidates(w, [candidate("c1"), candidate("c2")]);
      const t = controllableTimeouts();
      global.fetch = jest.fn((url: string, init?: RequestInit) =>
        url.endsWith("tx-c1") ? hangingUntilAborted(init) : Promise.resolve(pendingAnswer("c2")),
      ) as any;
      const run = w.service.reconcilePayments(2);
      await settle();
      t.controllers[0].abort(timeoutError());
      await expect(run).resolves.toMatchObject({ checkedCount: 1, failedChecks: 1 });
    });

    it("T-07 a body that stalls after the headers is cut by the same signal and counted as a failed check", async () => {
      const w = build(["o1"]);
      const notify = notifier(w);
      withCandidates(w, [candidate("c1"), candidate("c2"), candidate("c3")]);
      const t = controllableTimeouts();
      global.fetch = jest.fn((url: string, init?: RequestInit) =>
        Promise.resolve(
          url.endsWith("tx-c1")
            ? { ok: true, json: () => hangingUntilAborted(init) }
            : pendingAnswer(String(url).split("tx-")[1]),
        ),
      ) as any;
      const run = w.service.reconcilePayments(2);
      await settle();
      t.controllers[0].abort(timeoutError());
      await expect(run).resolves.toMatchObject({ checkedCount: 2, failedChecks: 1 });
      noMoney(w, notify);
    });
  });
});
