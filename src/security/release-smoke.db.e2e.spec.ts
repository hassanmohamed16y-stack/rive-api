process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";
process.env.TWO_FACTOR_ENCRYPTION_KEY = "c".repeat(64); // test-only 32-byte key
process.env.INTERNAL_CRON_SECRET = "test-only-internal-cron-secret-0123456789";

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
  Size,
  UserRole,
} from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { PermissionsService } from "../auth/permissions.service";
import { PUBLIC_SITE_SETTINGS_FIELDS } from "../settings/site-settings.controller";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Release smoke: the launch configuration (card payment OFF; COD, InstaPay and Vodafone Cash ON)
 * over HTTP, with the exact requests the storefront and the dashboard send. Real AppModule on a
 * temporary PostgreSQL; every outbound HTTP call is intercepted, so nothing leaves the machine and
 * Paymob is never contacted. Synthetic data, tagged and removed.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("Release smoke: launch configuration (real PostgreSQL)", () => {
  const tag = `rel${Date.now()}`;
  const password = "Password123!";
  const cityLabel = `QA City ${tag}`;
  const CRON = process.env.INTERNAL_CRON_SECRET as string;
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let adminToken = "";
  let limitedToken = "";
  let categoryId = "";
  let productId = "";
  let productSlug = "";
  let variantId = "";
  let roleId = "";
  let settingsBefore: Record<string, unknown> | null = null;
  const savedGate = process.env.PAYMOB_CARD_PAYMENTS_ENABLED;
  const outbound: string[] = [];
  const realFetch = global.fetch;

  const phone = (n: number) => `0102${String(n).padStart(7, "0")}`;
  const body = (paymentMethod: string | undefined, n: number, extra: Record<string, unknown> = {}) => ({
    customerName: "QA Buyer",
    shippingAddress: "1 QA Street",
    shippingCity: cityLabel,
    shippingPhone: phone(n),
    ...(paymentMethod ? { paymentMethod } : {}),
    items: [{ productVariantId: variantId, quantity: 1 }],
    ...extra,
  });
  const stock = async () => (await db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stock;
  const orderCount = () => db.order.count({ where: { items: { some: { productVariantId: variantId } } } });
  const admin = (token = adminToken) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async (input: unknown) => {
      outbound.push(String(input));
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as typeof fetch;
    delete process.env.PAYMOB_CARD_PAYMENTS_ENABLED; // the launch default: the server gate is closed
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    db = createPrismaClient();
    await moduleRef.get(PermissionsService).syncPermissionCatalog();
    const auth = moduleRef.get(AuthService);

    settingsBefore = (await db.siteSettings.findUnique({ where: { id: "default" } })) as Record<string, unknown> | null;
    const launch = {
      codEnabled: true,
      // The business switch is ON on purpose: the server gate alone must keep card payment off.
      cardPaymentEnabled: true,
      instapayEnabled: true,
      instapayAddress: "rive@instapay",
      vodafoneCashEnabled: true,
      vodafoneCashNumber: "01012345678",
      isMaintenanceMode: false,
      minimumOrderAmount: 0,
    };
    await db.siteSettings.upsert({ where: { id: "default" }, update: launch, create: { id: "default", ...launch } });

    const hash = await bcrypt.hash(password, 4);
    let fullAdmin = await db.role.findUnique({ where: { name: "full_admin" } });
    if (!fullAdmin) fullAdmin = await db.role.create({ data: { name: "full_admin", label: "Full Admin" } });
    const view = await db.permission.findMany({ where: { key: { in: ["orders.view"] } } });
    roleId = (
      await db.role.create({
        data: {
          name: `${tag}-viewer`,
          label: "viewer",
          permissions: { create: view.map((p) => ({ permissionId: p.id })) },
        },
      })
    ).id;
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
      data: {
        email: `${tag}-viewer@example.com`,
        fullName: "QA Viewer",
        passwordHash: hash,
        role: UserRole.ADMIN,
        roleId,
      },
    });
    adminToken = ((await auth.login({ email: `${tag}-admin@example.com`, password })) as { accessToken: string })
      .accessToken;
    limitedToken = ((await auth.login({ email: `${tag}-viewer@example.com`, password })) as { accessToken: string })
      .accessToken;

    await db.shippingZone.create({ data: { cityLabel, price: 30, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productSlug = `qa-product-${tag}`;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: productSlug, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
    variantId = (
      await db.productVariant.create({ data: { productId, sku: `${tag}-1`, size: Size.M, price: 100, stock: 20 } })
    ).id;
  });

  afterAll(async () => {
    global.fetch = realFetch;
    if (savedGate === undefined) delete process.env.PAYMOB_CARD_PAYMENTS_ENABLED;
    else process.env.PAYMOB_CARD_PAYMENTS_ENABLED = savedGate;
    if (db) {
      const ids = (
        await db.order.findMany({ where: { items: { some: { productVariantId: variantId } } }, select: { id: true } })
      ).map((o) => o.id);
      await db.returnRequest.deleteMany({ where: { orderId: { in: ids } } });
      await db.refund.deleteMany({ where: { orderId: { in: ids } } });
      await db.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await db.agentOutbox
        .deleteMany({ where: { OR: ids.map((id) => ({ payload: { string_contains: id } })) } })
        .catch(() => undefined);
      await db.orderItem.deleteMany({ where: { orderId: { in: ids } } });
      await db.order.deleteMany({ where: { id: { in: ids } } });
      await db.productVariant.deleteMany({ where: { productId } });
      await db.product.deleteMany({ where: { id: productId } });
      await db.category.deleteMany({ where: { id: categoryId } });
      await db.shippingZone.deleteMany({ where: { cityLabel } });
      const users = (await db.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await db.refreshToken.deleteMany({ where: { userId: { in: users } } });
      await db.auditLog.deleteMany({ where: { userId: { in: users } } }).catch(() => undefined);
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.role.deleteMany({ where: { id: roleId } });
      if (settingsBefore) {
        const { id: _id, createdAt: _c, updatedAt: _u, ...restore } = settingsBefore;
        await db.siteSettings.update({ where: { id: "default" }, data: restore as never });
      }
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  describe("storefront -> backend", () => {
    it("SMOKE-S1 public settings: only the listed fields, card not available, the other methods on", async () => {
      const res = await request(server).get("/api/v1/settings/site/public");
      expect(res.status).toBe(200);
      const allowed = new Set<string>([...PUBLIC_SITE_SETTINGS_FIELDS, "cardPaymentAvailable"]);
      for (const key of Object.keys(res.body)) expect(allowed.has(key)).toBe(true);
      expect(res.body).not.toHaveProperty("cardPaymentGateOpen");
      expect(res.body).toMatchObject({
        cardPaymentEnabled: true, // the business switch is on ...
        cardPaymentAvailable: false, // ... and the closed server gate still keeps card payment off
        codEnabled: true,
        instapayEnabled: true,
        instapayAddress: "rive@instapay",
        vodafoneCashEnabled: true,
        vodafoneCashNumber: "01012345678",
        isMaintenanceMode: false,
      });
      expect(JSON.stringify(res.body)).not.toMatch(/test-only|secret|hmac|api[-_]?key/i);
    });

    it("SMOKE-S2 catalog: the product list and the product page", async () => {
      const list = await request(server).get("/api/v1/products").query({ limit: 100 });
      expect(list.status).toBe(200);
      expect(Array.isArray(list.body.data)).toBe(true);
      expect(list.body.meta).toBeDefined();
      const one = await request(server).get(`/api/v1/products/${productSlug}`);
      expect(one.status).toBe(200);
      expect(one.body.slug).toBe(productSlug);
      expect(one.body.variants.map((v: { id: string }) => v.id)).toContain(variantId);
    });

    it("SMOKE-S3 a COD order: created, stock taken once, readable only with its access token, trackable by phone", async () => {
      const before = await stock();
      const res = await request(server).post("/api/v1/orders").send(body("COD", 1));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        paymentMethod: "COD",
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
      });
      expect(typeof res.body.orderNumber).toBe("string");
      expect(typeof res.body.guestAccessToken).toBe("string");
      expect(await stock()).toBe(before - 1);

      const mine = await request(server)
        .get(`/api/v1/orders/${res.body.orderNumber}`)
        .set("X-Order-Access-Token", res.body.guestAccessToken);
      expect(mine.status).toBe(200);
      expect(mine.body.orderNumber).toBe(res.body.orderNumber);
      const noToken = await request(server).get(`/api/v1/orders/${res.body.orderNumber}`);
      expect([401, 403, 404]).toContain(noToken.status);
      const wrongToken = await request(server)
        .get(`/api/v1/orders/${res.body.orderNumber}`)
        .set("X-Order-Access-Token", "x".repeat(40));
      expect([401, 403, 404]).toContain(wrongToken.status);

      const track = await request(server)
        .post("/api/v1/orders/track")
        .send({ orderNumber: res.body.orderNumber, phone: phone(1) });
      expect([200, 201]).toContain(track.status);
      expect(track.body.orderNumber).toBe(res.body.orderNumber);
      const wrongPhone = await request(server)
        .post("/api/v1/orders/track")
        .send({ orderNumber: res.body.orderNumber, phone: phone(999) });
      expect(wrongPhone.status).toBeGreaterThanOrEqual(400);
    });

    it.each([
      ["InstaPay", PaymentMethod.INSTAPAY, 2],
      ["Vodafone Cash", PaymentMethod.VODAFONE_CASH, 3],
    ])("SMOKE-S4 a %s order: created, waiting for the transfer, stock held", async (_name, method, n) => {
      const before = await stock();
      const res = await request(server).post("/api/v1/orders").send(body(method, n));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        paymentMethod: method,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
      });
      expect(await stock()).toBe(before - 1);
    });

    it.each([
      ["an explicit ONLINE order", "ONLINE"],
      ["an order without a payment method (the default is card)", undefined],
    ])(
      "SMOKE-S5 %s is refused: no order, no stock change, no payment session, Paymob not contacted",
      async (_label, method) => {
        const stockBefore = await stock();
        const ordersBefore = await orderCount();
        outbound.length = 0;
        const res = await request(server)
          .post("/api/v1/orders")
          .send(body(method, 4, { idempotencyKey: `${tag}-card-${method ?? "none"}` }));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("CARD_PAYMENT_UNAVAILABLE");
        expect(await stock()).toBe(stockBefore);
        expect(await orderCount()).toBe(ordersBefore);
        expect(await db.order.count({ where: { idempotencyKey: `${tag}-card-${method ?? "none"}` } })).toBe(0);
        expect(outbound.filter((u) => /paymob/i.test(u))).toEqual([]);
        // The customer then picks COD with the same idempotency key (the storefront keeps it): it works.
        const cod = await request(server)
          .post("/api/v1/orders")
          .send(body("COD", 4, { idempotencyKey: `${tag}-card-${method ?? "none"}` }));
        expect(cod.status).toBe(201);
        expect(cod.body.paymentMethod).toBe("COD");
      },
    );

    it("SMOKE-S6 a repeated request (same idempotency key) returns the same order and takes stock once", async () => {
      const before = await stock();
      const key = `${tag}-idem`;
      const first = await request(server)
        .post("/api/v1/orders")
        .send(body("COD", 5, { idempotencyKey: key }));
      const again = await request(server)
        .post("/api/v1/orders")
        .send(body("COD", 5, { idempotencyKey: key }));
      expect(first.status).toBe(201);
      expect([200, 201]).toContain(again.status);
      expect(again.body.id).toBe(first.body.id);
      expect(await stock()).toBe(before - 1);
    });

    it("SMOKE-S7 failures: unknown variant, more than the stock, unknown city: refused, nothing taken", async () => {
      const before = await stock();
      const count = await orderCount();
      const unknown = await request(server)
        .post("/api/v1/orders")
        .send({ ...body("COD", 6), items: [{ productVariantId: "does-not-exist", quantity: 1 }] });
      expect(unknown.status).toBeGreaterThanOrEqual(400);
      const tooMany = await request(server)
        .post("/api/v1/orders")
        .send({ ...body("COD", 6), items: [{ productVariantId: variantId, quantity: 9999 }] });
      expect(tooMany.status).toBeGreaterThanOrEqual(400);
      const city = await request(server)
        .post("/api/v1/orders")
        .send(body("COD", 6, { shippingCity: "No Such City" }));
      expect(city.status).toBe(400);
      expect(await stock()).toBe(before);
      expect(await orderCount()).toBe(count);
    });

    it("SMOKE-S8 a card payment session cannot be opened for any order while the gate is closed", async () => {
      const cod = await request(server).post("/api/v1/orders").send(body("COD", 7));
      outbound.length = 0;
      const res = await request(server)
        .post("/api/v1/payments/create-checkout-session")
        .set("X-Order-Access-Token", cod.body.guestAccessToken)
        .send({ orderId: cod.body.id });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(outbound.filter((u) => /paymob/i.test(u))).toEqual([]);
    });
  });

  describe("dashboard -> backend", () => {
    it("SMOKE-A1 session: /auth/me gives the role and permissions; no token is refused", async () => {
      const me = await request(server).get("/api/v1/auth/me").set(admin());
      expect(me.status).toBe(200);
      expect(me.body.role).toBe("ADMIN");
      expect(me.body.roleName).toBe("full_admin");
      expect(Array.isArray(me.body.permissions)).toBe(true);
      expect((await request(server).get("/api/v1/auth/me")).status).toBe(401);
    });

    it("SMOKE-A2 settings: the dashboard sees the business switch, the real availability and the gate state", async () => {
      const res = await request(server).get("/api/v1/settings/site").set(admin());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        cardPaymentEnabled: true,
        cardPaymentAvailable: false,
        cardPaymentGateOpen: false,
      });
      expect((await request(server).get("/api/v1/settings/site")).status).toBe(401);
      expect((await request(server).get("/api/v1/settings/site").set(admin(limitedToken))).status).toBe(403);
      // Saving the switch does not open the gate, and the read-only fields are not accepted back.
      const saved = await request(server)
        .patch("/api/v1/settings/site")
        .set(admin())
        .send({ cardPaymentEnabled: true });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({
        cardPaymentEnabled: true,
        cardPaymentAvailable: false,
        cardPaymentGateOpen: false,
      });
      const forged = await request(server)
        .patch("/api/v1/settings/site")
        .set(admin())
        .send({ cardPaymentAvailable: true });
      expect(forged.status).toBe(400);
    });

    it("SMOKE-A3 orders, refunds and returns lists answer in the shape the dashboard reads; permissions are enforced", async () => {
      const orders = await request(server).get("/api/v1/admin/orders").query({ page: 1, limit: 20 }).set(admin());
      expect(orders.status).toBe(200);
      expect(Array.isArray(orders.body.data)).toBe(true);

      const refunds = await request(server)
        .get("/api/v1/admin/refunds")
        .query({ page: 1, limit: 20, needsReview: "true" })
        .set(admin());
      expect(refunds.status).toBe(200);
      expect(Array.isArray(refunds.body.data)).toBe(true);
      expect(refunds.body.meta).toBeDefined();
      const summary = await request(server).get("/api/v1/admin/refunds/summary").set(admin());
      expect(summary.status).toBe(200);
      expect(typeof summary.body.needsReview).toBe("number");
      expect(summary.body.counts).toBeDefined();

      const returns = await request(server).get("/api/v1/admin/returns").set(admin());
      expect(returns.status).toBe(200);

      // orders.view only: may list orders, may not see refunds or change settings
      expect((await request(server).get("/api/v1/admin/orders").set(admin(limitedToken))).status).toBe(200);
      expect((await request(server).get("/api/v1/admin/refunds").set(admin(limitedToken))).status).toBe(403);
      expect((await request(server).get("/api/v1/admin/refunds/summary").set(admin(limitedToken))).status).toBe(403);
      for (const path of ["/api/v1/admin/orders", "/api/v1/admin/refunds", "/api/v1/admin/returns"]) {
        expect((await request(server).get(path)).status).toBe(401);
      }
    });

    it("SMOKE-A4 a COD order through the dashboard: detail, then a return received -> inspected -> approved", async () => {
      const created = await request(server).post("/api/v1/orders").send(body("COD", 8));
      const detail = await request(server).get(`/api/v1/admin/orders/${created.body.id}`).set(admin());
      expect(detail.status).toBe(200);
      expect(detail.body.id).toBe(created.body.id);
      expect(Array.isArray(detail.body.refunds)).toBe(true);

      await db.order.update({
        where: { id: created.body.id },
        data: { status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID },
      });
      const opened = await request(server)
        .post("/api/v1/admin/returns")
        .set(admin())
        .send({ order: created.body.orderNumber, type: "RETURN", reason: "QA smoke" }); // the dashboard's body
      expect(opened.status).toBe(201);
      const id = opened.body.id;
      // approval before receipt is refused; the viewer may not act at all
      expect(
        (await request(server).post(`/api/v1/admin/returns/${id}/approve`).set(admin()).send({ note: "too early" }))
          .status,
      ).toBeGreaterThanOrEqual(400);
      expect(
        (await request(server).post(`/api/v1/admin/returns/${id}/receive`).set(admin(limitedToken)).send({})).status,
      ).toBe(403);
      expect(
        (await request(server).post(`/api/v1/admin/returns/${id}/receive`).set(admin()).send({ note: "came back" }))
          .status,
      ).toBeLessThan(300);
      expect(
        (
          await request(server)
            .post(`/api/v1/admin/returns/${id}/inspect`)
            .set(admin())
            .send({ result: "PASSED", note: "as new" })
        ).status,
      ).toBeLessThan(300);
      const approved = await request(server)
        .post(`/api/v1/admin/returns/${id}/approve`)
        .set(admin())
        .send({ note: "approved after inspection" });
      expect(approved.status).toBeLessThan(300);
      expect(approved.body.status).toBe("APPROVED");
    });

    it("SMOKE-A5 refund and reconcile actions need their permission (no card order exists at launch)", async () => {
      const created = await request(server).post("/api/v1/orders").send(body("COD", 9));
      const noPermission = await request(server)
        .post("/api/v1/payments/refund")
        .set(admin(limitedToken))
        .send({ orderId: created.body.id });
      expect(noPermission.status).toBe(403);
      expect((await request(server).post("/api/v1/payments/reconcile").set(admin(limitedToken))).status).toBe(403);
      expect((await request(server).post("/api/v1/payments/reconcile")).status).toBe(401);
      const resolve = await request(server)
        .post(`/api/v1/admin/orders/${created.body.id}/refunds/does-not-exist/resolve`)
        .set(admin(limitedToken))
        .send({ outcome: "FAILED", note: "checked in Paymob", confirmVerified: true });
      expect(resolve.status).toBe(403);
    });
  });

  describe("scheduled jobs (called by the GitHub Actions cron)", () => {
    const expire = (secret?: string) => {
      const req = request(server).post("/api/v1/internal/expire-reservations");
      return secret === undefined ? req : req.set("x-internal-cron-secret", secret);
    };

    it("SMOKE-C1 the internal endpoints need the cron secret", async () => {
      expect((await expire()).status).toBe(401);
      expect((await expire("wrong-secret")).status).toBe(401);
      expect((await expire(CRON.slice(0, -1))).status).toBe(401);
      expect((await request(server).post("/api/v1/internal/agent-events/dispatch")).status).toBeGreaterThanOrEqual(401);
      expect(
        (await request(server).post("/api/v1/internal/agent-events/dispatch").set("x-internal-cron-secret", "wrong"))
          .status,
      ).toBeGreaterThanOrEqual(401);
    });

    it("SMOKE-C2 expiry is safe to run twice and in parallel: a lapsed transfer order is cancelled once and its stock returned once", async () => {
      const before = await stock();
      const created = await request(server).post("/api/v1/orders").send(body("INSTAPAY", 10));
      expect(created.status).toBe(201);
      expect(await stock()).toBe(before - 1);
      await db.order.update({
        where: { id: created.body.id },
        data: { reservationExpiresAt: new Date(Date.now() - 60_000) },
      });

      const runs = await Promise.all([expire(CRON), expire(CRON), expire(CRON)]);
      for (const r of runs) expect(r.status).toBe(200);
      const again = await expire(CRON);
      expect(again.status).toBe(200);

      expect(await stock()).toBe(before); // returned exactly once
      const row = await db.order.findUniqueOrThrow({ where: { id: created.body.id } });
      expect([OrderStatus.EXPIRED, OrderStatus.CANCELLED]).toContain(row.status);
      // a COD order has no reservation deadline and is never expired by the job
      // (several COD orders exist for this variant by now and other tests moved some of them on, so look at all of them: none was cancelled)
      const cods = await db.order.findMany({
        where: { paymentMethod: PaymentMethod.COD, items: { some: { productVariantId: variantId } } },
      });
      expect(cods.length).toBeGreaterThan(0);
      expect(cods.filter((o) => o.status === OrderStatus.CANCELLED)).toEqual([]);
    });

    it("SMOKE-C3 the event dispatcher accepts the cron secret and answers with a summary", async () => {
      const res = await request(server)
        .post("/api/v1/internal/agent-events/dispatch")
        .set("x-internal-cron-secret", CRON);
      expect(res.status).toBeLessThan(300);
      expect(typeof res.body).toBe("object");
    });
  });
});
