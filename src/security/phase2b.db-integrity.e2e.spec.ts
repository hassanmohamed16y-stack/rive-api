process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // C-01 gate (off by default)
process.env.PAYMOB_API_KEY = "test-only-api-key";
process.env.TWO_FACTOR_ENCRYPTION_KEY = "b".repeat(64); // test-only 32-byte key

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import { generateTotpCode } from "../auth/utils/totp.util";
import * as bcrypt from "bcrypt";
import {
  CouponType,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PrismaClient,
  ProductStatus,
  Size,
  UserRole,
} from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { CartSessionsService } from "../cart-sessions/cart-sessions.service";
import { OrdersService } from "../orders/orders.service";
import { PaymobService, REFUND_JOURNAL } from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 2B: database integrity on a real PostgreSQL (temporary QA database only).
 * Real AppModule wiring; every outbound HTTP call (Paymob, e-mail, Meta, Telegram, ...) is
 * intercepted by a fetch mock, so nothing leaves the machine. Synthetic data, tagged and removed.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("Phase 2B database integrity (real PostgreSQL)", () => {
  const tag = `p2b${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let orders: OrdersService;
  let paymob: PaymobService;
  let carts: CartSessionsService;
  let adminToken = "";
  let customerAToken = "";
  let customerAId = "";
  let customerBId = "";
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const couponIds: string[] = [];
  const outbound: string[] = [];
  const realFetch = global.fetch;
  // Paymob refund ids are unique (Refund.paymobRefundId is unique since Phase 2C), so the mock hands out new ones.
  let refundSeq = 0;
  const okRefund = async () =>
    ({ ok: true, json: async () => ({ id: `${Date.now()}-${++refundSeq}` }) }) as unknown as Response;
  let refundReply: () => Promise<Response> = okRefund;

  const phone = (n: number) => `0101${String(n).padStart(7, "0")}`;
  const order = (variantId: string, extra: Record<string, unknown> = {}) => ({
    customerName: "QA Buyer",
    shippingAddress: "1 QA Street",
    shippingCity: cityLabel,
    shippingPhone: phone(1),
    paymentMethod: "ONLINE",
    items: [{ productVariantId: variantId, quantity: 1 }],
    ...extra,
  });
  async function variant(stock: number, price = 100) {
    const v = await db.productVariant.create({
      data: { productId, sku: `${tag}-${variantIds.length}`, size: Size.M, price, stock },
    });
    variantIds.push(v.id);
    return v.id;
  }
  /** A card order with a Paymob session, as createCheckoutSession leaves it (Paymob not called). */
  async function cardOrder(stock = 1, price = 100, extra: Record<string, unknown> = {}) {
    const id = await variant(stock, price);
    const created = await orders.create(order(id, extra) as never);
    // C-01: the session also stores the Paymob order id (intention_order_id) the webhook is matched by
    const paymobOrderId = String(paymobOrderSeq++);
    await db.order.update({
      where: { id: created.id },
      data: { paymentSessionId: `sess-${created.id}`, paymobOrderId },
    });
    paymobOrderIds.set(created.id, paymobOrderId);
    return { order: created, variantId: id };
  }
  let paymobOrderSeq = 41_000_000 + (Date.now() % 1_000_000) * 10;
  const paymobOrderIds = new Map<string, string>();
  function txn(orderId: string, over: Record<string, unknown> = {}) {
    return {
      id: Math.floor(Math.random() * 1e9),
      amount_cents: 10000,
      created_at: "2026-11-06T10:00:00",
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
      order: { id: Number(paymobOrderIds.get(orderId) ?? 0) || 777, merchant_order_id: orderId },
      owner: 1,
      pending: false,
      source_data: { pan: "0000", sub_type: "MasterCard", type: "card" },
      success: true,
      special_reference: orderId,
      ...over,
    };
  }
  const deliver = (obj: Record<string, unknown>, hmac = paymob.calculateHmac({ obj })) =>
    paymob.handleWebhook({ type: "TRANSACTION", obj }, hmac);
  const stockOf = async (id: string) => (await db.productVariant.findUniqueOrThrow({ where: { id } })).stock;
  const outboxFor = async (orderId: string, type?: string) =>
    (await db.agentOutbox.findMany()).filter(
      (e) => JSON.stringify(e.payload).includes(orderId) && (!type || e.type === type),
    );

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async (input: unknown) => {
      const url = String(input);
      outbound.push(url);
      if (url.includes("void_refund/refund")) return refundReply();
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as typeof fetch;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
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
    carts = moduleRef.get(CartSessionsService);
    const auth = moduleRef.get(AuthService);

    const hash = await bcrypt.hash(password, 4);
    let fullAdmin = await db.role.findUnique({ where: { name: "full_admin" } });
    if (!fullAdmin) fullAdmin = await db.role.create({ data: { name: "full_admin", label: "Full Admin" } });
    await db.user.create({
      data: {
        email: `${tag}-admin@example.com`,
        fullName: "QA Admin",
        passwordHash: hash,
        role: UserRole.ADMIN,
        roleId: fullAdmin.id,
      },
    });
    customerAId = (
      await db.user.create({
        data: { email: `${tag}-a@example.com`, fullName: "QA A", passwordHash: hash, role: UserRole.CUSTOMER },
      })
    ).id;
    customerBId = (
      await db.user.create({
        data: { email: `${tag}-b@example.com`, fullName: "QA B", passwordHash: hash, role: UserRole.CUSTOMER },
      })
    ).id;
    adminToken = ((await auth.login({ email: `${tag}-admin@example.com`, password })) as { accessToken: string })
      .accessToken;
    customerAToken = ((await auth.login({ email: `${tag}-a@example.com`, password })) as { accessToken: string })
      .accessToken;
    await db.shippingZone.create({ data: { cityLabel, price: 0, isActive: true } });
    await db.siteSettings.upsert({
      where: { id: "default" },
      update: { codEnabled: true },
      create: { id: "default", codEnabled: true },
    });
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
      await db.refund.deleteMany({ where: { orderId: { in: ids } } }); // FK RESTRICT: refunds first
      await db.processedPaymobEvent.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await db.agentOutbox
        .deleteMany({ where: { OR: ids.map((id) => ({ payload: { string_contains: id } })) } })
        .catch(() => undefined);
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
      await db.order.deleteMany({ where: { id: { in: ids } } });
      await db.cartSession.deleteMany({ where: { customerId: { in: [customerAId, customerBId] } } });
      await db.coupon.deleteMany({ where: { id: { in: couponIds } } });
      await db.productVariant.deleteMany({ where: { productId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.category.deleteMany({ where: { id: categoryId } });
      await db.shippingZone.deleteMany({ where: { cityLabel } });
      const users = (await db.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await db.refreshToken.deleteMany({ where: { userId: { in: users } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  describe("A. schema constraints enforced by PostgreSQL", () => {
    it("DB-A1 idempotencyKey and paymobTransactionId are unique; OrderItem requires a real order", async () => {
      const { order: o } = await cardOrder();
      await expect(
        db.order.update({ where: { id: o.id }, data: { paymobTransactionId: "dup-tx" } }),
      ).resolves.toBeDefined();
      const { order: o2 } = await cardOrder();
      await expect(
        db.order.update({ where: { id: o2.id }, data: { paymobTransactionId: "dup-tx" } }),
      ).rejects.toMatchObject({ code: "P2002" });
      await expect(
        db.processedPaymobEvent.create({ data: { paymobTransactionId: `${tag}-e`, eventType: "T" } }),
      ).resolves.toBeDefined();
      await expect(
        db.processedPaymobEvent.create({ data: { paymobTransactionId: `${tag}-e`, eventType: "T" } }),
      ).rejects.toMatchObject({ code: "P2002" });
      await expect(
        db.orderItem.create({
          data: { orderId: "no-such-order", productVariantId: variantIds[0], quantity: 1, unitPrice: 1, totalPrice: 1 },
        }),
      ).rejects.toMatchObject({ code: "P2003" });
      await db.processedPaymobEvent.deleteMany({ where: { paymobTransactionId: `${tag}-e` } });
    });

    it("DB-A2 (finding) ProductVariant.colorHex has no database default although schema.prisma declares one", async () => {
      const v = await db.productVariant.create({
        data: { productId, sku: `${tag}-color`, size: Size.S, price: 1, stock: 0 },
      });
      variantIds.push(v.id);
      // Documents the drift found by `prisma migrate diff`: no migration added DEFAULT '#945958'.
      expect([null, "#945958"]).toContain(v.colorHex);
      const raw = await db.$queryRaw<
        Array<{ d: string | null }>
      >`SELECT column_default AS d FROM information_schema.columns WHERE table_name = 'ProductVariant' AND column_name = 'colorHex'`;
      expect(raw[0].d).toBeNull();
    });
  });

  describe("B/C. transactions and concurrency", () => {
    it("DB-C1 the same idempotency key from the same buyer, sent twice at once, creates ONE order and takes stock once", async () => {
      const id = await variant(5);
      const key = `${tag}-idem-same-0000`;
      const results = await Promise.allSettled([
        orders.create(order(id, { idempotencyKey: key }) as never),
        orders.create(order(id, { idempotencyKey: key }) as never),
      ]);
      const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ id: string }>[];
      expect(new Set(ok.map((r) => r.value.id)).size).toBe(1);
      expect(await db.order.count({ where: { idempotencyKey: key } })).toBe(1);
      expect(await stockOf(id)).toBe(4);
    });

    it("DB-C2 the same key from a different phone never returns the first buyer's order", async () => {
      const id = await variant(5);
      const key = `${tag}-idem-other-000`;
      const first = await orders.create(order(id, { idempotencyKey: key }) as never);
      await expect(
        orders.create(order(id, { idempotencyKey: key, shippingPhone: phone(2) }) as never),
      ).rejects.toMatchObject({ status: 409 });
      expect(first.guestAccessToken).toBeTruthy();
      expect(await stockOf(id)).toBe(4);
    });

    it("DB-C3 twenty buyers for three units: three orders, stock exactly zero, never negative", async () => {
      const id = await variant(3);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => orders.create(order(id, { shippingPhone: phone(100 + i) }) as never)),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
      expect(await stockOf(id)).toBe(0);
    });

    it("DB-C4 a coupon with usageLimit 2 under 8 concurrent checkouts is used exactly twice", async () => {
      const id = await variant(20);
      const c = await db.coupon.create({
        data: { code: `${tag}C`.toUpperCase(), type: CouponType.FIXED, value: 10, usageLimit: 2, isActive: true },
      });
      couponIds.push(c.id);
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) =>
          orders.create(order(id, { couponCode: c.code, shippingPhone: phone(200 + i) }) as never),
        ),
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      expect(ok).toBe(2);
      expect((await db.coupon.findUniqueOrThrow({ where: { id: c.id } })).usageCount).toBe(2);
      expect(await stockOf(id)).toBe(20 - ok); // failed checkouts gave their reserved units back
    });

    it("DB-C5 a failing line rolls back the whole order (stock and coupon untouched)", async () => {
      const ok = await variant(5);
      const none = await variant(0);
      const c = await db.coupon.create({
        data: { code: `${tag}R`.toUpperCase(), type: CouponType.FIXED, value: 1, usageLimit: 5, isActive: true },
      });
      couponIds.push(c.id);
      await expect(
        orders.create({
          ...order(ok),
          couponCode: c.code,
          items: [
            { productVariantId: ok, quantity: 2 },
            { productVariantId: none, quantity: 1 },
          ],
        } as never),
      ).rejects.toBeDefined();
      expect(await stockOf(ok)).toBe(5);
      expect((await db.coupon.findUniqueOrThrow({ where: { id: c.id } })).usageCount).toBe(0);
    });

    it("DB-C6 a cancelled order returns its stock and coupon usage exactly once, even if cancelled twice at once", async () => {
      const id = await variant(2);
      const c = await db.coupon.create({
        data: { code: `${tag}X`.toUpperCase(), type: CouponType.FIXED, value: 1, usageLimit: 5, isActive: true },
      });
      couponIds.push(c.id);
      const o = await orders.create(order(id, { couponCode: c.code }) as never);
      await Promise.allSettled([orders.cancelByOrderNumber(o.orderNumber), orders.cancelByOrderNumber(o.orderNumber)]);
      expect(await stockOf(id)).toBe(2);
      expect((await db.coupon.findUniqueOrThrow({ where: { id: c.id } })).usageCount).toBe(0);
    });
  });

  describe("PAY. Paymob webhook on PostgreSQL (Paymob mocked)", () => {
    it("DB-P1 a matching signed success pays the order once: one processed row, one payment.succeeded event", async () => {
      const { order: o, variantId } = await cardOrder();
      const t = txn(o.id);
      await deliver(t);
      const saved = await db.order.findUniqueOrThrow({ where: { id: o.id } });
      expect(saved).toMatchObject({
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
        paymobTransactionId: String(t.id),
      });
      expect(await db.processedPaymobEvent.count({ where: { paymobTransactionId: String(t.id) } })).toBe(1);
      expect(await outboxFor(o.id, "payment.succeeded")).toHaveLength(1);
      expect(await stockOf(variantId)).toBe(0);
    });

    it("DB-P2 ten concurrent deliveries of one transaction: paid once, one row, one event", async () => {
      const { order: o } = await cardOrder();
      const t = txn(o.id);
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => deliver(t)));
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      expect(await db.processedPaymobEvent.count({ where: { paymobTransactionId: String(t.id) } })).toBe(1);
      expect(await outboxFor(o.id, "payment.succeeded")).toHaveLength(1);
    });

    it("DB-P3 webhook success racing a customer cancel never ends PAID with stock returned (15 rounds)", async () => {
      for (let i = 0; i < 15; i += 1) {
        const { order: o, variantId } = await cardOrder();
        await Promise.allSettled([deliver(txn(o.id)), orders.cancelByOrderNumber(o.orderNumber)]);
        const saved = await db.order.findUniqueOrThrow({ where: { id: o.id } });
        const stock = await stockOf(variantId);
        if (saved.status === OrderStatus.PAID) expect(stock).toBe(0);
        else expect([saved.status, stock]).toEqual([OrderStatus.CANCELLED, 1]);
      }
    });

    it("DB-P4 pending then success (same transaction id) pays the order; pending alone changes nothing", async () => {
      const { order: o, variantId } = await cardOrder();
      const t = txn(o.id);
      await deliver({ ...t, success: false, pending: true });
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: OrderStatus.PENDING });
      expect(await db.processedPaymobEvent.count({ where: { paymobTransactionId: String(t.id) } })).toBe(0);
      expect(await stockOf(variantId)).toBe(0);
      await deliver(t);
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: OrderStatus.PAID });
    });

    it("DB-P5 a definitive failure keeps the order pending and stock reserved, once, even if delivered twice (P2-A-001)", async () => {
      const { order: o, variantId } = await cardOrder();
      const t = txn(o.id, { success: false, error_occured: true });
      await deliver(t);
      await deliver(t);
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
        status: OrderStatus.PENDING,
      });
      expect(await stockOf(variantId)).toBe(0);
      expect(await outboxFor(o.id, "payment.failed")).toHaveLength(1);
    });

    it("DB-P6 a signed transaction re-pointed at another order, wrong amount or wrong currency changes nothing and stores no row", async () => {
      const { order: small } = await cardOrder(1, 100);
      const { order: big } = await cardOrder(1, 5000);
      const t = txn(small.id);
      const hmac = paymob.calculateHmac({ obj: t });
      await deliver(
        { ...t, special_reference: big.id, order: { ...(t.order as object), merchant_order_id: big.id } },
        hmac,
      );
      await deliver(txn(small.id, { amount_cents: 1 }));
      await deliver(txn(small.id, { currency: "USD" }));
      for (const id of [small.id, big.id])
        expect(await db.order.findUniqueOrThrow({ where: { id } })).toMatchObject({
          status: OrderStatus.PENDING,
          paymentStatus: PaymentStatus.PENDING,
        });
      expect(await db.processedPaymobEvent.count({ where: { orderId: { in: [small.id, big.id] } } })).toBe(0);
      expect(
        await db.auditLog.count({
          where: { entityId: { in: [small.id, big.id] }, action: "payment.paymob_webhook_rejected" },
        }),
      ).toBe(3);
      await deliver(t, hmac); // the genuine delivery still works afterwards
      expect(await db.order.findUniqueOrThrow({ where: { id: small.id } })).toMatchObject({ status: OrderStatus.PAID });
    });

    it("DB-P7 the signed webhook over HTTP (raw body) pays a matching order; a bad signature is 400", async () => {
      const { order: o } = await cardOrder();
      const t = txn(o.id);
      const body = { type: "TRANSACTION", obj: t };
      const bad = await request(server)
        .post("/api/v1/payments/paymob-webhook?hmac=" + "0".repeat(128))
        .set("Content-Type", "application/json")
        .send(JSON.stringify(body));
      expect(bad.status).toBe(400);
      const ok = await request(server)
        .post(`/api/v1/payments/paymob-webhook?hmac=${paymob.calculateHmac(body)}`)
        .set("Content-Type", "application/json")
        .send(JSON.stringify(body));
      expect(ok.status).toBe(200);
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: OrderStatus.PAID });
    });
  });

  describe("RF. refunds on PostgreSQL (Paymob mocked)", () => {
    async function paidOrder() {
      const { order: o } = await cardOrder();
      await deliver(txn(o.id));
      return o;
    }

    it("DB-R1 five concurrent refunds call Paymob once and journal one claim", async () => {
      const o = await paidOrder();
      const before = outbound.filter((u) => u.includes("void_refund")).length;
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => paymob.refundTransaction(o.id)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(outbound.filter((u) => u.includes("void_refund")).length - before).toBe(1);
      expect(await db.auditLog.count({ where: { entityId: o.id, action: REFUND_JOURNAL.claimed } })).toBe(1);
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: OrderStatus.REFUNDED });
    });

    it("DB-R2 amounts above the total or not positive are refused before any claim", async () => {
      const o = await paidOrder();
      await expect(paymob.refundTransaction(o.id, 100.01)).rejects.toThrow(/not more than the order total/);
      await expect(paymob.refundTransaction(o.id, -1)).rejects.toThrow(/Refund amount/);
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: OrderStatus.PAID });
      expect(await db.auditLog.count({ where: { entityId: o.id, action: REFUND_JOURNAL.claimed } })).toBe(0);
    });

    it("DB-R3 Paymob refusing the refund puts the order back to PAID and journals released", async () => {
      const o = await paidOrder();
      refundReply = async () => ({ ok: false, status: 400, text: async () => "refused" }) as unknown as Response;
      await expect(paymob.refundTransaction(o.id)).rejects.toThrow("Failed to process refund with Paymob");
      refundReply = okRefund;
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
      });
      expect(
        (
          await db.auditLog.findMany({
            where: { entityId: o.id, action: { startsWith: "payment.refund_" } },
            orderBy: { createdAt: "asc" },
          })
        ).map((e) => e.action),
      ).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.released]);
    });

    it("DB-R4 an unknown outcome is not marked refunded (order stays PAID) and is listed by reconcile as unconfirmed (F-04, BL-01)", async () => {
      const o = await paidOrder();
      refundReply = async () => {
        throw new Error("socket hang up");
      };
      await expect(paymob.refundTransaction(o.id)).rejects.toThrow(/Check the Paymob dashboard/);
      refundReply = okRefund;
      expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
      });
      expect((await paymob.findUnconfirmedRefunds()).map((r) => r.orderId)).toContain(o.id);
      // and it cannot be refunded again until someone checks Paymob
      await expect(paymob.refundTransaction(o.id)).rejects.toMatchObject({
        response: { code: "REFUND_OUTCOME_UNKNOWN" },
      });
    });

    it("DB-R5 the admin refund endpoint over HTTP refunds once; a customer is refused", async () => {
      const o = await paidOrder();
      const customer = await request(server)
        .post(`/api/v1/admin/orders/${o.id}/refund`)
        .set("Authorization", `Bearer ${customerAToken}`)
        .send({});
      expect(customer.status).toBe(403);
      const admin = await request(server)
        .post(`/api/v1/admin/orders/${o.id}/refund`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({});
      expect(admin.status).toBeLessThan(300);
      const again = await request(server)
        .post(`/api/v1/admin/orders/${o.id}/refund`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({});
      expect(again.status).toBe(400);
    });
  });

  describe("D. ownership and exposure over HTTP", () => {
    it("DB-D1 a logged-in customer's order belongs to them; other customers and guests get 404", async () => {
      const id = await variant(3);
      const created = await request(server)
        .post("/api/v1/orders")
        .set("Authorization", `Bearer ${customerAToken}`)
        .send(order(id, { paymentMethod: "COD" }));
      expect(created.status).toBe(201);
      expect((await db.order.findUniqueOrThrow({ where: { id: created.body.id } })).userId).toBe(customerAId);
      const bToken = (
        (await app.get(AuthService).login({ email: `${tag}-b@example.com`, password })) as { accessToken: string }
      ).accessToken;
      expect(
        (
          await request(server)
            .get(`/api/v1/orders/${created.body.orderNumber}`)
            .set("Authorization", `Bearer ${customerAToken}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(server)
            .get(`/api/v1/orders/${created.body.orderNumber}`)
            .set("Authorization", `Bearer ${bToken}`)
        ).status,
      ).toBe(404);
      expect((await request(server).get(`/api/v1/orders/${created.body.orderNumber}`)).status).toBe(404);
    });

    it("DB-D2 a guest token opens only its own order", async () => {
      const id = await variant(3);
      const a = await request(server)
        .post("/api/v1/orders")
        .send(order(id, { paymentMethod: "COD", shippingPhone: phone(300) }));
      const b = await request(server)
        .post("/api/v1/orders")
        .send(order(id, { paymentMethod: "COD", shippingPhone: phone(301) }));
      expect(
        (
          await request(server)
            .get(`/api/v1/orders/${a.body.orderNumber}`)
            .set("X-Order-Access-Token", a.body.guestAccessToken)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(server)
            .get(`/api/v1/orders/${b.body.orderNumber}`)
            .set("X-Order-Access-Token", a.body.guestAccessToken)
        ).status,
      ).toBe(404);
      expect(
        (
          await request(server)
            .post(`/api/v1/orders/${b.body.orderNumber}/cancel`)
            .set("X-Order-Access-Token", a.body.guestAccessToken)
        ).status,
      ).toBe(404);
    });

    it("DB-D3 HTTP idempotency: same key and buyer returns the same order; another phone gets 409 with no order data", async () => {
      const id = await variant(3);
      const key = `${tag}-http-idem-0000`;
      const first = await request(server)
        .post("/api/v1/orders")
        .send(order(id, { paymentMethod: "COD", idempotencyKey: key, shippingPhone: phone(400) }));
      const retry = await request(server)
        .post("/api/v1/orders")
        .send(order(id, { paymentMethod: "COD", idempotencyKey: key, shippingPhone: phone(400) }));
      const other = await request(server)
        .post("/api/v1/orders")
        .send(order(id, { paymentMethod: "COD", idempotencyKey: key, shippingPhone: phone(401) }));
      expect(retry.body.id).toBe(first.body.id);
      expect(other.status).toBe(409);
      expect(JSON.stringify(other.body)).not.toContain(first.body.guestAccessToken);
      expect(
        (
          await request(server)
            .post("/api/v1/orders")
            .send(order(id, { paymentMethod: "COD", idempotencyKey: "short" }))
        ).status,
      ).toBe(400);
    });

    it("DB-D4 cart sync: owners update their own cart; another account gets a new cart", async () => {
      const mine = await carts.syncCart({ items: [{ variantId: "x", quantity: 1 }] } as never, customerAId);
      const hijack = await carts.syncCart({ sessionId: mine.id, items: [] } as never, customerBId);
      expect(hijack.id).not.toBe(mine.id);
      expect((await db.cartSession.findUniqueOrThrow({ where: { id: mine.id } })).customerId).toBe(customerAId);
    });
  });

  describe("H. account flows over HTTP", () => {
    async function newUser(kind: "admin" | "customer") {
      const email = `${tag}-${kind}-${Math.random().toString(36).slice(2, 8)}@example.com`;
      const fullAdmin = await db.role.findUniqueOrThrow({ where: { name: "full_admin" } });
      await db.user.create({
        data: {
          email,
          fullName: "QA",
          passwordHash: await bcrypt.hash(password, 4),
          role: kind === "admin" ? UserRole.ADMIN : UserRole.CUSTOMER,
          ...(kind === "admin" ? { roleId: fullAdmin.id } : {}),
        },
      });
      return email;
    }
    const login = (email: string, pw = password) =>
      request(server).post("/api/v1/auth/login").send({ email, password: pw });

    it("DB-H1 forgot -> reset password: new password works, old fails, token is single-use, sessions revoked", async () => {
      const email = await newUser("customer");
      const before = (await login(email)).body;
      const forgot = await request(server).post("/api/v1/auth/forgot-password").send({ email });
      expect(forgot.status).toBe(200);
      const unknown = await request(server)
        .post("/api/v1/auth/forgot-password")
        .send({ email: `${tag}-nobody@example.com` });
      expect(unknown.body.message).toBe(forgot.body.message);
      const token = forgot.body.token; // returned only in test/development environments
      expect(token).toBeTruthy();
      const user = await db.user.findUniqueOrThrow({ where: { email } });
      expect(user.passwordResetToken).not.toBe(token); // stored hashed
      expect(
        (await request(server).post("/api/v1/auth/reset-password").send({ token, newPassword: "NewPassword456!" }))
          .status,
      ).toBe(200);
      expect(
        (await request(server).post("/api/v1/auth/reset-password").send({ token, newPassword: "Another789!" })).status,
      ).toBe(400);
      expect((await login(email)).status).toBe(401);
      expect((await login(email, "NewPassword456!")).status).toBeLessThan(300);
      expect(
        (await request(server).post("/api/v1/auth/refresh").send({ refreshToken: before.refreshToken })).status,
      ).toBe(401);
    });

    it("DB-H2 change password needs the current one and revokes other sessions", async () => {
      const email = await newUser("customer");
      const s1 = (await login(email)).body;
      const s2 = (await login(email)).body;
      expect(
        (
          await request(server)
            .post("/api/v1/auth/change-password")
            .set("Authorization", `Bearer ${s1.accessToken}`)
            .send({ currentPassword: "Wrong123!", newPassword: "Changed123!" })
        ).status,
      ).toBeGreaterThanOrEqual(400);
      expect(
        (
          await request(server)
            .post("/api/v1/auth/change-password")
            .set("Authorization", `Bearer ${s1.accessToken}`)
            .send({ currentPassword: password, newPassword: "Changed123!" })
        ).status,
      ).toBe(200);
      expect((await request(server).post("/api/v1/auth/refresh").send({ refreshToken: s2.refreshToken })).status).toBe(
        401,
      );
      expect((await login(email, "Changed123!")).status).toBeLessThan(300);
    });

    it("DB-H3 2FA: setup -> enable -> login needs the code; replayed code and reused recovery code are refused", async () => {
      const email = await newUser("admin");
      const t = (await login(email)).body.accessToken;
      const setup = await request(server)
        .post("/api/v1/auth/2fa/setup")
        .set("Authorization", `Bearer ${t}`)
        .send({ password }); // P2b-S2-10: enrolment re-checks the current password
      expect(setup.status).toBe(201);
      const stored = await db.user.findUniqueOrThrow({ where: { email } });
      expect(stored.twoFactorSecretEnc).toBeTruthy();
      expect(stored.twoFactorSecretEnc).not.toContain(setup.body.secret); // encrypted at rest
      const enable = await request(server)
        .post("/api/v1/auth/2fa/enable")
        .set("Authorization", `Bearer ${t}`)
        .send({ code: generateTotpCode(setup.body.secret), password });
      expect(enable.status).toBe(201);
      const recovery: string[] = enable.body.recoveryCodes;
      expect(recovery.length).toBeGreaterThan(0);

      const step1 = await login(email);
      expect(step1.body).toMatchObject({ twoFactorRequired: true });
      expect(step1.body.accessToken).toBeUndefined();
      const nextCode = generateTotpCode(setup.body.secret, Date.now() + 30_000);
      const ok = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: step1.body.twoFactorToken, code: nextCode });
      expect(ok.status).toBe(200);
      expect(ok.body.accessToken).toBeTruthy();
      const replay = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: (await login(email)).body.twoFactorToken, code: nextCode });
      expect(replay.status).toBeGreaterThanOrEqual(400);

      const viaRecovery = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: (await login(email)).body.twoFactorToken, code: recovery[0] });
      expect(viaRecovery.status).toBe(200);
      const recoveryAgain = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: (await login(email)).body.twoFactorToken, code: recovery[0] });
      expect(recoveryAgain.status).toBeGreaterThanOrEqual(400);
      const me = await request(server).get("/api/v1/auth/me").set("Authorization", `Bearer ${ok.body.accessToken}`);
      expect(me.body).not.toHaveProperty("twoFactorSecretEnc");
      expect(me.body.twoFactorEnabledAt).toBeTruthy();
    });

    it("DB-H4 coupons/validate and cart/sync over HTTP validate input and stay owner-scoped", async () => {
      const c = await db.coupon.create({
        data: { code: `${tag}V`.toUpperCase(), type: CouponType.PERCENTAGE, value: 10, isActive: true },
      });
      couponIds.push(c.id);
      const ok = await request(server)
        .post("/api/v1/coupons/validate")
        .send({ code: c.code.toLowerCase(), subtotal: 200 });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ valid: true, discountAmount: 20 });
      expect(
        (await request(server).post("/api/v1/coupons/validate").send({ code: "NOPE-NOT-REAL", subtotal: 200 })).status,
      ).toBe(400);
      expect(
        (await request(server).post("/api/v1/coupons/validate").send({ code: c.code, subtotal: 200, discount: 999 }))
          .status,
      ).toBe(400);

      const guestCart = await request(server)
        .post("/api/v1/cart/sync")
        .send({ items: [{ variantId: "v", quantity: 1 }] });
      expect(guestCart.status).toBe(201);
      expect(Object.keys(guestCart.body).sort()).toEqual(["id", "lastActivityAt"]);
      const hijack = await request(server)
        .post("/api/v1/cart/sync")
        .set("Authorization", `Bearer ${customerAToken}`)
        .send({ sessionId: guestCart.body.id, items: [] });
      expect(hijack.body.id).not.toBe(guestCart.body.id);
      const tooMany = await request(server)
        .post("/api/v1/cart/sync")
        .send({ items: Array.from({ length: 101 }, () => ({})) });
      expect(tooMany.status).toBe(400);
      await db.cartSession.deleteMany({ where: { id: { in: [guestCart.body.id, hijack.body.id] } } });
    });
  });

  describe("E. data integrity after everything above", () => {
    it("DB-E1 no negative stock, coupon counts match orders, PAID card orders have a transaction id, no duplicate processed rows", async () => {
      expect(await db.productVariant.count({ where: { productId, stock: { lt: 0 } } })).toBe(0);
      for (const id of couponIds) {
        const c = await db.coupon.findUniqueOrThrow({ where: { id } });
        const used = await db.order.count({
          where: { couponId: id, status: { notIn: [OrderStatus.CANCELLED, OrderStatus.EXPIRED] } },
        });
        expect(c.usageCount).toBe(used);
      }
      const ours = { items: { some: { productVariantId: { in: variantIds } } } };
      expect(
        await db.order.count({
          where: {
            ...ours,
            paymentMethod: PaymentMethod.ONLINE,
            paymentStatus: PaymentStatus.PAID,
            paymobTransactionId: null,
          },
        }),
      ).toBe(0);
      expect(
        await db.order.count({
          where: { ...ours, status: OrderStatus.PAID, paymentStatus: { not: PaymentStatus.PAID } },
        }),
      ).toBe(0);
      const rows = await db.processedPaymobEvent.groupBy({ by: ["paymobTransactionId"], _count: true });
      expect(rows.filter((r) => r._count > 1)).toHaveLength(0);
    });

    it("DB-E2 nothing left the machine except mocked Paymob refund calls", () => {
      expect(outbound.filter((u) => !u.includes("accept.paymob.com/api/acceptance/void_refund/refund"))).toEqual([]);
    });
  });
});
