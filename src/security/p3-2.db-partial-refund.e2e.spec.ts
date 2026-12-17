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
  PaymentMethod,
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
import { PermissionsService } from "../auth/permissions.service";
import { OrdersService } from "../orders/orders.service";
import { paymentRefundedEventId } from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 4C: a SHIPPED / DELIVERED card order is refunded through Paymob only after its return was
 * received, inspected (PASSED) and approved; the backend enforces it, including under races.
 * Real AppModule, roles, guards and outbox on a temporary PostgreSQL; Paymob is a fetch mock.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type Who = "full" | "warehouse" | "approver" | "refunder" | "viewer" | "customer";

describeWithDatabase("P3 batch 3.2 partial refund by returned items and restock on refund (real PostgreSQL)", () => {
  const tag = `p32${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let orders: OrdersService;
  const tokens = {} as Record<Who, string>;
  const userIds = {} as Record<Who, string>;
  const roleIds: string[] = [];
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  let refundCalls = 0;
  let seq = 770000;
  let lastRefundCents = 0;
  let refundReply: () => Promise<Response> = async () => okRefund();
  /** What the fake Paymob answers to a transaction lookup (manual settlement). */
  let lookupReply: Record<string, unknown> = {};
  const okRefund = () =>
    ({ ok: true, status: 200, json: async () => ({ id: ++seq }), text: async () => "" }) as unknown as Response;
  const NOTE = "Checked: tags on, unworn, original box";

  const http = (method: "get" | "post" | "patch", path: string, who?: Who) => {
    const r = request(server)[method](path);
    return who ? r.set("Authorization", `Bearer ${tokens[who]}`) : r;
  };
  const refund = (orderId: string, who: Who = "full", key?: string) => {
    const r = http("post", `/api/v1/admin/orders/${orderId}/refund`, who);
    return key ? r.set("Idempotency-Key", key).send({}) : r.send({});
  };
  const R = (id: string) => `/api/v1/admin/returns/${id}`;

  /** Two lines (100 EGP x1 and 40 EGP x2 = 180 + shipping 0), card, paid. */
  async function twoLineOrder(status: OrderStatus = OrderStatus.DELIVERED) {
    const mk = async (price: number, stock: number) => {
      const v = await db.productVariant.create({
        data: { productId, sku: `${tag}-${variantIds.length}`, size: Size.M, price, stock },
      });
      variantIds.push(v.id);
      return v;
    };
    const a = await mk(100, 1);
    const b = await mk(40, 2);
    const created = await orders.create({
      customerName: "QA Buyer",
      shippingAddress: "1 QA Street",
      shippingCity: cityLabel,
      shippingPhone: "01010000001",
      paymentMethod: "ONLINE",
      items: [
        { productVariantId: a.id, quantity: 1 },
        { productVariantId: b.id, quantity: 2 },
      ],
    } as never);
    const row = await db.order.update({
      where: { id: created.id },
      data: {
        status,
        paymentStatus: PaymentStatus.PAID,
        paymentMethod: PaymentMethod.ONLINE,
        paymentSessionId: `sess-${created.id}`,
        paymobTransactionId: `tx-${created.id}`,
      },
    });
    return { order: row, a, b };
  }
  const stockNow = async (variantId: string) =>
    (await db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stock;
  /** Opens a return over HTTP and walks it to the wanted state. */
  async function returnAt(
    orderId: string,
    state: "REQUESTED" | "RECEIVED" | "INSPECTED" | "INSPECTED_FAILED" | "APPROVED" | "REJECTED",
    items?: Array<{ sku: string; qty: number }>,
  ) {
    const created = await http("post", "/api/v1/admin/returns", "full").send({
      order: orderId,
      type: "RETURN",
      reason: "Wrong size",
      ...(items ? { items } : {}),
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    if (state === "REQUESTED") return id;
    if (state === "REJECTED") {
      expect(
        (await http("post", `${R(id)}/reject`, "approver").send({ note: "Outside the return window" })).status,
      ).toBe(200);
      return id;
    }
    expect((await http("post", `${R(id)}/receive`, "warehouse").send({ note: "Parcel arrived" })).status).toBe(200);
    if (state === "RECEIVED") return id;
    const result = state === "INSPECTED_FAILED" ? "FAILED" : "PASSED";
    expect((await http("post", `${R(id)}/inspect`, "warehouse").send({ result, note: NOTE })).status).toBe(200);
    if (state !== "APPROVED") return id;
    expect(
      (await http("post", `${R(id)}/approve`, "approver").send({ note: "Approved for a full refund" })).status,
    ).toBe(200);
    return id;
  }
  const refundsOf = (orderId: string) => db.refund.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  const statusOf = async (id: string) => {
    const o = await db.order.findUniqueOrThrow({ where: { id } });
    return `${o.status}/${o.paymentStatus}`;
  };
  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async function (input: unknown) {
      if (String(input).includes("void_refund/refund")) {
        refundCalls++;
        lastRefundCents = JSON.parse(
          String((arguments[1] as { body?: string } | undefined)?.body ?? "{}"),
        ).amount_cents;
        return refundReply();
      }
      if (String(input).includes("transaction_inquiry") || String(input).includes("acceptance/transactions/")) {
        return { ok: true, status: 200, json: async () => lookupReply, text: async () => "" } as unknown as Response;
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
    await moduleRef.get(PermissionsService).syncPermissionCatalog();
    const auth = moduleRef.get(AuthService);
    const hash = await bcrypt.hash(password, 4);
    let fullAdmin = await db.role.findUnique({ where: { name: "full_admin" } });
    if (!fullAdmin) fullAdmin = await db.role.create({ data: { name: "full_admin", label: "Full Admin" } });
    const roleWith = async (name: string, keys: string[]) => {
      const perms = await db.permission.findMany({ where: { key: { in: keys } } });
      expect(perms).toHaveLength(keys.length);
      const role = await db.role.create({
        data: {
          name: `${tag}-${name}`,
          label: name,
          permissions: { create: perms.map((p) => ({ permissionId: p.id })) },
        },
      });
      roleIds.push(role.id);
      return role.id;
    };
    const users: Array<[Who, UserRole, string | null]> = [
      ["full", UserRole.ADMIN, fullAdmin.id],
      ["warehouse", UserRole.ADMIN, await roleWith("warehouse", ["orders.view", "orders.update_status"])],
      ["approver", UserRole.ADMIN, await roleWith("approver", ["orders.view", "returns.approve"])],
      ["refunder", UserRole.ADMIN, await roleWith("refunder", ["orders.view", "orders.refund"])],
      ["viewer", UserRole.ADMIN, await roleWith("viewer", ["orders.view"])],
      ["customer", UserRole.CUSTOMER, null],
    ];
    for (const [who, role, roleId] of users) {
      const u = await db.user.create({
        data: {
          email: `${tag}-${who}@example.com`,
          fullName: `QA ${who}`,
          passwordHash: hash,
          role,
          ...(roleId ? { roleId } : {}),
        },
      });
      userIds[who] = u.id;
      tokens[who] = (
        (await auth.login({ email: `${tag}-${who}@example.com`, password })) as { accessToken: string }
      ).accessToken;
    }
    await db.shippingZone.create({ data: { cityLabel, price: 0, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: `qa-product-${tag}`, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
  });

  beforeEach(() => {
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
        .deleteMany({
          where: {
            OR: [{ sourceKey: { in: outboxIds.map((i) => `evt:${i}`) } }, { sourceKey: { startsWith: "return:" } }],
          },
        })
        .catch(() => undefined);
      await db.agentOutbox.deleteMany({ where: { id: { in: outboxIds } } });
      await db.refund.deleteMany({ where: { orderId: { in: ids } } });
      await db.returnRequest.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
      await db.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } }).catch(() => undefined);
      await db.order.deleteMany({ where: { id: { in: ids } } });
      await db.productVariant.deleteMany({ where: { productId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.category.deleteMany({ where: { id: categoryId } });
      await db.shippingZone.deleteMany({ where: { cityLabel } });
      const users = Object.values(userIds);
      await db.auditLog.deleteMany({ where: { userId: { in: users } } });
      await db.refreshToken.deleteMany({ where: { userId: { in: users } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.rolePermission.deleteMany({ where: { roleId: { in: roleIds } } });
      await db.role.deleteMany({ where: { id: { in: roleIds } } });
      await db.$disconnect();
    }
    if (app) await app.close();
  });

  // ------------------------------------------------------------------ P2-A-003

  it("P3-A003-1 a return of one item refunds that item only; the order stays open for the rest", async () => {
    const { order: o, a } = await twoLineOrder();
    const rid = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
    const res = await refund(o.id);
    expect(res.status).toBe(200);
    expect(lastRefundCents).toBe(10000); // 100.00 EGP, not the 180.00 order total
    const rows = await refundsOf(o.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: RefundStatus.CONFIRMED, amountCents: 10000, returnRequestId: rid });
    expect(await statusOf(o.id)).toBe("DELIVERED/PAID"); // not REFUNDED: money is still owed for the other item
  });

  it("P3-A003-2 a caller-sent amount that differs from the approved items is refused", async () => {
    const { order: o, a } = await twoLineOrder();
    await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
    const calls = refundCalls;
    const res = await http("post", `/api/v1/admin/orders/${o.id}/refund`, "full").send({ amount: 180 });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "REFUND_AMOUNT_MISMATCH" });
    expect(refundCalls).toBe(calls);
  });

  it("P3-A003-3 the second approved return refunds the rest; only then is the order REFUNDED", async () => {
    const { order: o, a, b } = await twoLineOrder();
    const first = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
    expect((await refund(o.id)).status).toBe(200);
    // the first return is finished (closed) before the customer opens the next one
    expect((await http("patch", R(first), "full").send({ status: "CLOSED", note: "refunded" })).status).toBe(200);
    await returnAt(o.id, "APPROVED", [{ sku: b.sku, qty: 2 }]);
    expect((await refund(o.id)).status).toBe(200);
    expect(lastRefundCents).toBe(8000);
    expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
    const rows = await refundsOf(o.id);
    expect(rows.map((r) => r.amountCents)).toEqual([10000, 8000]);
  });

  it("P3-A003-4 the same approved return cannot be refunded twice", async () => {
    const { order: o, a } = await twoLineOrder();
    await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
    expect((await refund(o.id)).status).toBe(200);
    const calls = refundCalls;
    const again = await refund(o.id);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(refundCalls).toBe(calls);
    expect(await refundsOf(o.id)).toHaveLength(1);
  });

  it("P3-A003-5 a return with no item list is the whole order, as before", async () => {
    const { order: o } = await twoLineOrder();
    await returnAt(o.id, "APPROVED");
    expect((await refund(o.id)).status).toBe(200);
    expect(lastRefundCents).toBe(18000);
    expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
  });

  // ------------------------------------------------------------------ P2-A-004

  it("P3-A004-1 refunding a paid, not yet shipped order puts its pieces back on the shelf, once", async () => {
    const { order: o, a, b } = await twoLineOrder(OrderStatus.PAID);
    expect(await stockNow(a.id)).toBe(0);
    expect(await stockNow(b.id)).toBe(0);
    expect((await refund(o.id)).status).toBe(200);
    expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
    expect(await stockNow(a.id)).toBe(1);
    expect(await stockNow(b.id)).toBe(2);
    const again = await refund(o.id);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await stockNow(a.id)).toBe(1);
  });

  it("P3-A004-2 a refund of a delivered order does not restock by itself (the returned goods do, once)", async () => {
    const { order: o, a } = await twoLineOrder();
    const before = await stockNow(a.id);
    await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
    const afterApprove = await stockNow(a.id);
    expect(afterApprove).toBe(before + 1);
    expect((await refund(o.id)).status).toBe(200);
    expect(await stockNow(a.id)).toBe(afterApprove);
  });

  // ------------------------------------------------------------------ P3-NEW-8

  it("P3-NEW8-1 a card order paid AFTER it expired, settled by staff, can then be refunded from the app (and its stock is not put back twice)", async () => {
    const { order: paid, a, b } = await twoLineOrder(OrderStatus.PAID);
    const paymobOrderId = String(660000 + (seq % 1000));
    // The order expired before the payment arrived: closed, unpaid, no transaction id, stock already returned.
    await db.order.update({
      where: { id: paid.id },
      data: {
        status: OrderStatus.EXPIRED,
        paymentStatus: PaymentStatus.PENDING,
        paymobTransactionId: null,
        paymobOrderId,
      },
    });
    await db.productVariant.update({ where: { id: a.id }, data: { stock: 1 } });
    await db.productVariant.update({ where: { id: b.id }, data: { stock: 2 } });
    lookupReply = {
      id: 9100123,
      pending: false,
      success: true,
      error_occured: false,
      is_voided: false,
      is_refunded: false,
      has_parent_transaction: false,
      amount_cents: 18000,
      currency: "EGP",
      integration_id: 4242,
      order: { id: Number(paymobOrderId), merchant_order_id: paid.id },
      special_reference: paid.id,
    };
    const settled = await http("post", `/api/v1/admin/orders/${paid.id}/settle-card-payment`, "refunder").send({});
    expect(settled.status).toBeLessThan(300);
    expect(settled.body).toMatchObject({ settled: true, closedOrder: true });
    const refunded = await refund(paid.id, "refunder");
    expect(refunded.status).toBe(200);
    expect(lastRefundCents).toBe(18000);
    expect(await statusOf(paid.id)).toBe("REFUNDED/REFUNDED");
    expect(await stockNow(a.id)).toBe(1);
    expect(await stockNow(b.id)).toBe(2);
    const again = await refund(paid.id, "refunder");
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  // ------------------------------------------------------------------ F2 / NEW-6 (flag RETURN_AUTO_CLOSE_ON_REFUND)
  describe("F2 NEW-6 an approved return closes itself once its refund is confirmed (UNCONFIRMED against the real Paymob)", () => {
    const returnState = async (id: string) => (await db.returnRequest.findUniqueOrThrow({ where: { id } })).status;
    const closedAudits = (orderId: string) =>
      db.auditLog.count({ where: { entityId: orderId, action: "return.auto_closed" } });
    const saved = process.env.RETURN_AUTO_CLOSE_ON_REFUND;
    afterEach(() => {
      if (saved === undefined) delete process.env.RETURN_AUTO_CLOSE_ON_REFUND;
      else process.env.RETURN_AUTO_CLOSE_ON_REFUND = saved;
    });

    it("F2-1 flag OFF (default): the return stays APPROVED after the refund, as before", async () => {
      delete process.env.RETURN_AUTO_CLOSE_ON_REFUND;
      const { order: o, a } = await twoLineOrder();
      const rid = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
      expect((await refund(o.id)).status).toBe(200);
      expect(await returnState(rid)).toBe("APPROVED");
      expect(await closedAudits(o.id)).toBe(0);
    });

    it("F2-2 flag ON: the refund closes the return, journals it, and the stock is NOT touched again", async () => {
      process.env.RETURN_AUTO_CLOSE_ON_REFUND = "true";
      const { order: o, a } = await twoLineOrder();
      const rid = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
      const stockAfterApproval = await stockNow(a.id); // the goods went back on the shelf at approval
      expect((await refund(o.id)).status).toBe(200);
      expect(await returnState(rid)).toBe("CLOSED");
      expect(await closedAudits(o.id)).toBe(1);
      expect(await stockNow(a.id)).toBe(stockAfterApproval); // exactly once
      expect(await statusOf(o.id)).toBe("DELIVERED/PAID"); // a partial refund: the order itself is unchanged
    });

    it("F2-3 flag ON: replaying the same refund request changes nothing and journals nothing more", async () => {
      process.env.RETURN_AUTO_CLOSE_ON_REFUND = "true";
      const { order: o, a } = await twoLineOrder();
      const rid = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
      const key = `f2-replay-${tag}-${o.id}`;
      expect((await refund(o.id, "full", key)).status).toBe(200);
      const calls = refundCalls;
      const replay = await refund(o.id, "full", key);
      expect(replay.status).toBe(200);
      expect(refundCalls).toBe(calls); // Paymob is not called again
      expect(await returnState(rid)).toBe("CLOSED");
      expect(await closedAudits(o.id)).toBe(1);
      expect(await refundsOf(o.id)).toHaveLength(1);
    });

    it("F2-4 flag ON: partial then full refund, no manual closing needed in between; the total never exceeds what was paid", async () => {
      process.env.RETURN_AUTO_CLOSE_ON_REFUND = "true";
      const { order: o, a, b } = await twoLineOrder();
      const first = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
      expect((await refund(o.id)).status).toBe(200);
      expect(await returnState(first)).toBe("CLOSED");
      const second = await returnAt(o.id, "APPROVED", [{ sku: b.sku, qty: 2 }]);
      expect((await refund(o.id)).status).toBe(200);
      expect(await returnState(second)).toBe("CLOSED");
      expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
      const rows = await refundsOf(o.id);
      expect(rows.map((r) => r.amountCents)).toEqual([10000, 8000]);
      expect(rows.reduce((sum, r) => sum + r.amountCents, 0)).toBeLessThanOrEqual(18000);
      expect(await closedAudits(o.id)).toBe(2);
      // nothing is left to refund: a further request is refused and Paymob is not called
      const calls = refundCalls;
      expect((await refund(o.id)).status).toBeGreaterThanOrEqual(400);
      expect(refundCalls).toBe(calls);
    });

    it("F2-5 flag ON: a refund that Paymob rejects leaves the return APPROVED (nothing closes on a failure)", async () => {
      process.env.RETURN_AUTO_CLOSE_ON_REFUND = "true";
      const { order: o, a } = await twoLineOrder();
      const rid = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
      refundReply = async () =>
        ({
          ok: false,
          status: 400,
          json: async () => ({ message: "rejected" }),
          text: async () => "rejected",
        }) as unknown as Response;
      const res = await refund(o.id);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await returnState(rid)).toBe("APPROVED");
      expect(await closedAudits(o.id)).toBe(0);
    });

    it("F2-6 flag ON: an unclear refund (UNKNOWN) closes the return only when a person confirms it was refunded", async () => {
      process.env.RETURN_AUTO_CLOSE_ON_REFUND = "true";
      const { order: o, a } = await twoLineOrder();
      const rid = await returnAt(o.id, "APPROVED", [{ sku: a.sku, qty: 1 }]);
      refundReply = async () =>
        ({ ok: false, status: 500, json: async () => ({}), text: async () => "" }) as unknown as Response;
      const res = await refund(o.id);
      expect(res.status).toBeGreaterThanOrEqual(400);
      const [unknown] = await refundsOf(o.id);
      expect(unknown.status).toBe(RefundStatus.UNKNOWN);
      expect(await returnState(rid)).toBe("APPROVED"); // not closed while the money is unclear
      const resolved = await http("post", `/api/v1/admin/orders/${o.id}/refunds/${unknown.id}/resolve`, "full").send({
        outcome: "CONFIRMED",
        note: "Checked in the Paymob dashboard: refunded",
        paymobReference: `REF-${tag}-${o.id}`.slice(0, 60),
        confirmVerified: true,
      });
      expect(resolved.status).toBeLessThan(300);
      expect(await returnState(rid)).toBe("CLOSED");
      expect(await closedAudits(o.id)).toBe(1);
    });

    it("F2-7 flag ON: a refund with no return behind it (an order that never shipped) closes nothing and does not fail", async () => {
      process.env.RETURN_AUTO_CLOSE_ON_REFUND = "true";
      const { order: o } = await twoLineOrder(OrderStatus.PAID);
      expect((await refund(o.id)).status).toBe(200);
      expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
      expect(await closedAudits(o.id)).toBe(0);
    });
  });
});
