process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // C-01 gate (off by default)
process.env.PAYMOB_API_KEY = "test-only-api-key";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import {
  Order,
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
import {
  PaymobService,
  REFUND_JOURNAL,
  REFUND_STALE_PROCESSING_MS,
  paymentRefundedEventId,
} from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 4B.2: a confirmation that loses the race to another confirmation of the same refund must
 * not write a "payment.refund_unconfirmed" journal entry (the refund is confirmed), while genuine
 * failures keep theirs. Real AppModule on a temporary PostgreSQL only; Paymob is a fetch mock.
 *
 * The confirmations race through the service's real path (recordAcceptedRefund: the confirmation
 * transaction, then markRefundUnknown on failure), so PostgreSQL's row locks decide the winner.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type Fault = { model: string; method: string; when: (args: any) => boolean; mode: "before" | "after"; times: number };

describeWithDatabase("Phase 4B.2 refund journal race (real PostgreSQL)", () => {
  const tag = `p4b2${Date.now()}`;
  let app: INestApplication;
  let db: PrismaClient;
  let prismaSvc: PrismaService;
  let orders: OrdersService;
  let paymob: PaymobService;
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  let refundCalls = 0;
  let seq = 770000;
  let refundReply: () => Promise<Response> = async () => okRefund();
  const okRefund = (id = ++seq) =>
    ({ ok: true, status: 200, json: async () => ({ id }), text: async () => "" }) as unknown as Response;
  let fault: Fault | null = null;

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
    return db.order.update({
      where: { id: created.id },
      data: {
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
        paymentSessionId: `sess-${created.id}`,
        paymobOrderId: `po-${created.id}`,
        paymobTransactionId: `tx-${created.id}`,
      },
    });
  }
  /** The state while Paymob's answer is being recorded: PROCESSING, claimed and journalled. */
  async function processingRefund() {
    const order = await paidOrder();
    const refund = await db.refund.create({
      data: {
        orderId: order.id,
        amountCents: 10000,
        paymobTransactionId: `tx-${order.id}`,
        idempotencyKey: `${tag}-${order.id}`,
        status: RefundStatus.PROCESSING,
        processingAt: new Date(),
      },
    });
    await db.auditLog.create({
      data: {
        action: REFUND_JOURNAL.claimed,
        entityType: "Order",
        entityId: order.id,
        changes: { amount_cents: 10000, refundId: refund.id },
      },
    });
    return { order, refund };
  }
  /** One confirmation of Paymob's answer through the service's real path. */
  const confirm = (order: Order, refundId: string, paymobRefundId: string | null) => {
    const svc = paymob as any;
    return svc.recordAcceptedRefund({
      order,
      refundId,
      paymobRefundId,
      refundAmountCents: 10000,
      totalCents: 10000,
      journal: svc.refundJournal(order.id, refundId, 10000),
    }) as Promise<{ replayed: true; status: RefundStatus } | null>;
  };
  const entries = async (orderId: string) =>
    db.auditLog.findMany({
      where: { entityId: orderId, action: { startsWith: "payment.refund_" } },
      orderBy: { createdAt: "asc" },
    });
  const actions = async (orderId: string) => (await entries(orderId)).map((e) => e.action);
  /** "unconfirmed" entries written by a refund attempt (not by stale recovery). */
  const attemptUnconfirmed = async (orderId: string) =>
    (await entries(orderId)).filter(
      (e) => e.action === REFUND_JOURNAL.unconfirmed && (e.changes as any)?.error !== undefined,
    );
  const refundedEvents = (refundId: string) =>
    db.agentOutbox.count({ where: { id: paymentRefundedEventId(refundId) } });
  const statusChanged = async (orderId: string) =>
    (await db.agentOutbox.findMany({ where: { type: "order.status_changed" } })).filter(
      (r) => (r.payload as any)?.data?.order?.order_id === orderId,
    ).length;
  const state = async (orderId: string, refundId: string) => {
    const o = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const r = await db.refund.findUniqueOrThrow({ where: { id: refundId } });
    return {
      order: `${o.status}/${o.paymentStatus}`,
      refund: r.status,
      paymobRefundId: r.paymobRefundId,
      failureReason: r.failureReason,
    };
  };
  const confirmedCount = async (orderId: string) =>
    db.refund.count({ where: { orderId, status: RefundStatus.CONFIRMED } });

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async (input: unknown) => {
      if (String(input).includes("void_refund/refund")) {
        refundCalls++;
        return refundReply();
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

    // A genuine database failure inside the confirmation transaction (PostgreSQL rolls it back).
    const origTx = prismaSvc.$transaction.bind(prismaSvc) as (...a: any[]) => Promise<any>;
    jest.spyOn(prismaSvc, "$transaction").mockImplementation(((arg: any, opts?: any) => {
      if (typeof arg !== "function" || !fault) return origTx(arg, opts);
      const f = fault;
      return origTx(
        (tx: any) =>
          arg(
            new Proxy(tx, {
              get(target, prop, receiver) {
                const delegate = Reflect.get(target, prop, receiver);
                if (prop !== f.model) return delegate;
                return new Proxy(delegate, {
                  get(dt, mp, dr) {
                    const fn = Reflect.get(dt, mp, dr);
                    if (mp !== f.method || typeof fn !== "function") return fn;
                    return async (args: any) => {
                      if (!f.when(args) || f.times <= 0) return fn.call(dt, args);
                      f.times -= 1;
                      if (f.mode === "before") throw new Error(`injected failure in ${f.model}.${f.method}`);
                      await fn.call(dt, args);
                      throw new Error(`injected failure after ${f.model}.${f.method}`);
                    };
                  },
                });
              },
            }),
          ),
        opts,
      );
    }) as any);

    await db.shippingZone.create({ data: { cityLabel, price: 0, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: `qa-product-${tag}`, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
  });

  beforeEach(() => {
    fault = null;
    refundReply = async () => okRefund();
  });

  afterAll(async () => {
    global.fetch = realFetch;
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
      const outboxIds = refundIds.map(paymentRefundedEventId);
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

  it.each([2, 5])(
    "P4B2-01/02 %i simultaneous confirmations of one refund: one CONFIRMED, one event, no misleading journal entry",
    async (n) => {
      const { order, refund } = await processingRefund();
      const results = await Promise.allSettled(
        Array.from({ length: n }, () => confirm(order, refund.id, `PMB${tag}x${n}`)),
      );
      // every call succeeds: one committed (null), the others report the refund as already confirmed
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      const values = results.map((r) => (r as PromiseFulfilledResult<unknown>).value);
      expect(values.filter((v) => v === null)).toHaveLength(1);
      expect(values.filter((v) => v !== null)).toEqual(
        Array(n - 1).fill(expect.objectContaining({ replayed: true, status: RefundStatus.CONFIRMED })),
      );
      expect(await state(order.id, refund.id)).toEqual({
        order: "REFUNDED/REFUNDED",
        refund: RefundStatus.CONFIRMED,
        paymobRefundId: `PMB${tag}x${n}`,
        failureReason: null,
      });
      expect(await confirmedCount(order.id)).toBe(1);
      expect(await refundedEvents(refund.id)).toBe(1);
      expect(await statusChanged(order.id)).toBe(1);
      expect(await actions(order.id)).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.confirmed]);
      expect(await attemptUnconfirmed(order.id)).toHaveLength(0);
    },
  );

  it("P4B2-03 one confirmation commits, a later one for the same refund loses: no entry, no event, a replay", async () => {
    const { order, refund } = await processingRefund();
    await expect(confirm(order, refund.id, `PMB${tag}03`)).resolves.toBeNull();
    await expect(confirm(order, refund.id, `PMB${tag}03`)).resolves.toMatchObject({
      replayed: true,
      status: RefundStatus.CONFIRMED,
    });
    expect(await actions(order.id)).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.confirmed]);
    expect(await refundedEvents(refund.id)).toBe(1);
    expect(await statusChanged(order.id)).toBe(1);
  });

  it("P4B2-03b the realistic race: Paymob answers late, after stale recovery and the admin already confirmed it from the dashboard", async () => {
    const order = await paidOrder();
    let answer!: (r: Response) => void;
    refundReply = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    const request = paymob.refundTransaction(order.id);
    await new Promise((r) => setTimeout(r, 200));
    const [refund] = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refund.status).toBe(RefundStatus.PROCESSING);
    // the answer is slow: recovery marks it UNKNOWN, an admin sees the refund in Paymob and confirms it
    await paymob.recoverStaleRefunds(new Date(Date.now() + REFUND_STALE_PROCESSING_MS + 60_000));
    await paymob.resolveUnknownRefund(
      refund.id,
      { outcome: "CONFIRMED", note: "Seen in the Paymob dashboard", paymobReference: "554433", confirmVerified: true },
      undefined,
      order.id,
    );
    // now Paymob's answer arrives, with the same refund id
    answer(okRefund(554433));
    await expect(request).resolves.toMatchObject({ success: true, status: RefundStatus.CONFIRMED, replayed: true });
    expect((await state(order.id, refund.id)).refund).toBe(RefundStatus.CONFIRMED);
    expect(await refundedEvents(refund.id)).toBe(1);
    // the journal: claim, recovery's genuine "unknown" (stale_processing), the admin's confirmation; nothing from the late answer
    expect(await actions(order.id)).toEqual([
      REFUND_JOURNAL.claimed,
      REFUND_JOURNAL.unconfirmed,
      REFUND_JOURNAL.confirmed,
    ]);
    expect(await attemptUnconfirmed(order.id)).toHaveLength(0);
  });

  it("P4B2-03c the late answer names a DIFFERENT Paymob refund than the admin recorded: kept as a genuine discrepancy", async () => {
    const order = await paidOrder();
    let answer!: (r: Response) => void;
    refundReply = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    const request = paymob.refundTransaction(order.id);
    await new Promise((r) => setTimeout(r, 200));
    const [refund] = await db.refund.findMany({ where: { orderId: order.id } });
    await paymob.recoverStaleRefunds(new Date(Date.now() + REFUND_STALE_PROCESSING_MS + 60_000));
    await paymob.resolveUnknownRefund(
      refund.id,
      { outcome: "CONFIRMED", note: "Seen in the Paymob dashboard", paymobReference: "111111", confirmVerified: true },
      undefined,
      order.id,
    );
    answer(okRefund(222222));
    await expect(request).rejects.toMatchObject({ response: { code: "REFUND_OUTCOME_UNKNOWN" } });
    expect(await state(order.id, refund.id)).toMatchObject({
      refund: RefundStatus.CONFIRMED,
      paymobRefundId: "111111",
    }); // the decision is kept
    expect(await refundedEvents(refund.id)).toBe(1);
    const flagged = await attemptUnconfirmed(order.id);
    expect(flagged).toHaveLength(1);
    expect((flagged[0].changes as any).error).toContain("222222");
  });

  it("P4B2-04 a genuine failure (the confirmation transaction cannot be written): UNKNOWN, one accurate journal entry", async () => {
    const order = await paidOrder();
    fault = {
      model: "refund",
      method: "updateMany",
      when: (a) => a?.data?.status === RefundStatus.CONFIRMED,
      mode: "before",
      times: 1,
    };
    await expect(paymob.refundTransaction(order.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await db.refund.findMany({ where: { orderId: order.id } });
    expect(await state(order.id, refund.id)).toMatchObject({
      order: "PAID/PAID",
      refund: RefundStatus.UNKNOWN,
      paymobRefundId: null,
    });
    const flagged = await attemptUnconfirmed(order.id);
    expect(flagged).toHaveLength(1);
    expect((flagged[0].changes as any).error).toMatch(
      /Paymob accepted the refund \(id \d+\) but it could not be recorded: injected failure/,
    );
    expect(await refundedEvents(refund.id)).toBe(0);
    expect(await actions(order.id)).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.unconfirmed]);
  });

  it("P4B2-05 a genuine rollback after the event was written: nothing committed, UNKNOWN, one accurate journal entry", async () => {
    const order = await paidOrder();
    fault = {
      model: "agentOutbox",
      method: "create",
      when: (a) => a?.data?.type === "payment.refunded",
      mode: "after",
      times: 1,
    };
    await expect(paymob.refundTransaction(order.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await db.refund.findMany({ where: { orderId: order.id } });
    expect(await state(order.id, refund.id)).toMatchObject({ order: "PAID/PAID", refund: RefundStatus.UNKNOWN });
    expect(await refundedEvents(refund.id)).toBe(0);
    expect(await statusChanged(order.id)).toBe(0);
    expect(await attemptUnconfirmed(order.id)).toHaveLength(1);
    expect(await actions(order.id)).not.toContain(REFUND_JOURNAL.confirmed);
  });

  it("P4B2-05b no answer from Paymob (network error): UNKNOWN with its entry, unchanged by the fix", async () => {
    const order = await paidOrder();
    refundReply = async () => {
      throw new Error("socket hang up");
    };
    await expect(paymob.refundTransaction(order.id)).rejects.toMatchObject({
      response: { code: "REFUND_OUTCOME_UNKNOWN" },
    });
    const [refund] = await db.refund.findMany({ where: { orderId: order.id } });
    expect((await state(order.id, refund.id)).refund).toBe(RefundStatus.UNKNOWN);
    const flagged = await attemptUnconfirmed(order.id);
    expect(flagged).toHaveLength(1);
    expect((flagged[0].changes as any).error).toBe("socket hang up");
  });

  it("P4B2-06 repeated deliveries after a successful confirmation change nothing and write nothing", async () => {
    const order = await paidOrder();
    const key = `${tag}-repeat`;
    await paymob.refundTransaction(order.id, undefined, { idempotencyKey: key });
    const [refund] = await db.refund.findMany({ where: { orderId: order.id } });
    const calls = refundCalls;
    const before = await actions(order.id);
    expect(before).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.confirmed]);
    // the same request three more times (one of them concurrently with a late duplicate answer)
    const results = await Promise.all([
      paymob.refundTransaction(order.id, undefined, { idempotencyKey: key }),
      paymob.refundTransaction(order.id, undefined, { idempotencyKey: key }),
      confirm(await db.order.findUniqueOrThrow({ where: { id: order.id } }), refund.id, refund.paymobRefundId),
      paymob.refundTransaction(order.id, undefined, { idempotencyKey: key }),
    ]);
    expect(results.every((r) => r && (r as any).replayed === true)).toBe(true);
    // Paymob's refund-transaction callback, delivered twice: a refund is never a payment, so it is ignored
    const obj = {
      id: 991100,
      amount_cents: 10000,
      created_at: "2026-11-07T10:00:00",
      currency: "EGP",
      error_occured: false,
      has_parent_transaction: true,
      integration_id: 4242,
      is_3d_secure: false,
      is_auth: false,
      is_capture: false,
      is_refunded: true,
      is_standalone_payment: false,
      is_voided: false,
      order: { id: `po-${order.id}`, merchant_order_id: order.id }, // C-01: found by its signed Paymob order id, then ignored as a refund
      owner: 1,
      pending: false,
      source_data: { pan: "0000", sub_type: "MasterCard", type: "card" },
      success: true,
      special_reference: order.id,
    };
    for (let i = 0; i < 2; i++)
      await paymob.handleWebhook({ type: "TRANSACTION", obj }, paymob.calculateHmac({ obj })).catch(() => undefined);
    expect(refundCalls).toBe(calls);
    expect(await actions(order.id)).toEqual(before);
    expect(await state(order.id, refund.id)).toMatchObject({
      order: "REFUNDED/REFUNDED",
      refund: RefundStatus.CONFIRMED,
    });
    expect(await db.refund.count({ where: { orderId: order.id } })).toBe(1);
    expect(await refundedEvents(refund.id)).toBe(1);
    expect(await statusChanged(order.id)).toBe(1);
  });
});
