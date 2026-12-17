process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import {
  OrderStatus,
  PaymentStatus,
  PrismaClient,
  ProductStatus,
  RefundStatus,
  Size,
} from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { OrdersService } from "../orders/orders.service";
import { PrismaService } from "../prisma/prisma.service";
import { AGENT_RETRY_DELAYS_MS, AgentEventsService } from "../agent-events/agent-events.service";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import {
  PaymobService,
  REFUND_JOURNAL,
  REFUND_STALE_PROCESSING_MS,
  paymentRefundedEventId,
} from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 4B.1: the automatic refund confirmation and its payment.refunded event are one database
 * transaction, and the outbox dispatcher recovers after crashes. Real AppModule on a temporary
 * PostgreSQL only. Paymob and the agent endpoint are fetch mocks: no real refund, nothing leaves.
 *
 * Crashes are simulated where they matter:
 * - "the process stops" = the code after that point never runs (a promise that never settles);
 * - a failing database step = a fault injected into the confirmation transaction's client, so
 *   PostgreSQL really rolls the transaction back.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type AgentBehaviour = "ok" | "503" | "400" | "hang";
type Fault = { model: string; method: string; when: (args: any) => boolean; mode: "before" | "after" };

describeWithDatabase("Phase 4B.1 refund event reliability (real PostgreSQL)", () => {
  const tag = `p4b1${Date.now()}`;
  let app: INestApplication;
  let db: PrismaClient;
  let prismaSvc: PrismaService;
  let orders: OrdersService;
  let paymob: PaymobService;
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const extraOutboxIds: string[] = [];
  const workers: PrismaClient[] = [];
  const realFetch = global.fetch;
  const savedEnv = { ...process.env };

  // Paymob refund API mock
  let refundCalls = 0;
  let paymobRefundSeq = 880000;
  let refundReply: () => Promise<Response> = async () => okRefund();
  const okRefund = () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({ id: ++paymobRefundSeq }),
      text: async () => "",
    }) as unknown as Response;
  // Agent webhook mock: what it received, and how it answers per event id
  const agentPosts: Array<{ id: string; body: any }> = [];
  const agentBehaviour = new Map<string, AgentBehaviour>();
  const postsFor = (id: string) => agentPosts.filter((p) => p.id === id);

  // Fault injection into the confirmation transaction
  let fault: Fault | null = null;
  let freeze: "before-confirm-tx" | "after-confirm-commit" | null = null;
  let txCalls = 0;
  let frozenAt: string | null = null;

  const sendingOn = () => {
    process.env.AGENT_EVENTS_ENABLED = "true";
    process.env.AGENT_BASE_URL = "http://agent.invalid";
    process.env.RIVE_AGENT_WEBHOOK_SECRET = "test-only-agent-secret";
  };
  const sendingOff = () => {
    delete process.env.AGENT_EVENTS_ENABLED;
  };
  /** A separate worker process: its own connection pool and service instance. */
  const newWorker = () => {
    const client = createPrismaClient();
    workers.push(client);
    return new AgentEventsService(client as unknown as PrismaService);
  };
  const never = <T>() => new Promise<T>(() => undefined);
  const waitFor = async (check: () => Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("condition not reached");
  };

  async function paidOrder(price = 100) {
    const v = await db.productVariant.create({
      data: { productId, sku: `${tag}-${variantIds.length}`, size: Size.M, price, stock: 1 },
    });
    variantIds.push(v.id);
    const created = await orders.create({
      customerName: "QA Buyer",
      shippingAddress: "1 QA Street",
      shippingCity: cityLabel,
      shippingPhone: "01010000001",
      paymentMethod: "ONLINE",
      items: [{ productVariantId: v.id, quantity: 1 }],
    } as never);
    await db.order.update({
      where: { id: created.id },
      data: {
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
        paymentSessionId: `sess-${created.id}`,
        paymobTransactionId: `tx-${created.id}`,
      },
    });
    return created;
  }
  const orderState = async (id: string) => {
    const o = await db.order.findUniqueOrThrow({ where: { id } });
    return `${o.status}/${o.paymentStatus}`;
  };
  const refundsOf = (orderId: string) => db.refund.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  const refundedEventRows = (refundId: string) =>
    db.agentOutbox.findMany({ where: { id: paymentRefundedEventId(refundId) } });
  const eventsOfOrder = async (orderId: string, type: string) =>
    (await db.agentOutbox.findMany({ where: { type } })).filter(
      (r) => (r.payload as any)?.data?.order?.order_id === orderId,
    );
  const journalOf = async (orderId: string) =>
    (await db.auditLog.findMany({ where: { entityId: orderId }, orderBy: { createdAt: "asc" } })).map((l) => l.action);
  /** An outbox row of this suite, oldest first in claim order (createdAt in 2001). */
  async function testEvent(name: string, offsetMs: number) {
    const id = `evt_${tag}_${name}`;
    extraOutboxIds.push(id);
    await prismaSvc.agentOutbox.create({
      data: {
        id,
        type: "order.created",
        payload: { event_id: id, type: "order.created", test: true, data: {} },
        status: "pending",
        nextTryAt: new Date(),
        createdAt: new Date(Date.UTC(2001, 0, 1) + offsetMs),
      },
    });
    return id;
  }

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("void_refund/refund")) {
        refundCalls++;
        return refundReply();
      }
      if (url.endsWith("/webhook/rive-events")) {
        const id = String((init?.headers as Record<string, string>)["X-Rive-Event-Id"]);
        agentPosts.push({ id, body: JSON.parse(String(init?.body)) });
        const b = agentBehaviour.get(id) ?? "ok";
        if (b === "hang") return never<Response>();
        const status = b === "ok" ? 200 : b === "503" ? 503 : 400;
        return { ok: status === 200, status, json: async () => ({}), text: async () => "" } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    db = createPrismaClient();
    // Card (ONLINE) orders need both switches on: the server gate and the business setting.
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
    await db.siteSettings.upsert({
      where: { id: "default" },
      update: { cardPaymentEnabled: true },
      create: { id: "default", cardPaymentEnabled: true },
    });
    orders = moduleRef.get(OrdersService);
    paymob = moduleRef.get(PaymobService);
    prismaSvc = moduleRef.get(PrismaService);

    // Every interactive transaction of the app goes through here, so a test can stop the
    // "process" around the confirmation transaction or make one of its statements fail.
    const origTx = prismaSvc.$transaction.bind(prismaSvc) as (...a: any[]) => Promise<any>;
    jest.spyOn(prismaSvc, "$transaction").mockImplementation(((arg: any, opts?: any) => {
      if (typeof arg !== "function") return origTx(arg, opts);
      txCalls += 1;
      if (freeze === "before-confirm-tx" && txCalls === 2) {
        frozenAt = "before-confirm-tx";
        return never();
      }
      const wrapped = (tx: any) => arg(fault ? injectFault(tx, fault) : tx);
      return origTx(wrapped, opts).then(async (result: unknown) => {
        if (
          freeze === "after-confirm-commit" &&
          (await db.refund.count({ where: { status: RefundStatus.CONFIRMED, orderId: currentOrder } })) > 0
        ) {
          frozenAt = "after-confirm-commit";
          return never();
        }
        return result;
      });
    }) as any);

    await db.shippingZone.create({ data: { cityLabel, price: 0, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: `qa-product-${tag}`, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
  });

  let currentOrder = "";
  function injectFault(tx: any, f: Fault) {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        const delegate = Reflect.get(target, prop, receiver);
        if (prop !== f.model) return delegate;
        return new Proxy(delegate, {
          get(dt, mp, dr) {
            const fn = Reflect.get(dt, mp, dr);
            if (mp !== f.method || typeof fn !== "function") return fn;
            return async (args: any) => {
              if (!f.when(args)) return fn.call(dt, args);
              if (f.mode === "before") throw new Error(`injected failure in ${f.model}.${f.method}`);
              await fn.call(dt, args);
              throw new Error(`injected failure after ${f.model}.${f.method}`);
            };
          },
        });
      },
    });
  }

  beforeEach(() => {
    fault = null;
    freeze = null;
    frozenAt = null;
    txCalls = 0;
    refundReply = async () => okRefund();
    sendingOff();
  });

  afterAll(async () => {
    global.fetch = realFetch;
    process.env = savedEnv;
    for (const w of workers) await w.$disconnect().catch(() => undefined);
    if (db) {
      const ids = (
        await db.order.findMany({
          where: { items: { some: { productVariantId: { in: variantIds } } } },
          select: { id: true },
        })
      ).map((o) => o.id);
      const refundIds = (await db.refund.findMany({ where: { orderId: { in: ids } }, select: { id: true } })).map(
        (r) => r.id,
      );
      const outboxIds = [...extraOutboxIds, ...refundIds.map(paymentRefundedEventId)];
      for (const id of ids) {
        outboxIds.push(
          ...(
            await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "AgentOutbox" WHERE "payload"::text LIKE ${`%${id}%`}`
          ).map((r) => r.id),
        );
      }
      await db.adminNotification
        .deleteMany({ where: { sourceKey: { in: outboxIds.map((i) => `evt:${i}`) } } })
        .catch(() => undefined);
      await db.agentOutbox.deleteMany({ where: { id: { in: outboxIds } } });
      await db.refund.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
      await db.order.deleteMany({ where: { id: { in: ids } } });
      await db.productVariant.deleteMany({ where: { productId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.category.deleteMany({ where: { id: categoryId } });
      await db.shippingZone.deleteMany({ where: { cityLabel } });
      await db.$disconnect();
    }
    if (app) await app.close();
  });

  // ---------------------------------------------------------------- the confirmation transaction

  it("P4B1-05 success: refund, order, journal and one payment.refunded (fixed id) commit together", async () => {
    const o = await paidOrder(150);
    currentOrder = o.id;
    const result = await paymob.refundTransaction(o.id);
    expect(result).toMatchObject({ success: true, status: RefundStatus.CONFIRMED });
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.CONFIRMED);
    expect(refund.paymobRefundId).toBe(String(paymobRefundSeq));
    expect(await orderState(o.id)).toBe("REFUNDED/REFUNDED");
    expect(await journalOf(o.id)).toEqual(expect.arrayContaining([REFUND_JOURNAL.claimed, REFUND_JOURNAL.confirmed]));
    const [event] = await refundedEventRows(refund.id);
    expect(event).toMatchObject({
      id: `evt_payment_refunded_${refund.id}`,
      type: "payment.refunded",
      status: "pending",
      attempts: 0,
    });
    expect(event.payload as any).toMatchObject({
      event_id: event.id,
      type: "payment.refunded",
      source: "paymob",
      data: {
        order: { order_id: o.id, backend_status: "REFUNDED" },
        refund_id: `paymob_refund_${paymobRefundSeq}`,
        amount_piasters: 15000,
        partial: false,
        reason_code: "admin_refund",
        approved_by: "admin",
      },
    });
    expect(await eventsOfOrder(o.id, "order.status_changed")).toHaveLength(1);
  });

  it("P4B1-01 crash after Paymob accepted, before the confirmation transaction began: nothing half-done; recovery confirms once", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    freeze = "before-confirm-tx";
    txCalls = 0; // the claim is transaction 1, the confirmation transaction 2
    void paymob.refundTransaction(o.id).catch(() => undefined);
    await waitFor(async () => frozenAt === "before-confirm-tx");
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.PROCESSING); // committed before the Paymob call
    expect(await orderState(o.id)).toBe("PAID/PAID");
    expect(await refundedEventRows(refund.id)).toHaveLength(0);
    // After the restart: stale PROCESSING becomes UNKNOWN, an admin checks Paymob and confirms.
    freeze = null;
    await paymob.recoverStaleRefunds(new Date(Date.now() + REFUND_STALE_PROCESSING_MS + 60_000));
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(RefundStatus.UNKNOWN);
    await paymob.resolveUnknownRefund(
      refund.id,
      {
        outcome: "CONFIRMED",
        note: "Seen in Paymob after restart",
        paymobReference: `PMB${tag}01`,
        confirmVerified: true,
      },
      undefined,
      o.id,
    );
    expect(await orderState(o.id)).toBe("REFUNDED/REFUNDED");
    expect(await refundedEventRows(refund.id)).toHaveLength(1);
    expect(refundCalls).toBeGreaterThan(0);
  });

  it("P4B1-02 a failure while updating the refund rolls back the order change too; no event; the attempt is UNKNOWN", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    fault = {
      model: "refund",
      method: "updateMany",
      when: (a) => a?.data?.status === RefundStatus.CONFIRMED,
      mode: "before",
    };
    await expect(paymob.refundTransaction(o.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.UNKNOWN);
    expect(refund.failureReason).toContain("could not be recorded");
    expect(await orderState(o.id)).toBe("PAID/PAID"); // the order update in the same transaction was undone
    expect(await refundedEventRows(refund.id)).toHaveLength(0);
    expect(await eventsOfOrder(o.id, "order.status_changed")).toHaveLength(0);
    expect(await journalOf(o.id)).not.toContain(REFUND_JOURNAL.confirmed);
  });

  it("P4B1-02b a failure while updating the order: same, nothing committed", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    fault = {
      model: "order",
      method: "updateMany",
      when: (a) => a?.data?.status === OrderStatus.REFUNDED,
      mode: "before",
    };
    await expect(paymob.refundTransaction(o.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.UNKNOWN);
    expect(await orderState(o.id)).toBe("PAID/PAID");
    expect(await refundedEventRows(refund.id)).toHaveLength(0);
  });

  it("P4B1-03 the outbox insert of payment.refunded fails: the whole confirmation rolls back (no CONFIRMED without its event)", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    fault = {
      model: "agentOutbox",
      method: "create",
      when: (a) => a?.data?.type === "payment.refunded",
      mode: "before",
    };
    await expect(paymob.refundTransaction(o.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.UNKNOWN);
    expect(refund.paymobRefundId).toBeNull();
    expect(await orderState(o.id)).toBe("PAID/PAID");
    expect(await refundedEventRows(refund.id)).toHaveLength(0);
    // the order.status_changed written earlier in the same transaction was rolled back as well
    expect(await eventsOfOrder(o.id, "order.status_changed")).toHaveLength(0);
    expect(await journalOf(o.id)).toEqual(expect.arrayContaining([REFUND_JOURNAL.unconfirmed]));
    expect(await journalOf(o.id)).not.toContain(REFUND_JOURNAL.confirmed);
  });

  it("P4B1-04 the event row was inserted and then the transaction failed: the row is rolled back with everything else", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    fault = {
      model: "agentOutbox",
      method: "create",
      when: (a) => a?.data?.type === "payment.refunded",
      mode: "after",
    };
    await expect(paymob.refundTransaction(o.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.UNKNOWN);
    expect(await orderState(o.id)).toBe("PAID/PAID");
    expect(await refundedEventRows(refund.id)).toHaveLength(0);
    // the admin later confirms it from Paymob: exactly one event, with the same fixed id
    fault = null;
    await paymob.resolveUnknownRefund(
      refund.id,
      { outcome: "CONFIRMED", note: "Seen in Paymob", paymobReference: `PMB${tag}04`, confirmVerified: true },
      undefined,
      o.id,
    );
    expect(await refundedEventRows(refund.id)).toHaveLength(1);
  });

  it("P4B1-06/07 crash right after the commit, before any dispatch: the event is in the outbox and a restarted worker delivers it", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    freeze = "after-confirm-commit";
    void paymob.refundTransaction(o.id).catch(() => undefined);
    await waitFor(async () => frozenAt === "after-confirm-commit");
    const [refund] = await refundsOf(o.id);
    expect(refund.status).toBe(RefundStatus.CONFIRMED);
    expect(await orderState(o.id)).toBe("REFUNDED/REFUNDED");
    const rows = await refundedEventRows(refund.id);
    expect(rows).toHaveLength(1); // not lost: it committed with the refund
    expect(rows[0].status).toBe("pending");
    expect(postsFor(rows[0].id)).toHaveLength(0); // nothing was sent before the "crash"

    // restart: a new worker (own connection pool) finds and delivers it
    sendingOn();
    await db.agentOutbox.update({ where: { id: rows[0].id }, data: { createdAt: new Date(Date.UTC(2001, 0, 1)) } }); // first in claim order
    await newWorker().dispatchDue(1);
    const after = await db.agentOutbox.findUniqueOrThrow({ where: { id: rows[0].id } });
    expect(after).toMatchObject({ status: "delivered", attempts: 1, lastError: null });
    expect(postsFor(rows[0].id)).toHaveLength(1);
    expect(postsFor(rows[0].id)[0].body).toMatchObject({ event_id: rows[0].id, type: "payment.refunded" });
  });

  it("P4B1-10 a repeated request for the same refund confirms nothing twice: no second Paymob call, event or status change", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    const key = `${tag}-repeat-key`;
    await paymob.refundTransaction(o.id, undefined, { idempotencyKey: key });
    const calls = refundCalls;
    const again = await paymob.refundTransaction(o.id, undefined, { idempotencyKey: key });
    expect(again).toMatchObject({ status: RefundStatus.CONFIRMED });
    await expect(
      paymob.refundTransaction(o.id, undefined, { idempotencyKey: `${tag}-other-key` }),
    ).rejects.toMatchObject({ response: { code: "REFUND_ALREADY_REFUNDED" } });
    expect(refundCalls).toBe(calls);
    const all = await refundsOf(o.id);
    expect(all).toHaveLength(1);
    expect(await refundedEventRows(all[0].id)).toHaveLength(1);
    expect(await eventsOfOrder(o.id, "order.status_changed")).toHaveLength(1);
    expect((await journalOf(o.id)).filter((a) => a === REFUND_JOURNAL.confirmed)).toHaveLength(1);
  });

  it("P4B1-11 six concurrent refund requests for one order (same and different keys): one Paymob call, one confirmation, one event", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    const calls = refundCalls;
    const keys = [`${tag}-c1`, `${tag}-c1`, `${tag}-c1`, `${tag}-c2`, `${tag}-c3`, `${tag}-c4`];
    const results = await Promise.allSettled(
      keys.map((k) => paymob.refundTransaction(o.id, undefined, { idempotencyKey: k })),
    );
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(refundCalls - calls).toBe(1);
    const all = await refundsOf(o.id);
    expect(all.filter((r) => r.status === RefundStatus.CONFIRMED)).toHaveLength(1);
    expect(all).toHaveLength(1);
    expect(await refundedEventRows(all[0].id)).toHaveLength(1);
    expect(await eventsOfOrder(o.id, "order.status_changed")).toHaveLength(1);
    expect(await orderState(o.id)).toBe("REFUNDED/REFUNDED");
  });

  it("P4B1-11b five concurrent confirmations of the same accepted refund: exactly one commits, with one event", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    // the state the refund is in while Paymob's answer is processed
    const refund = await db.refund.create({
      data: {
        orderId: o.id,
        amountCents: 10000,
        paymobTransactionId: `tx-${o.id}`,
        idempotencyKey: `${tag}-5x`,
        status: RefundStatus.PROCESSING,
        processingAt: new Date(),
      },
    });
    const order = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        (paymob as any).commitRefundConfirmation({
          order,
          refundId: refund.id,
          paymobRefundId: `PMB${tag}5x`,
          refundAmountCents: 10000,
          totalCents: 10000,
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(RefundStatus.CONFIRMED);
    expect(await refundedEventRows(refund.id)).toHaveLength(1);
    expect(await eventsOfOrder(o.id, "order.status_changed")).toHaveLength(1);
    expect((await journalOf(o.id)).filter((a) => a === REFUND_JOURNAL.confirmed)).toHaveLength(1);
    expect(await orderState(o.id)).toBe("REFUNDED/REFUNDED");
  });

  it("P4B1-13 a second insert of the same event id is refused by the database and the first row is unchanged", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    await paymob.refundTransaction(o.id);
    const [refund] = await refundsOf(o.id);
    const [before] = await refundedEventRows(refund.id);
    const events = new AgentEventsService(prismaSvc);
    const error = await events
      .enqueue(prismaSvc, "payment.refunded", { duplicate: true }, "paymob", paymentRefundedEventId(refund.id))
      .catch((e) => e);
    expect(isPrismaErrorCode(error, "P2002")).toBe(true);
    const rows = await refundedEventRows(refund.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual(before.payload);
  });

  // ---------------------------------------------------------------- the dispatcher

  it("P4B1-12 five workers claim the same events at once: each event is sent exactly once", async () => {
    sendingOn();
    const ids = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) => testEvent(`multi${i}`, 1000 + i)));
    const pool = Array.from({ length: 5 }, () => newWorker());
    await Promise.all(pool.map((w) => w.dispatchDue(ids.length)));
    for (const id of ids) {
      expect(postsFor(id)).toHaveLength(1);
      expect((await db.agentOutbox.findUniqueOrThrow({ where: { id } })).status).toBe("delivered");
    }
  });

  it("P4B1-09 the agent fails (503), the event waits for its retry time, then succeeds", async () => {
    sendingOn();
    const id = await testEvent("retry", 2000);
    agentBehaviour.set(id, "503");
    const w = newWorker();
    await w.dispatchDue(1);
    let row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "pending", attempts: 1, lastError: "HTTP 503" });
    expect(row.nextTryAt.getTime()).toBeGreaterThan(Date.now() + AGENT_RETRY_DELAYS_MS[0] - 5_000);
    await w.dispatchDue(1); // not due yet: not sent again
    expect(postsFor(id)).toHaveLength(1);
    agentBehaviour.set(id, "ok");
    await w.dispatchDue(1, new Date(Date.now() + AGENT_RETRY_DELAYS_MS[0] + 1_000));
    row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "delivered", attempts: 2, lastError: null });
    expect(postsFor(id)).toHaveLength(2);
  });

  it("P4B1-08 a worker dies during delivery: the row is not delivered, nobody else takes it during the lease, then it is retried and delivered", async () => {
    sendingOn();
    const id = await testEvent("crash", 3000);
    agentBehaviour.set(id, "hang"); // the POST never returns: the worker is gone
    void newWorker().dispatchDue(1);
    await waitFor(async () => postsFor(id).length === 1);
    let row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("sending");
    expect(row.deliveredAt).toBeNull();
    await newWorker().dispatchDue(1); // within the lease: not claimed again
    expect(postsFor(id)).toHaveLength(1);
    agentBehaviour.set(id, "ok");
    await newWorker().dispatchDue(1, new Date(Date.now() + 5 * 60_000 + 1_000)); // after the lease
    row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    // the interrupted try counts as an attempt, so a row that always kills its worker cannot loop forever
    expect(row).toMatchObject({ status: "delivered", attempts: 2 });
    expect(postsFor(id)).toHaveLength(2);
  });

  it("P4B1-08b a row whose deliveries keep getting interrupted is parked as failed, not retried forever", async () => {
    sendingOn();
    const id = await testEvent("crashloop", 3500);
    await db.agentOutbox.update({
      where: { id },
      data: { status: "sending", attempts: AGENT_RETRY_DELAYS_MS.length, nextTryAt: new Date(Date.now() - 1_000) },
    });
    await newWorker().dispatchDue(1);
    const row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("failed");
    expect(row.lastError).toMatch(/interrupted/);
    expect(postsFor(id)).toHaveLength(0);
  });

  it("P4B1-14 permanent failure: after the last retry the event is kept as failed with its error, visible for review", async () => {
    sendingOn();
    const id = await testEvent("permanent", 4000);
    agentBehaviour.set(id, "503");
    const w = newWorker();
    for (let i = 0; i <= AGENT_RETRY_DELAYS_MS.length; i++) {
      await w.dispatchDue(1, new Date(Date.now() + 13 * 60 * 60_000));
    }
    const row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "failed", attempts: AGENT_RETRY_DELAYS_MS.length + 1, lastError: "HTTP 503" });
    expect(postsFor(id)).toHaveLength(AGENT_RETRY_DELAYS_MS.length + 1);
    // nothing more is sent on its own, and it shows in the failed list for an admin
    await w.dispatchDue(1, new Date(Date.now() + 48 * 60 * 60_000));
    expect(postsFor(id)).toHaveLength(AGENT_RETRY_DELAYS_MS.length + 1);
    const failed = await w.list({ status: "failed", limit: 100 });
    expect(failed.data.map((r) => r.id)).toContain(id);
    // a rejected event (400) is failed at once, also kept
    const rejected = await testEvent("rejected", 4100);
    agentBehaviour.set(rejected, "400");
    await w.dispatchDue(1);
    expect(await db.agentOutbox.findUniqueOrThrow({ where: { id: rejected } })).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 400",
    });
  });

  it("P4B1-14b old failed payment.refunded rows are never cleaned up; other old failed rows follow the 30-day retention", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    await paymob.refundTransaction(o.id);
    const [refund] = await refundsOf(o.id);
    const refundEvent = paymentRefundedEventId(refund.id);
    const other = await testEvent("oldfailed", 4500);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000);
    await db.agentOutbox.updateMany({
      where: { id: { in: [refundEvent, other] } },
      data: { status: "failed", createdAt: old, lastError: "HTTP 503" },
    });
    await new AgentEventsService(prismaSvc).cleanup();
    expect(await db.agentOutbox.count({ where: { id: refundEvent } })).toBe(1);
    expect(await db.agentOutbox.count({ where: { id: other } })).toBe(0);
  });

  it("P4B1-15 recovery after retries ran out: an admin resend queues the same event id again and it is delivered once", async () => {
    const o = await paidOrder();
    currentOrder = o.id;
    await paymob.refundTransaction(o.id);
    const [refund] = await refundsOf(o.id);
    const id = paymentRefundedEventId(refund.id);
    await db.agentOutbox.update({
      where: { id },
      data: {
        status: "failed",
        attempts: AGENT_RETRY_DELAYS_MS.length + 1,
        lastError: "HTTP 503",
        createdAt: new Date(Date.UTC(2001, 0, 1, 1)),
      },
    });
    sendingOn();
    const w = newWorker();
    await w.dispatchDue(1); // failed rows are not picked up by themselves
    expect(postsFor(id)).toHaveLength(0);
    expect(await w.resend(id)).toBe(true);
    expect(await w.resend(id)).toBe(false); // only a failed row can be re-queued
    await w.dispatchDue(1);
    const row = await db.agentOutbox.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
    expect(postsFor(id)).toHaveLength(1);
    expect(postsFor(id)[0].body.event_id).toBe(id);
    expect(await refundedEventRows(refund.id)).toHaveLength(1);
  });
});
