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
import { PermissionsService } from "../auth/permissions.service";
import { OrdersService } from "../orders/orders.service";
import {
  PaymobService,
  REFUND_JOURNAL,
  REFUND_STALE_PENDING_MS,
  paymentRefundedEventId,
} from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 4B: refund monitoring and resolution on a real PostgreSQL (temporary QA database only).
 * Real AppModule, real roles and permissions, real outbox. Paymob is a fetch mock: no real refund.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("Phase 4B refund management (real PostgreSQL)", () => {
  const tag = `p4b${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let orders: OrdersService;
  let paymob: PaymobService;
  const tokens: Record<"full" | "viewer" | "refunder" | "customer", string> = {
    full: "",
    viewer: "",
    refunder: "",
    customer: "",
  };
  let categoryId = "";
  let productId = "";
  const roleIds: string[] = [];
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  let refundCalls = 0;
  let refundReply: () => Promise<Response> = async () => {
    throw new Error("socket hang up");
  };

  const http = (method: "get" | "post", path: string, who: keyof typeof tokens = "full") =>
    request(server)[method](path).set("Authorization", `Bearer ${tokens[who]}`);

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
  /** A card order whose refund ended UNKNOWN (Paymob did not answer). */
  async function unknownRefund() {
    const o = await paidOrder();
    refundReply = async () => {
      throw new Error("socket hang up");
    };
    await expect(paymob.refundTransaction(o.id)).rejects.toThrow();
    const row = await db.refund.findFirstOrThrow({ where: { orderId: o.id } });
    expect(row.status).toBe(RefundStatus.UNKNOWN);
    return { order: o, refund: row };
  }
  const confirmBody = (paymobReference: string) => ({
    outcome: "CONFIRMED",
    note: "Seen as refunded in the Paymob dashboard",
    paymobReference,
    confirmVerified: true,
  });
  const failBody = () => ({ outcome: "FAILED", note: "Not in the Paymob refunds list", confirmVerified: true });
  const resolvePath = (orderId: string, refundId: string) =>
    `/api/v1/admin/orders/${orderId}/refunds/${refundId}/resolve`;
  const refundedEvents = (refundId: string) =>
    db.agentOutbox.count({ where: { type: "payment.refunded", id: paymentRefundedEventId(refundId) } });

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
    const viewerRole = await roleWith("viewer", ["orders.view", "refunds.view"]);
    const refunderRole = await roleWith("refunder", ["orders.view", "orders.refund"]);
    const users: Array<[keyof typeof tokens, UserRole, string | null]> = [
      ["full", UserRole.ADMIN, fullAdmin.id],
      ["viewer", UserRole.ADMIN, viewerRole],
      ["refunder", UserRole.ADMIN, refunderRole],
      ["customer", UserRole.CUSTOMER, null],
    ];
    for (const [who, role, roleId] of users) {
      await db.user.create({
        data: {
          email: `${tag}-${who}@example.com`,
          fullName: `QA ${who}`,
          passwordHash: hash,
          role,
          ...(roleId ? { roleId } : {}),
        },
      });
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
      await db.agentOutbox
        .deleteMany({
          where: {
            OR: [
              { id: { in: refundIds.map(paymentRefundedEventId) } },
              ...ids.map((id) => ({ payload: { string_contains: id } })),
            ],
          },
        })
        .catch(() => undefined);
      await db.refund.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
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
      await db.role.deleteMany({ where: { id: { in: roleIds } } });
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  describe("LIST. GET /api/v1/admin/refunds", () => {
    it("P4B-L1 lists refunds with their order, amount, state, Paymob ids and history; nothing private", async () => {
      const { order, refund } = await unknownRefund();
      const res = await http("get", `/api/v1/admin/refunds?orderId=${order.id}`);
      expect(res.status).toBe(200);
      expect(res.body.meta).toMatchObject({ page: 1, limit: 20, total: 1, totalPages: 1 });
      const [row] = res.body.data;
      expect(row).toMatchObject({
        id: refund.id,
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: "UNKNOWN",
        amountCents: 10000,
        amount: "100.00",
        currency: "EGP",
        paymobTransactionId: `tx-${order.id}`,
        paymobRefundId: null,
        requiresManualReview: true,
        reviewReason: "UNKNOWN_OUTCOME",
        legacy: false,
      });
      expect(row.history.map((h: { action: string }) => h.action)).toEqual([
        REFUND_JOURNAL.claimed,
        REFUND_JOURNAL.unconfirmed,
      ]);
      const text = JSON.stringify(res.body);
      for (const secret of [
        "customerEmail",
        "shippingPhone",
        "shippingAddress",
        "passwordHash",
        "paymentSessionId",
        "guestAccessToken",
      ]) {
        expect(text).not.toContain(secret);
      }
    });

    it("P4B-L2 every state filter returns only that state; several states can be combined", async () => {
      const { order: unknownOrder } = await unknownRefund();
      const confirmedOrder = await paidOrder();
      refundReply = async () => ({ ok: true, json: async () => ({ id: `${tag}-auto-1` }) }) as unknown as Response;
      await paymob.refundTransaction(confirmedOrder.id);
      const failedOrder = await paidOrder();
      refundReply = async () => ({ ok: false, status: 400, text: async () => "refused" }) as unknown as Response;
      await expect(paymob.refundTransaction(failedOrder.id)).rejects.toThrow();
      const stuck = await paidOrder();
      const old = new Date(Date.now() - REFUND_STALE_PENDING_MS - 60_000);
      await db.refund.create({
        data: {
          orderId: stuck.id,
          amountCents: 10000,
          paymobTransactionId: `tx-${stuck.id}`,
          idempotencyKey: `${tag}-stuck`,
          status: RefundStatus.PENDING,
          createdAt: old,
        },
      });
      const processing = await paidOrder();
      await db.refund.create({
        data: {
          orderId: processing.id,
          amountCents: 10000,
          paymobTransactionId: `tx-${processing.id}`,
          idempotencyKey: `${tag}-proc`,
          status: RefundStatus.PROCESSING,
          processingAt: new Date(),
        },
      });

      for (const status of Object.values(RefundStatus)) {
        const res = await http("get", `/api/v1/admin/refunds?status=${status}&limit=100`);
        expect(res.status).toBe(200);
        expect(res.body.data.length).toBeGreaterThan(0);
        expect(new Set(res.body.data.map((r: { status: string }) => r.status))).toEqual(new Set([status]));
      }
      const mixed = await http("get", "/api/v1/admin/refunds?status=UNKNOWN,FAILED&limit=100");
      expect(new Set(mixed.body.data.map((r: { status: string }) => r.status))).toEqual(new Set(["UNKNOWN", "FAILED"]));
      const review = await http("get", "/api/v1/admin/refunds?needsReview=true&limit=100");
      const reviewOrders = review.body.data.map((r: { orderId: string }) => r.orderId);
      expect(reviewOrders).toEqual(expect.arrayContaining([unknownOrder.id, stuck.id]));
      expect(reviewOrders).not.toContain(processing.id); // fresh PROCESSING is still automatic
      expect(review.body.data.find((r: { orderId: string }) => r.orderId === stuck.id)).toMatchObject({
        reviewReason: "STALE_PENDING",
      });
    });

    it("P4B-L3 pagination: pages do not overlap and cover every row; limit is capped at 100", async () => {
      const first = await http("get", "/api/v1/admin/refunds?limit=2&page=1&sort=createdAt&order=asc");
      const second = await http("get", "/api/v1/admin/refunds?limit=2&page=2&sort=createdAt&order=asc");
      expect(first.status).toBe(200);
      const ids = [...first.body.data, ...second.body.data].map((r: { id: string }) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(first.body.meta.total).toBeGreaterThanOrEqual(4);
      expect((await http("get", "/api/v1/admin/refunds?limit=101")).status).toBe(400);
    });

    it("P4B-L4 invalid parameters are refused (400)", async () => {
      for (const q of [
        "status=DONE",
        "status=UNKNOWN,BAD",
        "sort=amountCents",
        "order=up",
        "page=0",
        "limit=0",
        "orderId=../x",
        "needsReview=maybe",
        "extra=1",
      ]) {
        expect([q, (await http("get", `/api/v1/admin/refunds?${q}`)).status]).toEqual([q, 400]);
      }
    });

    it("P4B-L5 summary counts per state and how many need review match the database", async () => {
      const res = await http("get", "/api/v1/admin/refunds/summary");
      expect(res.status).toBe(200);
      for (const status of Object.values(RefundStatus)) {
        expect(res.body.counts[status]).toBe(await db.refund.count({ where: { status } }));
      }
      const listed = await http("get", "/api/v1/admin/refunds?needsReview=true&limit=1");
      expect(res.body.needsReview).toBe(listed.body.meta.total);
    });

    it("P4B-L6 who may view: refunds.view yes; orders.refund alone no; customers and anonymous no", async () => {
      expect((await http("get", "/api/v1/admin/refunds", "viewer")).status).toBe(200);
      expect((await http("get", "/api/v1/admin/refunds/summary", "viewer")).status).toBe(200);
      expect((await http("get", "/api/v1/admin/refunds", "refunder")).status).toBe(403);
      expect((await http("get", "/api/v1/admin/refunds", "customer")).status).toBe(403);
      expect((await request(server).get("/api/v1/admin/refunds")).status).toBe(401);
    });

    it("P4B-L7 the admin order detail lists every refund attempt of that order only", async () => {
      const o = await paidOrder();
      refundReply = async () => ({ ok: false, status: 400, text: async () => "refused" }) as unknown as Response;
      await expect(paymob.refundTransaction(o.id)).rejects.toThrow();
      refundReply = async () => {
        throw new Error("socket hang up");
      };
      await expect(paymob.refundTransaction(o.id)).rejects.toThrow();
      const res = await http("get", `/api/v1/admin/orders/${o.id}`);
      expect(res.status).toBe(200);
      expect(res.body.refunds.map((r: { status: string }) => r.status)).toEqual(["UNKNOWN", "FAILED"]);
      expect(res.body.refunds.every((r: { orderId: string }) => r.orderId === o.id)).toBe(true);
    });
  });

  describe("RESOLVE. POST /admin/orders/:id/refunds/:refundId/resolve", () => {
    it("P4B-R1 CONFIRMED: order refunded, row confirmed with the reference, decision journalled, one payment.refunded in the outbox", async () => {
      const { order, refund } = await unknownRefund();
      const before = refundCalls;
      const res = await http("post", resolvePath(order.id, refund.id)).send(confirmBody(`${tag}-PMB-1`));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ refundId: refund.id, orderId: order.id, status: "CONFIRMED" });
      expect(await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
        status: RefundStatus.CONFIRMED,
        paymobRefundId: `${tag}-PMB-1`,
      });
      expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
        status: OrderStatus.REFUNDED,
        paymentStatus: PaymentStatus.REFUNDED,
      });
      const fullAdmin = await db.user.findFirstOrThrow({ where: { email: `${tag}-full@example.com` } });
      const decision = await db.auditLog.findFirstOrThrow({
        where: { entityId: order.id, action: REFUND_JOURNAL.confirmed },
      });
      expect(decision.userId).toBe(fullAdmin.id);
      expect(decision.changes).toMatchObject({
        refundId: refund.id,
        outcome: "CONFIRMED",
        note: "Seen as refunded in the Paymob dashboard",
        paymobReference: `${tag}-PMB-1`,
        verifiedInPaymob: true,
      });
      expect(await refundedEvents(refund.id)).toBe(1);
      expect(refundCalls - before).toBe(0); // resolution never calls Paymob
      // and the list shows the decision in the history
      const listed = await http("get", `/api/v1/admin/refunds?orderId=${order.id}`);
      expect(listed.body.data[0].history.at(-1)).toMatchObject({
        action: REFUND_JOURNAL.confirmed,
        manual: true,
        note: "Seen as refunded in the Paymob dashboard",
        paymobReference: `${tag}-PMB-1`,
        actor: { fullName: "QA full" },
      });
    });

    it("P4B-R2 five concurrent resolutions (both outcomes): one decision, at most one event, never both", async () => {
      const { order, refund } = await unknownRefund();
      const bodies = [
        confirmBody(`${tag}-PMB-2`),
        failBody(),
        confirmBody(`${tag}-PMB-2`),
        failBody(),
        confirmBody(`${tag}-PMB-2`),
      ];
      const results = await Promise.all(bodies.map((b) => http("post", resolvePath(order.id, refund.id)).send(b)));
      for (const r of results) expect([200, 409]).toContain(r.status);
      const row = await db.refund.findUniqueOrThrow({ where: { id: refund.id } });
      expect([RefundStatus.CONFIRMED, RefundStatus.FAILED]).toContain(row.status);
      expect(
        await db.auditLog.count({
          where: {
            entityId: order.id,
            action: { in: [REFUND_JOURNAL.confirmed, REFUND_JOURNAL.released] },
            changes: { path: ["manual"], equals: true },
          },
        }),
      ).toBe(1);
      expect(await refundedEvents(refund.id)).toBe(row.status === RefundStatus.CONFIRMED ? 1 : 0);
      const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(o.status).toBe(row.status === RefundStatus.CONFIRMED ? OrderStatus.REFUNDED : OrderStatus.PAID);
    });

    it("P4B-R3 the same request again is a replay (200, replayed), with no second journal entry or event", async () => {
      const { order, refund } = await unknownRefund();
      await http("post", resolvePath(order.id, refund.id))
        .send(confirmBody(`${tag}-PMB-3`))
        .expect(200);
      const again = await http("post", resolvePath(order.id, refund.id)).send(confirmBody(`${tag}-PMB-3`));
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ status: "CONFIRMED", replayed: true });
      expect(await db.auditLog.count({ where: { entityId: order.id, action: REFUND_JOURNAL.confirmed } })).toBe(1);
      expect(await refundedEvents(refund.id)).toBe(1);
      const other = await http("post", resolvePath(order.id, refund.id)).send(failBody());
      expect(other.status).toBe(409);
      expect(other.body.code).toBe("REFUND_NOT_RESOLVABLE");
    });

    it("P4B-R4 missing note, reference or verification, and a reference on FAILED, are refused (400 + code)", async () => {
      const { order, refund } = await unknownRefund();
      const cases: Array<[Record<string, unknown>, string | null]> = [
        [
          { outcome: "CONFIRMED", note: "Seen in Paymob dashboard", confirmVerified: true },
          "REFUND_RESOLUTION_REFERENCE_REQUIRED",
        ],
        [
          { outcome: "CONFIRMED", note: "", paymobReference: "X1", confirmVerified: true },
          "REFUND_RESOLUTION_NOTE_REQUIRED",
        ],
        [
          { outcome: "CONFIRMED", note: "Seen in Paymob dashboard", paymobReference: "X1", confirmVerified: false },
          "REFUND_RESOLUTION_UNVERIFIED",
        ],
        [
          { outcome: "FAILED", note: "Not there", paymobReference: "X1", confirmVerified: true },
          "REFUND_RESOLUTION_REFERENCE_CONFLICT",
        ],
        [
          {
            outcome: "CONFIRMED",
            note: "Seen in Paymob dashboard",
            paymobReference: "<script>",
            confirmVerified: true,
          },
          null,
        ],
        [{ outcome: "MAYBE", note: "Seen in Paymob dashboard", confirmVerified: true }, null],
        [{ outcome: "FAILED", note: "Not in Paymob", confirmVerified: true, extra: 1 }, null],
      ];
      for (const [body, code] of cases) {
        const res = await http("post", resolvePath(order.id, refund.id)).send(body);
        expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 400]);
        if (code) expect(res.body.code).toBe(code);
      }
      expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(RefundStatus.UNKNOWN);
    });

    it("P4B-R5 who may resolve: refunds.resolve (full_admin) only; orders.refund or refunds.view alone are 403", async () => {
      const { order, refund } = await unknownRefund();
      for (const who of ["refunder", "viewer", "customer"] as const) {
        expect([who, (await http("post", resolvePath(order.id, refund.id), who).send(failBody())).status]).toEqual([
          who,
          403,
        ]);
      }
      expect((await request(server).post(resolvePath(order.id, refund.id)).send(failBody())).status).toBe(401);
      expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(RefundStatus.UNKNOWN);
    });

    it("P4B-R6 a refund resolved through another order's URL is not found (no IDOR)", async () => {
      const a = await unknownRefund();
      const b = await paidOrder();
      const res = await http("post", resolvePath(b.id, a.refund.id)).send(failBody());
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("REFUND_NOT_FOUND");
    });

    it("P4B-R7 a refund that is not UNKNOWN cannot be resolved; a confirmed one cannot be failed", async () => {
      const o = await paidOrder();
      refundReply = async () => ({ ok: true, json: async () => ({ id: `${tag}-auto-7` }) }) as unknown as Response;
      await paymob.refundTransaction(o.id);
      const row = await db.refund.findFirstOrThrow({ where: { orderId: o.id } });
      const res = await http("post", resolvePath(o.id, row.id)).send(failBody());
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("REFUND_NOT_RESOLVABLE");
      expect(await db.refund.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        status: RefundStatus.CONFIRMED,
      });
    });

    it("P4B-R8 event write blocked (outbox already holds the id): nothing committed; the refund stays UNKNOWN", async () => {
      const { order, refund } = await unknownRefund();
      await db.agentOutbox.create({
        data: { id: paymentRefundedEventId(refund.id), type: "payment.refunded", payload: {}, status: "delivered" },
      });
      const res = await http("post", resolvePath(order.id, refund.id)).send(confirmBody(`${tag}-PMB-8`));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("REFUND_REFERENCE_IN_USE");
      expect(await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
        status: RefundStatus.UNKNOWN,
        paymobRefundId: null,
      });
      expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ status: OrderStatus.PAID });
      expect(await db.auditLog.count({ where: { entityId: order.id, action: REFUND_JOURNAL.confirmed } })).toBe(0);
      expect(await refundedEvents(refund.id)).toBe(1); // only the pre-existing row
    });

    it("P4B-R9 FAILED: order stays PAID, no event, and the next refund is a new attempt (one Paymob call)", async () => {
      const { order, refund } = await unknownRefund();
      const res = await http("post", resolvePath(order.id, refund.id)).send(failBody());
      expect(res.status).toBe(200);
      expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
      });
      expect(await refundedEvents(refund.id)).toBe(0);
      const before = refundCalls;
      refundReply = async () => ({ ok: true, json: async () => ({ id: `${tag}-auto-9` }) }) as unknown as Response;
      const again = await http("post", `/api/v1/admin/orders/${order.id}/refund`)
        .set("Idempotency-Key", `${tag}-retry-9`)
        .send({});
      expect(again.status).toBe(200);
      expect(refundCalls - before).toBe(1);
      expect(
        (await db.refund.findMany({ where: { orderId: order.id }, orderBy: { createdAt: "asc" } })).map(
          (r) => r.status,
        ),
      ).toEqual([RefundStatus.FAILED, RefundStatus.CONFIRMED]);
    });

    it("P4B-R10 a Paymob reference already used for another refund is refused; nothing changes", async () => {
      const a = await unknownRefund();
      const b = await unknownRefund();
      await http("post", resolvePath(a.order.id, a.refund.id))
        .send(confirmBody(`${tag}-PMB-10`))
        .expect(200);
      const res = await http("post", resolvePath(b.order.id, b.refund.id)).send(confirmBody(`${tag}-PMB-10`));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("REFUND_REFERENCE_IN_USE");
      expect((await db.refund.findUniqueOrThrow({ where: { id: b.refund.id } })).status).toBe(RefundStatus.UNKNOWN);
    });
  });
});
