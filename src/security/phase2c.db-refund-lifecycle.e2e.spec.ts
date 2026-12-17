process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import {
  OrderStatus,
  PaymentStatus,
  PrismaClient,
  ProductStatus,
  RefundStatus,
  Size,
  UserRole,
} from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { OrdersService } from "../orders/orders.service";
import {
  PaymobService,
  REFUND_JOURNAL,
  REFUND_STALE_PENDING_MS,
  REFUND_STALE_PROCESSING_MS,
} from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 2C: refund lifecycle (F-04) and the new constraints on a real PostgreSQL (temporary QA
 * database only). Real AppModule wiring; every outbound call is a fetch mock: no real Paymob refund.
 * Synthetic data, tagged and removed afterwards (Refund rows first: the FK is RESTRICT).
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("Phase 2C refund lifecycle (real PostgreSQL)", () => {
  const tag = `p2c${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let orders: OrdersService;
  let paymob: PaymobService;
  let adminToken = "";
  let customerToken = "";
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  let refundCalls = 0;
  let refundReply: () => Promise<Response> = async () =>
    ({ ok: true, json: async () => ({ id: `pr-${tag}-${refundCalls}` }) }) as unknown as Response;
  const okReply = refundReply;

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
    // the state a verified Paymob success leaves (webhook path is covered by Phase 2B)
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
  const refundsOf = (orderId: string) => db.refund.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  const statusOf = async (orderId: string) => (await db.order.findUniqueOrThrow({ where: { id: orderId } })).status;
  const http = (path: string, token = adminToken) => request(server).post(path).set("Authorization", `Bearer ${token}`);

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
    await db.user.create({
      data: { email: `${tag}-c@example.com`, fullName: "QA C", passwordHash: hash, role: UserRole.CUSTOMER },
    });
    adminToken = ((await auth.login({ email: `${tag}-admin@example.com`, password })) as { accessToken: string })
      .accessToken;
    customerToken = ((await auth.login({ email: `${tag}-c@example.com`, password })) as { accessToken: string })
      .accessToken;
    await db.shippingZone.create({ data: { cityLabel, price: 0, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: `qa-product-${tag}`, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
  });

  afterEach(() => {
    refundReply = okReply;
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
      await db.refund.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await db.agentOutbox
        .deleteMany({ where: { OR: ids.map((id) => ({ payload: { string_contains: id } })) } })
        .catch(() => undefined);
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
      // raw delete: PrismaService soft-deletes orders and users; this test client has no middleware
      await db.order.deleteMany({ where: { id: { in: ids } } });
      await db.productVariant.deleteMany({ where: { productId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.category.deleteMany({ where: { id: categoryId } });
      await db.shippingZone.deleteMany({ where: { cityLabel } });
      const users = (await db.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await db.auditLog.deleteMany({ where: { userId: { in: users } } });
      await db.refreshToken.deleteMany({ where: { userId: { in: users } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  it("DB-F1 a confirmed refund: one CONFIRMED row with the Paymob id and the acting admin, journal claimed -> confirmed", async () => {
    const o = await paidOrder();
    const res = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: "CONFIRMED", refundedAmount: 100 });
    const [row] = await refundsOf(o.id);
    const admin = await db.user.findFirstOrThrow({ where: { email: `${tag}-admin@example.com` } });
    expect(row).toMatchObject({
      status: RefundStatus.CONFIRMED,
      amountCents: 10000,
      paymobTransactionId: `tx-${o.id}`,
      requestedById: admin.id,
    });
    expect(row.paymobRefundId).toMatch(/^pr-/);
    expect(await statusOf(o.id)).toBe(OrderStatus.REFUNDED);
    const journal = await db.auditLog.findMany({
      where: { entityId: o.id, action: { startsWith: "payment.refund_" } },
      orderBy: { createdAt: "asc" },
    });
    expect(journal.map((e) => e.action)).toEqual([REFUND_JOURNAL.claimed, REFUND_JOURNAL.confirmed]);
  });

  it("DB-F2 five requests with the same Idempotency-Key at once: one Paymob call, one row, retries get the stored result", async () => {
    const o = await paidOrder();
    const before = refundCalls;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        http(`/api/v1/admin/orders/${o.id}/refund`).set("Idempotency-Key", `${tag}-same-key`).send({}),
      ),
    );
    expect(refundCalls - before).toBe(1);
    expect(await refundsOf(o.id)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).not.toHaveLength(0);
    for (const r of results) expect([200, 409]).toContain(r.status);
    const replay = await http(`/api/v1/admin/orders/${o.id}/refund`).set("Idempotency-Key", `${tag}-same-key`).send({});
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replayed: true, status: "CONFIRMED" });
    expect(refundCalls - before).toBe(1);
  });

  it("DB-F3 five admins with different keys at once: one claim, one Paymob call, one row", async () => {
    const o = await paidOrder();
    const before = refundCalls;
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        paymob.refundTransaction(o.id, undefined, { idempotencyKey: `${tag}-k${i}` }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(refundCalls - before).toBe(1);
    expect(await refundsOf(o.id)).toHaveLength(1);
  });

  // Phase 4B resolution contract: explicit Paymob check + note
  const FAILED_DECISION = { outcome: "FAILED", note: "not in Paymob", confirmVerified: true };

  it("DB-F4 unknown outcome -> admin resolves FAILED over HTTP -> the order is PAID and can be refunded again (two attempt rows)", async () => {
    const o = await paidOrder();
    refundReply = async () => {
      throw new Error("socket hang up");
    };
    const first = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(first.status).toBe(400);
    expect(first.body).toMatchObject({ code: "REFUND_OUTCOME_UNKNOWN" });
    const [unknown] = await refundsOf(o.id);
    expect(unknown.status).toBe(RefundStatus.UNKNOWN);
    // BL-01: an unconfirmed refund never shows the order as refunded
    expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      status: OrderStatus.PAID,
      paymentStatus: PaymentStatus.PAID,
    });
    expect((await paymob.findUnconfirmedRefunds()).find((r) => r.refundId === unknown.id)).toMatchObject({
      lastEntry: REFUND_JOURNAL.unconfirmed,
    });
    // a second refund is refused while the first is unknown, and Paymob is not called
    const callsBefore = refundCalls;
    const second = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: "REFUND_OUTCOME_UNKNOWN" });
    expect(refundCalls).toBe(callsBefore);

    refundReply = okReply;
    const resolved = await http(`/api/v1/admin/orders/${o.id}/refunds/${unknown.id}/resolve`).send({
      outcome: "FAILED",
      note: "not in Paymob",
    });
    // Phase 4B: a decision without the explicit Paymob check is refused and changes nothing
    expect(resolved.status).toBe(400);
    const unchecked = await http(`/api/v1/admin/orders/${o.id}/refunds/${unknown.id}/resolve`).send({
      ...FAILED_DECISION,
      confirmVerified: false,
    });
    expect(unchecked.status).toBe(400);
    expect(unchecked.body).toMatchObject({ code: "REFUND_RESOLUTION_UNVERIFIED" });
    expect(await statusOf(o.id)).toBe(OrderStatus.PAID);
    const verified = await http(`/api/v1/admin/orders/${o.id}/refunds/${unknown.id}/resolve`).send(FAILED_DECISION);
    expect(verified.status).toBe(200);
    expect(await statusOf(o.id)).toBe(OrderStatus.PAID);
    const again = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(again.status).toBe(200);
    expect((await refundsOf(o.id)).map((r) => r.status)).toEqual([RefundStatus.FAILED, RefundStatus.CONFIRMED]);
  });

  it("DB-F5 resolve endpoint: customers are refused, a wrong order is 404, a non-unknown refund is 409, bad input is 400", async () => {
    const o = await paidOrder();
    await paymob.refundTransaction(o.id);
    const [row] = await refundsOf(o.id);
    expect(
      (await http(`/api/v1/admin/orders/${o.id}/refunds/${row.id}/resolve`, customerToken).send(FAILED_DECISION))
        .status,
    ).toBe(403);
    expect(
      (await http(`/api/v1/admin/orders/other-order/refunds/${row.id}/resolve`).send(FAILED_DECISION)).status,
    ).toBe(404);
    expect((await http(`/api/v1/admin/orders/${o.id}/refunds/${row.id}/resolve`).send(FAILED_DECISION)).status).toBe(
      409,
    );
    expect(
      (await http(`/api/v1/admin/orders/${o.id}/refunds/${row.id}/resolve`).send({ outcome: "MAYBE" })).status,
    ).toBe(400);
    expect(await statusOf(o.id)).toBe(OrderStatus.REFUNDED);
  });

  it("DB-F6 crash recovery on PostgreSQL: stale PENDING becomes FAILED, stale PROCESSING becomes UNKNOWN; orders stay PAID", async () => {
    const a = await paidOrder();
    const b = await paidOrder();
    const old = new Date(Date.now() - Math.max(REFUND_STALE_PENDING_MS, REFUND_STALE_PROCESSING_MS) - 60_000);
    // the states a process leaves when it stops before / during the Paymob call
    for (const [o, status] of [
      [a, RefundStatus.PENDING],
      [b, RefundStatus.PROCESSING],
    ] as const) {
      await db.refund.create({
        data: {
          orderId: o.id,
          amountCents: 10000,
          paymobTransactionId: `tx-${o.id}`,
          idempotencyKey: `${tag}-crash-${o.id}`,
          status,
          createdAt: old,
          processingAt: status === RefundStatus.PROCESSING ? old : null,
        },
      });
    }
    const before = refundCalls;
    const result = await paymob.recoverStaleRefunds();
    expect(result.released).toBeGreaterThanOrEqual(1);
    expect(result.markedUnknown).toBeGreaterThanOrEqual(1);
    expect((await refundsOf(a.id))[0].status).toBe(RefundStatus.FAILED);
    expect(await statusOf(a.id)).toBe(OrderStatus.PAID);
    expect((await refundsOf(b.id))[0].status).toBe(RefundStatus.UNKNOWN);
    expect(await statusOf(b.id)).toBe(OrderStatus.PAID);
    expect(refundCalls - before).toBe(0); // recovery never calls Paymob
  });

  it("DB-F7 F-01: a partial refund is refused with a stable code and leaves nothing behind; the full amount (written out or not) works once", async () => {
    const o = await paidOrder(200);
    await expect(paymob.refundTransaction(o.id, 25.5)).rejects.toMatchObject({
      response: { code: "REFUND_PARTIAL_NOT_SUPPORTED" },
    });
    await expect(paymob.refundTransaction(o.id, 199.99)).rejects.toMatchObject({
      response: { code: "REFUND_PARTIAL_NOT_SUPPORTED" },
    });
    expect(await refundsOf(o.id)).toHaveLength(0);
    expect(await statusOf(o.id)).toBe(OrderStatus.PAID);
    await paymob.refundTransaction(o.id, 200);
    expect((await refundsOf(o.id))[0].amountCents).toBe(20000);
    await expect(paymob.refundTransaction(o.id, 10)).rejects.toThrow("Order has already been refunded");
    await expect(paymob.refundTransaction(o.id)).rejects.toThrow("Order has already been refunded");
    await expect(paymob.refundTransaction((await paidOrder()).id, 1.005)).rejects.toThrow(/2 decimal places/);
  });

  it("DB-F8 the database itself refuses a second in-flight refund and a duplicate key (constraints, not only code)", async () => {
    const o = await paidOrder();
    await paymob.refundTransaction(o.id);
    // P2-A-003: CONFIRMED refunds add up (the claim checks the total); only one IN-FLIGHT refund per order is unique.
    await db.refund.create({
      data: { orderId: o.id, amountCents: 1, paymobTransactionId: "t", idempotencyKey: `${tag}-inflight-1` },
    });
    await expect(
      db.refund.create({
        data: { orderId: o.id, amountCents: 1, paymobTransactionId: "t", idempotencyKey: `${tag}-dup-active` },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
    const [row] = await refundsOf(o.id);
    await expect(
      db.refund.create({
        data: {
          orderId: o.id,
          status: RefundStatus.FAILED,
          amountCents: 1,
          paymobTransactionId: "t",
          idempotencyKey: row.idempotencyKey,
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO "Refund"(id,"orderId",status,"amountCents","paymobTransactionId","idempotencyKey","updatedAt") VALUES ('${tag}-neg','${o.id}','FAILED',0,'t','${tag}-neg',now())`,
      ),
    ).rejects.toThrow(/Refund_amountCents_positive/);
  });

  it("DB-F9 reconcile runs the crash recovery and lists open refunds with their refund id", async () => {
    const o = await paidOrder();
    refundReply = async () => ({ ok: false, status: 503, text: async () => "unavailable" }) as unknown as Response;
    await expect(paymob.refundTransaction(o.id)).rejects.toThrow(/Check the Paymob dashboard/);
    const [row] = await refundsOf(o.id);
    expect(row.status).toBe(RefundStatus.UNKNOWN); // a 5xx is not proof that no money moved
    const report = await paymob.reconcilePayments(1);
    expect(report.refundRecovery).toEqual(
      expect.objectContaining({ released: expect.any(Number), markedUnknown: expect.any(Number) }),
    );
    expect(report.unconfirmedRefunds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ orderId: o.id, refundId: row.id, status: RefundStatus.UNKNOWN }),
      ]),
    );
  });

  it("DB-C1 Order.paymobOrderId (C-01 prep) is unique and optional", async () => {
    const a = await paidOrder();
    const b = await paidOrder();
    await db.order.update({ where: { id: a.id }, data: { paymobOrderId: `${tag}-po` } });
    await expect(db.order.update({ where: { id: b.id }, data: { paymobOrderId: `${tag}-po` } })).rejects.toMatchObject({
      code: "P2002",
    });
    expect((await db.order.findUniqueOrThrow({ where: { id: b.id } })).paymobOrderId).toBeNull();
  });

  it("DB-F10 BL-01: the status endpoint cannot set a card order to REFUNDED (direct API call); nothing changes", async () => {
    const o = await paidOrder();
    for (const status of ["REFUNDED"]) {
      const res = await request(server)
        .patch(`/api/v1/admin/orders/${o.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "REFUND_REQUIRES_REFUND_ACTION" });
    }
    await db.order.update({ where: { id: o.id }, data: { status: OrderStatus.DELIVERED } });
    const delivered = await request(server)
      .patch(`/api/v1/admin/orders/${o.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "REFUNDED" });
    expect(delivered.status).toBe(409);
    expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
    });
    expect(await refundsOf(o.id)).toHaveLength(0);
    expect(await db.auditLog.count({ where: { entityId: o.id, action: "order.status-transition" } })).toBe(0);
  });

  it("DB-F11 BL-01: the dedicated refund action still refunds a card order, setting status and paymentStatus together", async () => {
    const o = await paidOrder();
    const res = await http(`/api/v1/admin/orders/${o.id}/refund`).set("Idempotency-Key", `${tag}-f11-key`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: "CONFIRMED" });
    expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      status: OrderStatus.REFUNDED,
      paymentStatus: PaymentStatus.REFUNDED,
    });
  });

  it("DB-F12 BL-01: a received cash-on-delivery payment can be recorded as refunded; an uncollected one cannot", async () => {
    const collected = await paidOrder();
    await db.order.update({
      where: { id: collected.id },
      data: { paymentMethod: "COD", status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID },
    });
    const ok = await request(server)
      .patch(`/api/v1/admin/orders/${collected.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "REFUNDED" });
    expect(ok.status).toBe(200);
    expect(await db.order.findUniqueOrThrow({ where: { id: collected.id } })).toMatchObject({
      status: OrderStatus.REFUNDED,
      paymentStatus: PaymentStatus.REFUNDED,
    });
    expect(await db.auditLog.count({ where: { entityId: collected.id, action: "order.manual-refund-recorded" } })).toBe(
      1,
    );

    const uncollected = await paidOrder();
    await db.order.update({
      where: { id: uncollected.id },
      data: { paymentMethod: "COD", status: OrderStatus.SHIPPED, paymentStatus: PaymentStatus.PENDING },
    });
    const refused = await request(server)
      .patch(`/api/v1/admin/orders/${uncollected.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "REFUNDED" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "REFUND_NOT_ALLOWED" });
    // ordinary transitions keep working
    const delivered = await request(server)
      .patch(`/api/v1/admin/orders/${uncollected.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "DELIVERED" });
    expect(delivered.status).toBe(200);
  });

  it("DB-F13 ADM-01: each refund outcome has its code on the wire; a refused refund leaves the order PAID", async () => {
    const o = await paidOrder();
    refundReply = async () => ({ ok: false, status: 400, text: async () => "refused" }) as unknown as Response;
    const failed = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(failed.status).toBe(400);
    expect(failed.body).toMatchObject({ code: "REFUND_FAILED" });
    expect(await db.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      status: OrderStatus.PAID,
      paymentStatus: PaymentStatus.PAID,
    });
    refundReply = okReply;
    const done = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(done.status).toBe(200);
    const again = await http(`/api/v1/admin/orders/${o.id}/refund`).send({});
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ code: "REFUND_ALREADY_REFUNDED" });
    // a customer still cannot touch either endpoint
    expect((await http(`/api/v1/admin/orders/${o.id}/refund`, customerToken).send({})).status).toBe(403);
    expect(
      (
        await request(server)
          .patch(`/api/v1/admin/orders/${o.id}/status`)
          .set("Authorization", `Bearer ${customerToken}`)
          .send({ status: "SHIPPED" })
      ).status,
    ).toBe(403);
  });
});
