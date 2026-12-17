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
import { PrismaService } from "../prisma/prisma.service";
import { PaymobService, REFUND_JOURNAL, paymentRefundedEventId } from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 4C: a SHIPPED / DELIVERED card order is refunded through Paymob only after its return was
 * received, inspected (PASSED) and approved; the backend enforces it, including under races.
 * Real AppModule, roles, guards and outbox on a temporary PostgreSQL; Paymob is a fetch mock.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type Who = "full" | "warehouse" | "approver" | "refunder" | "viewer" | "customer";

describeWithDatabase("Phase 4C return approval gates shipped / delivered card refunds (real PostgreSQL)", () => {
  const tag = `p4c${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let prismaSvc: PrismaService;
  let orders: OrdersService;
  let paymob: PaymobService;
  const tokens = {} as Record<Who, string>;
  const userIds = {} as Record<Who, string>;
  const roleIds: string[] = [];
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  let refundCalls = 0;
  let seq = 660000;
  let refundReply: () => Promise<Response> = async () => okRefund();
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

  async function order(opts: { status?: OrderStatus; method?: PaymentMethod } = {}) {
    const v = await db.productVariant.create({
      data: { productId, sku: `${tag}-${variantIds.length}`, size: Size.M, price: 100, stock: 1 },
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
    const method = opts.method ?? PaymentMethod.ONLINE;
    return db.order.update({
      where: { id: created.id },
      data: {
        status: opts.status ?? OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        paymentMethod: method,
        paymentSessionId: `sess-${created.id}`,
        paymobTransactionId: method === PaymentMethod.ONLINE ? `tx-${created.id}` : null,
      },
    });
  }
  /** Opens a return over HTTP and walks it to the wanted state. */
  async function returnAt(
    orderId: string,
    state: "REQUESTED" | "RECEIVED" | "INSPECTED" | "INSPECTED_FAILED" | "APPROVED" | "REJECTED",
  ) {
    const created = await http("post", "/api/v1/admin/returns", "full").send({
      order: orderId,
      type: "RETURN",
      reason: "Wrong size",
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
  const returnOf = (id: string) => db.returnRequest.findUniqueOrThrow({ where: { id } });
  const refundsOf = (orderId: string) => db.refund.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  const statusOf = async (id: string) => {
    const o = await db.order.findUniqueOrThrow({ where: { id } });
    return `${o.status}/${o.paymentStatus}`;
  };
  type AuditEntry = {
    action: string;
    userId: string | null;
    from?: string;
    to?: string;
    note?: string;
    inspectionResult?: string;
  };
  const returnAudit = async (orderId: string): Promise<AuditEntry[]> =>
    (
      await db.auditLog.findMany({
        where: { entityId: orderId, action: { startsWith: "return." } },
        orderBy: { createdAt: "asc" },
      })
    ).map((a) => ({
      action: a.action,
      userId: a.userId,
      ...(a.changes as Record<string, string>),
    }));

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
    prismaSvc = moduleRef.get(PrismaService);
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

  // ------------------------------------------------------------------ refund eligibility

  it.each([OrderStatus.SHIPPED, OrderStatus.DELIVERED])(
    "P4C-01/02 a %s card order without a return cannot be refunded (no Paymob call, no refund row)",
    async (status) => {
      const o = await order({ status });
      const calls = refundCalls;
      const res = await refund(o.id);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "REFUND_REQUIRES_APPROVED_RETURN" });
      expect(refundCalls).toBe(calls);
      expect(await refundsOf(o.id)).toHaveLength(0);
      expect(await statusOf(o.id)).toBe(`${status}/PAID`);
    },
  );

  it.each(["REQUESTED", "RECEIVED", "INSPECTED", "INSPECTED_FAILED", "REJECTED"] as const)(
    "P4C-03..06 a return that is only %s does not allow the refund",
    async (state) => {
      const o = await order();
      await returnAt(o.id, state);
      const calls = refundCalls;
      const res = await refund(o.id);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "REFUND_REQUIRES_APPROVED_RETURN" });
      expect(refundCalls).toBe(calls);
      expect(await refundsOf(o.id)).toHaveLength(0);
    },
  );

  it("P4C-07 received, inspected PASSED and approved: the refund goes through, linked to the return, with one payment.refunded", async () => {
    const o = await order({ status: OrderStatus.SHIPPED });
    const rid = await returnAt(o.id, "APPROVED");
    const res = await refund(o.id, "refunder");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: RefundStatus.CONFIRMED });
    expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
    const [r] = await refundsOf(o.id);
    expect(r).toMatchObject({ status: RefundStatus.CONFIRMED, returnRequestId: rid, requestedById: userIds.refunder });
    const claim = await db.auditLog.findFirstOrThrow({ where: { entityId: o.id, action: REFUND_JOURNAL.claimed } });
    expect(claim.changes).toMatchObject({ refundId: r.id, returnId: rid });
    const events = await db.agentOutbox.findMany({ where: { id: paymentRefundedEventId(r.id) } });
    expect(events).toHaveLength(1);
    const changed = (await db.agentOutbox.findMany({ where: { type: "order.status_changed" } })).filter(
      (e) => (e.payload as any)?.data?.order?.order_id === o.id,
    );
    expect(changed).toHaveLength(1);
    expect((changed[0].payload as any).data).toMatchObject({ backend_from: "SHIPPED", backend_to: "REFUNDED" });
    // the return stays APPROVED (the refund it allowed is recorded on the refund row)
    expect((await returnOf(rid)).status).toBe("APPROVED");
  });

  it("P4C-08 a confirmed refund is never repeated", async () => {
    const o = await order();
    await returnAt(o.id, "APPROVED");
    expect((await refund(o.id)).status).toBe(200);
    const calls = refundCalls;
    const again = await refund(o.id);
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ code: "REFUND_ALREADY_REFUNDED" });
    expect(refundCalls).toBe(calls);
    expect(await refundsOf(o.id)).toHaveLength(1);
  });

  it("P4C-09 an UNKNOWN refund blocks another refund, and the approval it used cannot be closed", async () => {
    const o = await order();
    const rid = await returnAt(o.id, "APPROVED");
    refundReply = async () => {
      throw new Error("socket hang up");
    };
    const first = await refund(o.id);
    expect(first.body).toMatchObject({ code: "REFUND_OUTCOME_UNKNOWN" });
    refundReply = async () => okRefund();
    const calls = refundCalls;
    const again = await refund(o.id);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: "REFUND_OUTCOME_UNKNOWN" });
    expect(refundCalls).toBe(calls);
    const close = await http("patch", R(rid), "warehouse").send({ status: "CLOSED" });
    expect(close.status).toBe(400);
    expect(close.body).toMatchObject({ code: "RETURN_REFUND_IN_PROGRESS" });
    const detail = await http("get", `/api/v1/admin/orders/${o.id}`, "refunder");
    expect(detail.body.refundEligibility).toMatchObject({ allowed: false, code: "REFUND_OUTCOME_UNKNOWN" });
  });

  it("P4C-10 duplicate refund requests (same key and different keys, at once): one Paymob call, one refund", async () => {
    const o = await order();
    await returnAt(o.id, "APPROVED");
    const calls = refundCalls;
    const keys = [`${tag}-d1`, `${tag}-d1`, `${tag}-d1`, `${tag}-d2`, `${tag}-d3`];
    const results = await Promise.all(keys.map((k) => refund(o.id, "full", k)));
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    expect(refundCalls - calls).toBe(1);
    const rows = await refundsOf(o.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe(RefundStatus.CONFIRMED);
    expect(await db.agentOutbox.count({ where: { id: paymentRefundedEventId(rows[0].id) } })).toBe(1);
  });

  it("P4C-11 unchanged: a card order that is PAID (not shipped) is refunded without any return", async () => {
    const o = await order({ status: OrderStatus.PAID });
    const res = await refund(o.id);
    expect(res.status).toBe(200);
    expect((await refundsOf(o.id))[0].returnRequestId).toBeNull();
  });

  it.each([PaymentMethod.COD, PaymentMethod.INSTAPAY, PaymentMethod.VODAFONE_CASH])(
    "P4C-12 unchanged for %s: no Paymob refund; recorded by the status change, with or without a return",
    async (method) => {
      const o = await order({ method });
      const calls = refundCalls;
      const viaPaymob = await refund(o.id);
      expect(viaPaymob.status).toBe(400);
      expect(viaPaymob.body.code).toBeUndefined(); // the same answer as before Phase 4C
      expect(refundCalls).toBe(calls);
      await returnAt(o.id, "REQUESTED"); // a return does not change how these are refunded
      const marked = await http("patch", `/api/v1/admin/orders/${o.id}/status`, "full").send({ status: "REFUNDED" });
      expect(marked.status).toBe(200);
      expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
      expect(refundCalls).toBe(calls);
    },
  );

  // ------------------------------------------------------------------ workflow and permissions

  it("P4C-13 who may do what: receipt and inspection need orders.update_status, approval and rejection need returns.approve", async () => {
    const o = await order();
    const created = await http("post", "/api/v1/admin/returns", "warehouse").send({
      order: o.id,
      type: "RETURN",
      reason: "Too big",
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    for (const who of ["approver", "refunder", "viewer", "customer"] as Who[]) {
      expect((await http("post", `${R(id)}/receive`, who).send({})).status).toBe(403);
    }
    expect((await http("post", `${R(id)}/receive`).send({})).status).toBe(401);
    expect((await http("post", `${R(id)}/receive`, "warehouse").send({ note: "Arrived" })).status).toBe(200);
    expect((await http("post", `${R(id)}/inspect`, "approver").send({ result: "PASSED", note: NOTE })).status).toBe(
      403,
    );
    expect((await http("post", `${R(id)}/inspect`, "warehouse").send({ result: "PASSED", note: NOTE })).status).toBe(
      200,
    );
    for (const who of ["warehouse", "refunder", "viewer", "customer"] as Who[]) {
      expect((await http("post", `${R(id)}/approve`, who).send({ note: "Approve it now" })).status).toBe(403);
      expect((await http("post", `${R(id)}/reject`, who).send({ note: "Reject it now" })).status).toBe(403);
    }
    // the older PATCH route cannot be used to approve
    const viaPatch = await http("patch", R(id), "warehouse").send({ status: "APPROVED", note: "via patch" });
    expect(viaPatch.status).toBe(400);
    expect(viaPatch.body).toMatchObject({ code: "RETURN_USE_DECISION_ENDPOINT" });
    expect((await returnOf(id)).status).toBe("INSPECTED");
    expect(
      (await http("post", `${R(id)}/approve`, "approver").send({ note: "Approved after inspection" })).status,
    ).toBe(200);
    expect((await http("get", "/api/v1/admin/returns", "customer")).status).toBe(403);
  });

  it("P4C-14 invalid and repeated transitions are refused and change nothing", async () => {
    const o = await order();
    const id = await returnAt(o.id, "REQUESTED");
    const tryIt = async (path: string, body: object, code: string) => {
      const res = await http("post", path, "full").send(body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code });
    };
    await tryIt(`${R(id)}/approve`, { note: "Approve before receipt" }, "RETURN_INVALID_TRANSITION");
    await tryIt(`${R(id)}/inspect`, { result: "PASSED", note: NOTE }, "RETURN_INVALID_TRANSITION");
    expect((await http("post", `${R(id)}/receive`, "full").send({})).status).toBe(200);
    await tryIt(`${R(id)}/receive`, {}, "RETURN_INVALID_TRANSITION"); // twice
    await tryIt(`${R(id)}/approve`, { note: "Approve before inspection" }, "RETURN_INVALID_TRANSITION");
    expect((await http("post", `${R(id)}/inspect`, "full").send({ result: "PASSED" })).status).toBe(400); // note required (DTO)
    expect((await http("post", `${R(id)}/inspect`, "full").send({ result: "PASSED", note: NOTE })).status).toBe(200);
    expect((await http("post", `${R(id)}/approve`, "full").send({ note: "Approved after inspection" })).status).toBe(
      200,
    );
    await tryIt(`${R(id)}/approve`, { note: "Approve again" }, "RETURN_INVALID_TRANSITION"); // duplicate approval
    await tryIt(`${R(id)}/reject`, { note: "Reject after approval" }, "RETURN_INVALID_TRANSITION");
    expect((await returnOf(id)).status).toBe("APPROVED");
    expect((await returnAudit(o.id)).filter((a) => a.to === "APPROVED")).toHaveLength(1);
    // a second open return for the same order is refused
    const second = await http("post", "/api/v1/admin/returns", "full").send({
      order: o.id,
      type: "RETURN",
      reason: "Again",
    });
    expect(second.status).toBe(400);
    expect(second.body).toMatchObject({ code: "RETURN_ALREADY_OPEN" });
    expect((await http("post", `${R("missing-return")}/receive`, "full").send({})).status).toBe(404);
  });

  it("P4C-14b the older PATCH route cannot approve a return that was never received (approval before receipt)", async () => {
    const o = await order();
    const id = await returnAt(o.id, "REQUESTED");
    const res = await http("patch", R(id), "full").send({ status: "APPROVED", note: "approve early" });
    expect(res.status).toBe(400);
    expect((await returnOf(id)).status).toBe("REQUESTED");
    expect((await refund(o.id)).body).toMatchObject({ code: "REFUND_REQUIRES_APPROVED_RETURN" });
  });

  it("P4C-15 the audit trail: who, when, from/to, result and notes for every step", async () => {
    const o = await order();
    const id = await returnAt(o.id, "APPROVED");
    const trail = await returnAudit(o.id);
    expect(trail.map((a) => [a.action, a.from ?? null, a.to ?? null, a.userId])).toEqual([
      ["return.requested", null, null, userIds.full],
      ["return.status", "REQUESTED", "RECEIVED", userIds.warehouse],
      ["return.status", "RECEIVED", "INSPECTED", userIds.warehouse],
      // RIV-REV-024: the goods go back on the shelf only when the return is APPROVED (never at inspection, which left phantom
      // stock behind when the return was then rejected). Journaled by the approver, in the approval's own transaction.
      ["return.stock_restored", null, null, userIds.approver],
      ["return.status", "INSPECTED", "APPROVED", userIds.approver],
    ]);
    expect(trail[2]).toMatchObject({ inspectionResult: "PASSED", note: NOTE });
    expect(trail[4]).toMatchObject({ note: "Approved for a full refund" });
    const row = await returnOf(id);
    expect(row).toMatchObject({
      receivedById: userIds.warehouse,
      inspectedById: userIds.warehouse,
      inspectionResult: "PASSED",
      decidedById: userIds.approver,
      decisionNote: "Approved for a full refund",
    });
    expect(row.receivedAt!.getTime()).toBeLessThanOrEqual(row.inspectedAt!.getTime());
    expect(row.inspectedAt!.getTime()).toBeLessThanOrEqual(row.decidedAt!.getTime());
  });

  it("P4C-16 the order detail: returns for orders.view, eligibility from the backend for those who refund", async () => {
    const o = await order();
    const id = await returnAt(o.id, "INSPECTED");
    const before = await http("get", `/api/v1/admin/orders/${o.id}`, "refunder");
    expect(before.body.returns.map((r: { id: string }) => r.id)).toEqual([id]);
    expect(before.body.refundEligibility).toEqual({
      allowed: false,
      code: "REFUND_REQUIRES_APPROVED_RETURN",
      returnId: null,
    });
    const viewer = await http("get", `/api/v1/admin/orders/${o.id}`, "viewer");
    expect(viewer.body.returns).toHaveLength(1);
    expect(viewer.body).not.toHaveProperty("refundEligibility");
    expect(
      (await http("post", `${R(id)}/approve`, "approver").send({ note: "Approved after inspection" })).status,
    ).toBe(200);
    const after = await http("get", `/api/v1/admin/orders/${o.id}`, "refunder");
    expect(after.body.refundEligibility).toEqual({ allowed: true, code: null, returnId: id });
    const cod = await order({ method: PaymentMethod.COD });
    expect((await http("get", `/api/v1/admin/orders/${cod.id}`, "refunder")).body.refundEligibility).toBeNull();
  });

  // ------------------------------------------------------------------ races

  it("P4C-17 two administrators approve at once: one approval, one audit entry", async () => {
    const o = await order();
    const id = await returnAt(o.id, "INSPECTED");
    const results = await Promise.all(
      [1, 2].map(() => http("post", `${R(id)}/approve`, "approver").send({ note: "Approved after inspection" })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect((await returnOf(id)).status).toBe("APPROVED");
    expect((await returnAudit(o.id)).filter((a) => a.to === "APPROVED")).toHaveLength(1);
  });

  it("P4C-18 approval racing rejection (5 + 5 at once): exactly one decision", async () => {
    const o = await order();
    const id = await returnAt(o.id, "INSPECTED");
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () =>
        http("post", `${R(id)}/approve`, "approver").send({ note: "Approve the return" }),
      ),
      ...Array.from({ length: 5 }, () =>
        http("post", `${R(id)}/reject`, "approver").send({ note: "Reject the return" }),
      ),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const final = (await returnOf(id)).status;
    expect(["APPROVED", "REJECTED"]).toContain(final);
    const decisions = (await returnAudit(o.id)).filter((a) => a.from === "INSPECTED");
    expect(decisions).toHaveLength(1);
    expect(decisions[0].to).toBe(final);
  });

  it("P4C-19 refund racing the approval: a refund exists only if the approval committed before its claim", async () => {
    for (let i = 0; i < 4; i++) {
      const o = await order();
      const id = await returnAt(o.id, "INSPECTED");
      const [approved, refunded] = await Promise.all([
        http("post", `${R(id)}/approve`, "approver").send({ note: "Approved after inspection" }),
        refund(o.id),
      ]);
      expect(approved.status).toBe(200);
      const rows = await refundsOf(o.id);
      if (refunded.status === 200) {
        expect(rows).toHaveLength(1);
        expect(rows[0].returnRequestId).toBe(id);
      } else {
        expect(refunded.body).toMatchObject({ code: "REFUND_REQUIRES_APPROVED_RETURN" });
        expect(rows).toHaveLength(0);
      }
    }
  });

  it("P4C-20 the approval is closed after the eligibility check but before the claim: the claim re-checks and refuses", async () => {
    const o = await order();
    const id = await returnAt(o.id, "APPROVED");
    const detail = await http("get", `/api/v1/admin/orders/${o.id}`, "full");
    expect(detail.body.refundEligibility.allowed).toBe(true); // what the page saw
    // The return is closed between refundTransaction's first check and its claim transaction.
    const origTx = prismaSvc.$transaction.bind(prismaSvc) as (...a: any[]) => Promise<any>;
    const spy = jest.spyOn(prismaSvc, "$transaction").mockImplementationOnce((async (...args: any[]) => {
      await db.returnRequest.update({ where: { id }, data: { status: "CLOSED" } });
      return origTx(...args);
    }) as any);
    const calls = refundCalls;
    const res = await refund(o.id);
    spy.mockRestore();
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "REFUND_REQUIRES_APPROVED_RETURN" });
    expect(refundCalls).toBe(calls);
    expect(await refundsOf(o.id)).toHaveLength(0);
    expect(await statusOf(o.id)).toBe("DELIVERED/PAID");
  });

  it("P4C-21 refund racing a return change: closing the approval while Paymob is answering is refused", async () => {
    const o = await order();
    const id = await returnAt(o.id, "APPROVED");
    let answer!: (r: Response) => void;
    refundReply = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    const pending = refund(o.id).then((r) => r);
    await new Promise((r) => setTimeout(r, 300));
    const close = await http("patch", R(id), "warehouse").send({ status: "CLOSED" });
    expect(close.status).toBe(400);
    expect(close.body).toMatchObject({ code: "RETURN_REFUND_IN_PROGRESS" });
    answer(okRefund());
    expect((await pending).status).toBe(200);
    expect((await returnOf(id)).status).toBe("APPROVED");
    // once the refund is confirmed the return can be closed
    expect((await http("patch", R(id), "warehouse").send({ status: "CLOSED", note: "Refund done" })).status).toBe(200);
  });

  it("P4C-22 five concurrent Paymob confirmations of a shipped order's refund: one CONFIRMED, one event, no false journal entry", async () => {
    const o = await order({ status: OrderStatus.SHIPPED });
    const rid = await returnAt(o.id, "APPROVED");
    const row = await db.refund.create({
      data: {
        orderId: o.id,
        amountCents: 10000,
        paymobTransactionId: `tx-${o.id}`,
        idempotencyKey: `${tag}-5c`,
        status: RefundStatus.PROCESSING,
        processingAt: new Date(),
        returnRequestId: rid,
      },
    });
    const svc = paymob as any;
    const current = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        svc.recordAcceptedRefund({
          order: current,
          refundId: row.id,
          paymobRefundId: `PMB${tag}5`,
          refundAmountCents: 10000,
          totalCents: 10000,
          journal: svc.refundJournal(o.id, row.id, 10000),
        }),
      ),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await statusOf(o.id)).toBe("REFUNDED/REFUNDED");
    expect(await db.refund.count({ where: { orderId: o.id, status: RefundStatus.CONFIRMED } })).toBe(1);
    expect(await db.agentOutbox.count({ where: { id: paymentRefundedEventId(row.id) } })).toBe(1);
    expect(await db.auditLog.count({ where: { entityId: o.id, action: REFUND_JOURNAL.unconfirmed } })).toBe(0);
  });
});
