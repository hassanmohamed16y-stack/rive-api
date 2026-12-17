process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";
process.env.PAYMOB_PUBLIC_KEY = "egy_pk_test_fixture";
process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // C-01 gate (off by default); mocked Paymob only

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import { OrderStatus, PaymentStatus, PrismaClient, ProductStatus, Size } from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { OrdersService } from "../orders/orders.service";
import { PaymobService } from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 5B (C-01): the payment-to-order association on a real PostgreSQL (temporary database only).
 * Real AppModule, real orders / stock / outbox. Paymob is a fetch mock: the Create Intention
 * answers are fixtures, so this does NOT prove that Paymob's real `intention_order_id` equals the
 * webhook's `obj.order.id` (that stays UNVERIFIED until the sandbox run).
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type Row = Record<string, any>;

describeWithDatabase("Phase 5B Paymob order association (real PostgreSQL)", () => {
  const tag = `p5b${Date.now()}`;
  let app: INestApplication;
  let db: PrismaClient;
  let orders: OrdersService;
  let paymob: PaymobService;
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  const outbound: string[] = [];
  let paymobSeq = 61_000_000 + (Date.now() % 1_000_000) * 10;
  let txSeq = 71_000_000 + (Date.now() % 1_000_000) * 10;
  let intentionReply: () => Row = () => ({});

  async function variant(stock = 1, price = 100) {
    const v = await db.productVariant.create({
      data: { productId, sku: `${tag}-${variantIds.length}`, size: Size.M, price, stock },
    });
    variantIds.push(v.id);
    return v.id;
  }
  /** A PENDING card order; `session` adds what a completed Create Intention would have stored. */
  async function cardOrder(opts: { price?: number; session?: boolean; legacy?: boolean } = {}) {
    const variantId = await variant(1, opts.price ?? 100);
    const created = await orders.create({
      customerName: "QA Buyer",
      shippingAddress: "1 QA Street",
      shippingCity: cityLabel,
      shippingPhone: "01010000001",
      paymentMethod: "ONLINE",
      items: [{ productVariantId: variantId, quantity: 1 }],
    } as never);
    const paymobOrderId = opts.session === false || opts.legacy ? null : String(paymobSeq++);
    if (opts.session !== false) {
      await db.order.update({
        where: { id: created.id },
        data: { paymentSessionId: `sess-${created.id}`, paymobOrderId },
      });
    }
    return { id: created.id, orderNumber: created.orderNumber, variantId, paymobOrderId };
  }
  const txn = (o: { id: string; paymobOrderId: string | null }, over: Row = {}): Row => ({
    id: txSeq++,
    amount_cents: 10000,
    created_at: "2026-11-11T10:00:00",
    currency: "EGP",
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 4242,
    is_3d_secure: true,
    is_auth: false,
    is_capture: false,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: o.paymobOrderId, merchant_order_id: o.id },
    owner: 1,
    pending: false,
    source_data: { pan: "0000", sub_type: "MasterCard", type: "card" },
    success: true,
    special_reference: o.id,
    ...over,
  });
  const retarget = (obj: Row, ref: string): Row => ({
    ...obj,
    special_reference: ref,
    order: { ...obj.order, merchant_order_id: ref },
  });
  const deliver = (obj: Row, hmac = paymob.calculateHmac({ obj })) =>
    paymob.handleWebhook({ type: "TRANSACTION", obj }, hmac);
  const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
  const stockOf = async (id: string) => (await db.productVariant.findUniqueOrThrow({ where: { id } })).stock;
  const processedFor = (txId: unknown) =>
    db.processedPaymobEvent.count({ where: { paymobTransactionId: String(txId) } });
  const pending = async (...ids: string[]) => {
    for (const id of ids)
      expect(await row(id)).toMatchObject({
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
        paymobTransactionId: null,
      });
  };
  const outboxCount = async (orderId: string, type: string) =>
    (await db.agentOutbox.findMany({ where: { type } })).filter((e) => JSON.stringify(e.payload).includes(orderId))
      .length;
  const auditActions = async (entityType: string, entityId: string) =>
    (await db.auditLog.findMany({ where: { entityType, entityId }, orderBy: { createdAt: "asc" } })).map(
      (a) => a.action,
    );

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async (input: unknown) => {
      const url = String(input);
      outbound.push(url);
      if (url === "https://accept.paymob.com/v1/intention/") {
        return {
          ok: true,
          status: 200,
          json: async () => intentionReply(),
          text: async () => "",
        } as unknown as Response;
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
    await db.shippingZone.create({ data: { cityLabel, price: 0, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: `qa-product-${tag}`, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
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
      await db.processedPaymobEvent.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({
        where: {
          OR: [
            { entityId: { in: ids } },
            { entityType: "PaymobTransaction", entityId: { gte: "71000000", lte: "72000000" } },
          ],
        },
      });
      await db.agentOutbox
        .deleteMany({ where: { OR: ids.map((id) => ({ payload: { string_contains: id } })) } })
        .catch(() => undefined);
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
      await db.order.deleteMany({ where: { id: { in: ids } } });
      await db.productVariant.deleteMany({ where: { productId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.category.deleteMany({ where: { id: categoryId } });
      await db.shippingZone.deleteMany({ where: { cityLabel } });
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  describe("session creation stores the trusted id atomically", () => {
    const checkout = (id: string) => paymob.createCheckoutSession(id, { roleName: "full_admin" });

    it("P5B-F1 the intention_order_id, the intention id and the client secret are stored together, only for a PENDING order", async () => {
      const o = await cardOrder({ session: false });
      const orderId = String(paymobSeq++);
      intentionReply = () => ({
        id: 31_000_000 + Math.floor(Math.random() * 1e6),
        intention_order_id: Number(orderId),
        client_secret: `cs_${tag}_1`,
      });
      const res = await checkout(o.id);
      expect(res).toMatchObject({ sessionId: `cs_${tag}_1`, orderId: o.id });
      expect(await row(o.id)).toMatchObject({ paymentSessionId: `cs_${tag}_1`, paymobOrderId: orderId });
      expect(outbound).toContain("https://accept.paymob.com/v1/intention/");
      // asking again reuses the stored session without calling Paymob
      const before = outbound.length;
      await expect(checkout(o.id)).resolves.toMatchObject({ message: "Checkout session already exists." });
      expect(outbound.length).toBe(before);
    });

    it.each([
      ["missing", undefined],
      ["null", null],
      ["empty", ""],
      ["an object", { id: 5 }],
      ["a boolean", true],
    ])("P5B-F2 an intention_order_id that is %s stores nothing and returns no link", async (_label, value) => {
      const o = await cardOrder({ session: false });
      intentionReply = () => ({
        id: 31_500_000 + Math.floor(Math.random() * 1e6),
        client_secret: `cs_${tag}_bad`,
        ...(value === undefined ? {} : { intention_order_id: value }),
      });
      await expect(checkout(o.id)).rejects.toMatchObject({ response: { code: "PAYMOB_ORDER_ID_MISSING" } });
      expect(await row(o.id)).toMatchObject({ paymentSessionId: null, paymobIntentionId: null, paymobOrderId: null });
    });

    it("P5B-F3 the generic id alone is never promoted to the trusted order id", async () => {
      const o = await cardOrder({ session: false });
      intentionReply = () => ({ id: 424242, client_secret: `cs_${tag}_idonly` });
      await expect(checkout(o.id)).rejects.toBeDefined();
      expect(await row(o.id)).toMatchObject({ paymentSessionId: null, paymobOrderId: null });
    });

    it("P5B-F4 a Paymob order id already stored on another order is refused by the unique index; the second order keeps no session", async () => {
      const first = await cardOrder({ session: false });
      const second = await cardOrder({ session: false });
      const shared = paymobSeq++;
      intentionReply = () => ({
        id: 32_000_000 + Math.floor(Math.random() * 1e6),
        intention_order_id: shared,
        client_secret: `cs_${tag}_${Math.random()}`,
      });
      await checkout(first.id);
      await expect(checkout(second.id)).rejects.toBeDefined();
      expect(await row(second.id)).toMatchObject({
        paymentSessionId: null,
        paymobIntentionId: null,
        paymobOrderId: null,
      });
      expect(await row(first.id)).toMatchObject({ paymobOrderId: String(shared) });
    });

    it("P5B-F5 a session that predates the secure association is refused, not handed out again", async () => {
      const legacy = await cardOrder({ legacy: true });
      expect(await row(legacy.id)).toMatchObject({ paymentSessionId: `sess-${legacy.id}`, paymobOrderId: null });
      const before = outbound.length;
      await expect(checkout(legacy.id)).rejects.toMatchObject({ response: { code: "PAYMOB_SESSION_NOT_ASSOCIATED" } });
      expect(outbound.length).toBe(before);
    });

    it("P5B-F6 two simultaneous requests for one order leave exactly one stored session", async () => {
      const o = await cardOrder({ session: false });
      let n = 0;
      intentionReply = () => ({
        id: 33_000_000 + ++n,
        intention_order_id: paymobSeq++,
        client_secret: `cs_${tag}_race_${n}`,
      });
      const results = await Promise.allSettled([checkout(o.id), checkout(o.id), checkout(o.id)]);
      expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
      const stored = await row(o.id);
      expect(stored.paymentSessionId).toMatch(new RegExp(`^cs_${tag}_race_`));
      expect(stored.paymobOrderId).toMatch(/^\d+$/);
      for (const r of results)
        if (r.status === "fulfilled" && r.value.message === "Checkout session created successfully.")
          expect(r.value.sessionId).toBe(stored.paymentSessionId);
    });
  });

  describe("webhook association", () => {
    it("P5B-A same-total SUCCESS re-pointed at another pending order pays neither; the genuine delivery pays only its own", async () => {
      const a = await cardOrder();
      const b = await cardOrder(); // identical total (100.00), its own Paymob order id
      const t = txn(a);
      const hmac = paymob.calculateHmac({ obj: t });
      expect(paymob.calculateHmac({ obj: retarget(t, b.id) })).toBe(hmac);
      await expect(deliver(retarget(t, b.id), hmac)).resolves.toMatchObject({
        rejected: "unsigned_reference_mismatch",
        orderId: a.id,
      });
      await pending(a.id, b.id);
      expect(await processedFor(t.id)).toBe(0);
      expect(await auditActions("Order", a.id)).toContain("payment.paymob_webhook_rejected");
      await deliver(t, hmac);
      expect(await row(a.id)).toMatchObject({
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
        paymobTransactionId: String(t.id),
      });
      await pending(b.id);
      expect(await outboxCount(a.id, "payment.succeeded")).toBe(1);
      expect(await outboxCount(b.id, "payment.succeeded")).toBe(0);
    });

    it("P5B-B same-total FAILED transaction re-pointed at another pending order cancels neither and releases no stock", async () => {
      const a = await cardOrder();
      const b = await cardOrder();
      const t = txn(a, { success: false, error_occured: true });
      const hmac = paymob.calculateHmac({ obj: t });
      await deliver(retarget(t, b.id), hmac);
      await pending(a.id, b.id);
      expect(await stockOf(a.variantId)).toBe(0);
      expect(await stockOf(b.variantId)).toBe(0);
      expect(await outboxCount(b.id, "payment.failed")).toBe(0);
      await deliver(t, hmac); // the genuine failure is recorded for its own order only (P2-A-001: still pending)
      expect(await row(a.id)).toMatchObject({ status: OrderStatus.PENDING });
      expect(await stockOf(a.variantId)).toBe(0);
      expect(await outboxCount(a.id, "payment.failed")).toBe(1);
      await pending(b.id);
      expect(await stockOf(b.variantId)).toBe(0);
    });

    it("P5B-C a validly signed payload with an unknown order id changes nothing and keeps no processed row", async () => {
      const a = await cardOrder();
      const t = txn({ id: a.id, paymobOrderId: String(paymobSeq++) }); // an id no order stores, reference names order a
      const r = await deliver(t);
      expect(r).toMatchObject({ rejected: "signed_order_not_associated" });
      await pending(a.id);
      expect(await processedFor(t.id)).toBe(0);
      expect(await stockOf(a.variantId)).toBe(0);
      expect(await auditActions("PaymobTransaction", String(t.id))).toEqual(["payment.paymob_callback_unassociated"]);
      await deliver(t); // a retry does not duplicate the diagnostic
      expect(await auditActions("PaymobTransaction", String(t.id))).toHaveLength(1);
    });

    it.each([
      ["no order", undefined],
      ["an empty order", {}],
      ["a null id", { id: null }],
      ["an empty id", { id: "" }],
      ["an object id", { id: { x: 1 } }],
      ["a fractional id", { id: 1.5 }],
    ])("P5B-D a validly signed payload with %s changes nothing", async (_label, order) => {
      const a = await cardOrder();
      const r = await deliver(txn(a, { order }));
      expect(r).toMatchObject({ rejected: "signed_order_id_invalid" });
      await pending(a.id);
      expect(await stockOf(a.variantId)).toBe(0);
    });

    it("P5B-E a legacy order (paymobOrderId NULL) is never paid or cancelled through its unsigned reference; it is flagged for review", async () => {
      const legacy = await cardOrder({ legacy: true });
      const t = txn({ id: legacy.id, paymobOrderId: String(paymobSeq++) });
      await expect(deliver(t)).resolves.toMatchObject({ rejected: "signed_order_not_associated" });
      await pending(legacy.id);
      expect(await processedFor(t.id)).toBe(0);
      expect(await auditActions("Order", legacy.id)).toEqual(["payment.paymob_callback_needs_manual_review"]);
      const [diag] = await db.auditLog.findMany({ where: { entityType: "PaymobTransaction", entityId: String(t.id) } });
      expect(diag.changes).toMatchObject({
        legacyCandidate: { orderId: legacy.id, orderNumber: legacy.orderNumber, status: "PENDING" },
      });
      const f = txn({ id: legacy.id, paymobOrderId: String(paymobSeq++) }, { success: false, error_occured: true });
      await deliver(f);
      await pending(legacy.id);
      expect(await stockOf(legacy.variantId)).toBe(0); // not released
      // RIV-REV-026: an admin can no longer mark a CARD order PAID by a status change - only the provider's confirmation (or the
      // reconciliation) can. The unsigned legacy order stays PENDING and the refusal is explicit.
      await expect(orders.transitionStatus(legacy.id, OrderStatus.PAID)).rejects.toMatchObject({
        response: { code: "ONLINE_PAYMENT_REQUIRES_PROVIDER_CONFIRMATION" },
      });
      await pending(legacy.id);
    });

    it("P5B-G1 five identical valid deliveries at once: one payment, one processed row, one event", async () => {
      const a = await cardOrder();
      const t = txn(a);
      const hmac = paymob.calculateHmac({ obj: t });
      const results = await Promise.all(Array.from({ length: 5 }, () => deliver(t, hmac)));
      expect(results.filter((r: any) => r.message === "Webhook already processed.")).toHaveLength(4);
      expect(await row(a.id)).toMatchObject({ status: OrderStatus.PAID, paymobTransactionId: String(t.id) });
      expect(await processedFor(t.id)).toBe(1);
      expect(await outboxCount(a.id, "payment.succeeded")).toBe(1);
    });

    it("P5B-G2 the genuine delivery racing hostile copies aimed at same-total orders: only its own order is paid", async () => {
      const a = await cardOrder();
      const b = await cardOrder();
      const c = await cardOrder();
      const t = txn(a);
      const hmac = paymob.calculateHmac({ obj: t });
      await Promise.all([
        deliver(t, hmac),
        deliver(retarget(t, b.id), hmac),
        deliver(retarget(t, c.id), hmac),
        deliver(t, hmac),
        deliver(retarget(t, b.id), hmac),
      ]);
      expect(await row(a.id)).toMatchObject({ status: OrderStatus.PAID });
      await pending(b.id, c.id);
      expect(await outboxCount(a.id, "payment.succeeded")).toBe(1);
      expect(await processedFor(t.id)).toBe(1);
    });

    it("P5B-G3 two different transactions racing for two same-total orders each pay their own order", async () => {
      const a = await cardOrder();
      const b = await cardOrder();
      const ta = txn(a);
      const tb = txn(b);
      await Promise.all([
        deliver(ta),
        deliver(retarget(tb, a.id), paymob.calculateHmac({ obj: tb })),
        deliver(tb),
        deliver(retarget(ta, b.id), paymob.calculateHmac({ obj: ta })),
      ]);
      expect(await row(a.id)).toMatchObject({ status: OrderStatus.PAID, paymobTransactionId: String(ta.id) });
      expect(await row(b.id)).toMatchObject({ status: OrderStatus.PAID, paymobTransactionId: String(tb.id) });
    });

    it("P5B-G4 a delivery racing the order's expiry ends in exactly one consistent state, with stock accounted once", async () => {
      for (let i = 0; i < 6; i++) {
        const a = await cardOrder();
        const bystander = await cardOrder();
        await db.order.update({ where: { id: a.id }, data: { reservationExpiresAt: new Date(Date.now() - 1000) } });
        const t = txn(a);
        await Promise.allSettled([deliver(t), orders.expireOrder(a.id)]);
        const end = await row(a.id);
        if (end.status === OrderStatus.PAID) {
          expect(end).toMatchObject({ paymentStatus: PaymentStatus.PAID, paymobTransactionId: String(t.id) });
          expect(await stockOf(a.variantId)).toBe(0); // sold stays sold
        } else {
          // expired first: the money is flagged for a person, never silently lost or marked paid
          expect(end).toMatchObject({ status: OrderStatus.EXPIRED, paymentStatus: PaymentStatus.PENDING });
          expect(await stockOf(a.variantId)).toBe(1);
          await deliver(t); // Paymob re-delivers; the outcome is stable
          expect(await row(a.id)).toMatchObject({ status: OrderStatus.EXPIRED, paymobTransactionId: String(t.id) });
          expect(await auditActions("Order", a.id)).toContain("payment.received_for_closed_order");
        }
        expect(await processedFor(t.id)).toBe(1);
        await pending(bystander.id);
      }
    });

    it("P5B-G5 a cancelled order is flagged for review and never paid, even when a hostile copy aims at it", async () => {
      const a = await cardOrder();
      const b = await cardOrder();
      await orders.transitionStatus(a.id, OrderStatus.CANCELLED);
      const t = txn(a);
      const hmac = paymob.calculateHmac({ obj: t });
      await deliver(retarget(t, b.id), hmac);
      await pending(b.id);
      await deliver(t, hmac);
      expect(await row(a.id)).toMatchObject({
        status: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.PENDING,
        paymobTransactionId: String(t.id),
      });
    });

    it('P5B-H the gate: while PAYMOB_CARD_PAYMENTS_ENABLED is not "true" nothing is read or written and Paymob is asked to retry', async () => {
      const a = await cardOrder();
      const t = txn(a);
      // Created while card payment was on: a card order can no longer be created with the gate closed.
      const spare = await cardOrder({ session: false });
      process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "false";
      try {
        await expect(deliver(t)).rejects.toMatchObject({
          status: 503,
          response: { code: "PAYMOB_CARD_PAYMENTS_DISABLED" },
        });
        await expect(paymob.createCheckoutSession(spare.id, { roleName: "full_admin" })).rejects.toMatchObject({
          status: 503,
        });
      } finally {
        process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
      }
      await pending(a.id);
      expect(await processedFor(t.id)).toBe(0);
      await deliver(t); // enabled again: the same delivery is processed normally
      expect(await row(a.id)).toMatchObject({ status: OrderStatus.PAID });
    });
  });

  it("P5B-S a card payment rule is stored in the database: Order.paymobOrderId is unique and optional (migration 20261106120000)", async () => {
    const a = await cardOrder({ session: false });
    const b = await cardOrder({ session: false });
    const id = String(paymobSeq++);
    await db.order.update({ where: { id: a.id }, data: { paymobOrderId: id } });
    await expect(db.order.update({ where: { id: b.id }, data: { paymobOrderId: id } })).rejects.toMatchObject({
      code: "P2002",
    });
    expect((await row(b.id)).paymobOrderId).toBeNull();
  });
});
