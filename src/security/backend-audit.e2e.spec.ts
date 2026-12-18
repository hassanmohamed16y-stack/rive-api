process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import * as jwt from "jsonwebtoken";
import { ProductStatus, Size, UserRole } from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { PrismaService } from "../prisma/prisma.service";
import { collectRoutes } from "./route-inventory";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Backend audit against a real NestJS server and real PostgreSQL:
 * 1. every admin route refuses guests (401) and customers (403);
 * 2. security headers, short access tokens, logout kills the session at once;
 * 3. bad input gives a clear 400 and never a 500;
 * 4. the five most important flows work end to end.
 * Rate limits are switched off here (they have their own tests) so the many
 * validation requests below are not answered with 429.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("Backend audit (E2E, real database)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  const stamp = Date.now();
  const password = "Password123!";
  const customerEmail = `audit-customer-${stamp}@example.com`;
  const adminEmail = `audit-admin-${stamp}@example.com`;
  let customerToken = "";
  let adminToken = "";
  let categoryId = "";
  let productId = "";
  let variantId = "";
  let zoneId = "";
  let cityLabel = "";
  const createdProductSlugs: string[] = [];
  const createdCouponCodes: string[] = [];

  const goodOrder = () => ({
    customerName: "Audit Customer",
    shippingAddress: "1 Audit Street",
    shippingCity: cityLabel,
    shippingPhone: "01012345678",
    paymentMethod: "COD",
    items: [{ productVariantId: variantId, quantity: 1 }],
  });

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    prisma = moduleRef.get(PrismaService);
    const auth = moduleRef.get(AuthService);

    const passwordHash = await bcrypt.hash(password, 10);
    await prisma.user.create({
      data: { email: customerEmail, fullName: "Audit Customer", passwordHash, role: UserRole.CUSTOMER },
    });
    let fullAdmin = await prisma.role.findUnique({ where: { name: "full_admin" } });
    if (!fullAdmin) {
      fullAdmin = await prisma.role.create({ data: { name: "full_admin", label: "Full Admin" } });
    }
    await prisma.user.create({
      data: {
        email: adminEmail,
        fullName: "Audit Admin",
        passwordHash,
        role: UserRole.ADMIN,
        roleId: fullAdmin.id,
      },
    });
    customerToken = ((await auth.login({ email: customerEmail, password })) as { accessToken: string }).accessToken;
    adminToken = ((await auth.login({ email: adminEmail, password })) as { accessToken: string }).accessToken;

    cityLabel = `Audit City ${stamp}`;
    zoneId = (await prisma.shippingZone.create({ data: { cityLabel, price: 50, isActive: true } })).id;
    categoryId = (await prisma.category.create({ data: { name: `Audit ${stamp}`, slug: `audit-${stamp}` } })).id;
    productId = (
      await prisma.product.create({
        data: {
          name: "Audit product",
          slug: `audit-product-${stamp}`,
          categoryId,
          price: 300,
          status: ProductStatus.ACTIVE,
        },
      })
    ).id;
    variantId = (
      await prisma.productVariant.create({
        data: { productId, sku: `AUDIT-${stamp}`, size: Size.M, price: 300, stock: 20 },
      })
    ).id;
  });

  afterAll(async () => {
    // A plain client: the app's PrismaService turns deletes of products/orders/users
    // into soft deletes, which would leave rows that block removing the category.
    const raw = createPrismaClient();
    if (prisma) {
      const prisma = raw;
      const productIds = [
        productId,
        ...(await prisma.product.findMany({ where: { slug: { in: createdProductSlugs } }, select: { id: true } })).map(
          (p) => p.id,
        ),
      ].filter(Boolean);
      const orders = await prisma.order.findMany({
        where: { items: { some: { productVariant: { productId: { in: productIds } } } } },
        select: { id: true },
      });
      const orderIds = orders.map((o) => o.id);
      await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
      await prisma.productVariant.deleteMany({ where: { productId: { in: productIds } } });
      await prisma.product.deleteMany({ where: { id: { in: productIds } } });
      if (categoryId) await prisma.category.deleteMany({ where: { id: categoryId } });
      if (zoneId) await prisma.shippingZone.deleteMany({ where: { id: zoneId } });
      if (createdCouponCodes.length) await prisma.coupon.deleteMany({ where: { code: { in: createdCouponCodes } } });
      const users = await prisma.user.findMany({
        where: { email: { in: [customerEmail, adminEmail] } },
        select: { id: true },
      });
      const userIds = users.map((u) => u.id);
      await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await raw.$disconnect();
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  describe("1. admin routes are closed to guests and customers", () => {
    const adminGets = collectRoutes()
      .filter((r) => r.method === "GET" && r.path.includes("/admin/") && !r.path.includes(":"))
      .map((r) => r.path);
    const uniquePaths = [...new Set(adminGets)];

    it("has admin pages to check", () => {
      expect(uniquePaths.length).toBeGreaterThan(30);
    });

    it("answers 401 to every admin page without a token", async () => {
      const open: string[] = [];
      for (const path of uniquePaths) {
        const res = await request(server).get(path);
        if (res.status !== 401) open.push(`${path} -> ${res.status}`);
      }
      expect(open).toEqual([]);
    });

    it("answers 403 to every admin page for a customer", async () => {
      const open: string[] = [];
      for (const path of uniquePaths) {
        const res = await request(server).get(path).set("Authorization", `Bearer ${customerToken}`);
        if (res.status !== 403) open.push(`${path} -> ${res.status}`);
      }
      expect(open).toEqual([]);
    });

    it("rejects admin writes from a customer", async () => {
      const res = await request(server)
        .post("/api/v1/products")
        .set("Authorization", `Bearer ${customerToken}`)
        .send({ name: "Hack", slug: `hack-${stamp}`, price: 1 });
      expect(res.status).toBe(403);
    });

    it("rejects a forged admin token", async () => {
      const forged = jwt.sign({ sub: "nobody", role: "ADMIN" }, "wrong-secret-wrong-secret-wrong-secret");
      const res = await request(server).get("/api/v1/admin/orders").set("Authorization", `Bearer ${forged}`);
      expect(res.status).toBe(401);
    });
  });

  describe("2. headers and tokens", () => {
    it("sends security headers and hides the framework", async () => {
      const res = await request(server).get("/api/v1/products");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBeDefined();
      expect(res.headers["x-powered-by"]).toBeUndefined();
      expect(res.headers["x-robots-tag"]).toBe("noindex, nofollow");
    });

    it("issues access tokens that live one hour at most", () => {
      const payload = jwt.decode(adminToken) as { iat: number; exp: number };
      expect(payload.exp - payload.iat).toBeLessThanOrEqual(3600);
    });

    it("logout stops the access token straight away", async () => {
      const login = await request(server).post("/api/v1/auth/login").send({ email: customerEmail, password });
      expect([200, 201]).toContain(login.status);
      const { accessToken, refreshToken } = login.body as { accessToken: string; refreshToken: string };

      expect((await request(server).get("/api/v1/auth/me").set("Authorization", `Bearer ${accessToken}`)).status).toBe(
        200,
      );
      expect((await request(server).post("/api/v1/auth/logout").send({ refreshToken })).status).toBe(200);
      expect((await request(server).get("/api/v1/auth/me").set("Authorization", `Bearer ${accessToken}`)).status).toBe(
        401,
      );
    });
  });

  describe("3. bad input gives a clear 400, never a 500", () => {
    const orderCases: Array<[string, () => Record<string, unknown>]> = [
      ["negative quantity", () => ({ ...goodOrder(), items: [{ productVariantId: variantId, quantity: -1 }] })],
      ["zero quantity", () => ({ ...goodOrder(), items: [{ productVariantId: variantId, quantity: 0 }] })],
      ["decimal quantity", () => ({ ...goodOrder(), items: [{ productVariantId: variantId, quantity: 1.5 }] })],
      ["no items", () => ({ ...goodOrder(), items: [] })],
      [
        "missing items",
        () => {
          const o: Record<string, unknown> = goodOrder();
          delete o.items;
          return o;
        },
      ],
      [
        "missing phone",
        () => {
          const o: Record<string, unknown> = goodOrder();
          delete o.shippingPhone;
          return o;
        },
      ],
      ["10,000-character name", () => ({ ...goodOrder(), customerName: "a".repeat(10_000) })],
      ["quantity as text", () => ({ ...goodOrder(), items: [{ productVariantId: variantId, quantity: "lots" }] })],
      ["unknown field", () => ({ ...goodOrder(), totalAmount: 1 })],
      ["bad payment method", () => ({ ...goodOrder(), paymentMethod: "FREE" })],
    ];

    it.each(orderCases)("order with %s -> 400", async (_label, body) => {
      const res = await request(server).post("/api/v1/orders").send(body());
      expect(res.status).toBe(400);
      // The error filter answers { statusCode, error: "<clear reason>", ... }.
      expect(typeof res.body.error).toBe("string");
      expect(res.body.error.length).toBeGreaterThan(0);
    });

    it("unknown product variant -> 4xx", async () => {
      const res = await request(server)
        .post("/api/v1/orders")
        .send({ ...goodOrder(), items: [{ productVariantId: "does-not-exist-123", quantity: 1 }] });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });

    it("malformed JSON -> 400", async () => {
      const res = await request(server)
        .post("/api/v1/orders")
        .set("Content-Type", "application/json")
        .send('{"customerName": "x",');
      expect(res.status).toBe(400);
    });

    it("negative product price -> 400", async () => {
      const res = await request(server)
        .post("/api/v1/products")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Bad", slug: `bad-price-${stamp}`, price: -5 });
      expect(res.status).toBe(400);
    });

    it("decimal variant stock -> 400", async () => {
      const res = await request(server)
        .post("/api/v1/products")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Bad stock",
          slug: `bad-stock-${stamp}`,
          price: 10,
          variants: [{ sku: `BAD-${stamp}`, size: "M", price: 10, stock: 1.5 }],
        });
      expect(res.status).toBe(400);
    });

    it.each([
      ["negative coupon value", { type: "FIXED", value: -10 }],
      ["percentage over 100", { type: "PERCENTAGE", value: 150 }],
      ["zero percentage", { type: "PERCENTAGE", value: 0 }],
    ])("%s -> 400", async (_label, extra) => {
      const code = `AUD${stamp}${Math.floor(Math.random() * 1000)}`;
      createdCouponCodes.push(code);
      const res = await request(server)
        .post("/api/v1/admin/coupons")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ code, ...extra });
      expect(res.status).toBe(400);
    });

    it("invalid order status -> 400", async () => {
      const order = await request(server).post("/api/v1/orders").send(goodOrder());
      const res = await request(server)
        .patch(`/api/v1/admin/orders/${order.body.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "TELEPORTED" });
      expect(res.status).toBe(400);
    });
  });

  describe("4. the five main flows", () => {
    let orderId = "";
    let orderNumber = "";

    it("1) customer login", async () => {
      const res = await request(server).post("/api/v1/auth/login").send({ email: customerEmail, password });
      expect([200, 201]).toContain(res.status);
      expect(res.body.accessToken).toBeTruthy();
      const bad = await request(server)
        .post("/api/v1/auth/login")
        .send({ email: customerEmail, password: "wrong-password" });
      expect(bad.status).toBe(401);
    });

    it("2) guest cash-on-delivery order takes stock and charges shipping", async () => {
      const before = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
      const res = await request(server)
        .post("/api/v1/orders")
        .send({ ...goodOrder(), items: [{ productVariantId: variantId, quantity: 2 }] });
      expect(res.status).toBe(201);
      orderId = res.body.id;
      orderNumber = res.body.orderNumber;
      expect(orderNumber).toBeTruthy();
      // Goods (2 x 300) plus the shipping fee, unless a free-shipping rule applies.
      expect([600, 650]).toContain(Number(res.body.totalAmount));
      const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
      expect(after.stock).toBe(before.stock - 2);
    });

    it("3) order tracking needs the right phone", async () => {
      const ok = await request(server).post("/api/v1/orders/track").send({ orderNumber, phone: "01012345678" });
      expect([200, 201]).toContain(ok.status);
      const wrong = await request(server).post("/api/v1/orders/track").send({ orderNumber, phone: "01099999999" });
      expect(wrong.status).toBeGreaterThanOrEqual(400);
      expect(wrong.status).toBeLessThan(500);
    });

    it("4) admin moves the order forward", async () => {
      const res = await request(server)
        .patch(`/api/v1/admin/orders/${orderId}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "CONFIRMED" });
      expect(res.status).toBe(200);
      const saved = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(saved.status).toBe("CONFIRMED");
      const back = await request(server)
        .patch(`/api/v1/admin/orders/${orderId}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PENDING" });
      expect(back.status).toBe(409);
    });

    it("5) admin adds a product with a size and stock", async () => {
      const slug = `audit-new-${stamp}`;
      createdProductSlugs.push(slug);
      const res = await request(server)
        .post("/api/v1/products")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Audit new product",
          slug,
          price: 450,
          categorySlug: `audit-${stamp}`,
          variants: [{ sku: `AUDIT-NEW-${stamp}`, size: "L", price: 450, stock: 7 }],
        });
      expect(res.status).toBe(201);
      const saved = await prisma.product.findUniqueOrThrow({ where: { slug }, include: { variants: true } });
      expect(saved.variants).toHaveLength(1);
      expect(saved.variants[0].stock).toBe(7);
    });

    it("5b) InstaPay transfer: off by default, on with an address, screenshot rules, owner confirms", async () => {
      const transferOrder = () => ({ ...goodOrder(), paymentMethod: "INSTAPAY" });
      // Start from "off, no address" so the test also passes when it runs twice on the same database.
      const resetInstapay = () =>
        prisma.siteSettings.updateMany({ data: { instapayEnabled: false, instapayAddress: null } });
      await resetInstapay();
      const settings = (body: Record<string, unknown>) =>
        request(server).patch("/api/v1/settings/site").set("Authorization", `Bearer ${adminToken}`).send(body);

      expect((await request(server).post("/api/v1/orders").send(transferOrder())).status).toBe(400);
      expect((await settings({ instapayEnabled: true })).status).toBe(400);
      expect((await settings({ instapayEnabled: true, instapayAddress: "rive@instapay" })).status).toBe(200);

      try {
        const created = await request(server).post("/api/v1/orders").send(transferOrder());
        expect(created.status).toBe(201);
        const { id, orderNumber: num, guestAccessToken, reservationExpiresAt } = created.body;
        const hours = (new Date(reservationExpiresAt).getTime() - Date.now()) / 3_600_000;
        expect(hours).toBeGreaterThan(23);
        expect(hours).toBeLessThanOrEqual(24);

        const noFile = await request(server)
          .post(`/api/v1/orders/${num}/payment-proof`)
          .set("X-Order-Access-Token", guestAccessToken);
        expect(noFile.status).toBe(400);
        const stranger = await request(server)
          .post(`/api/v1/orders/${num}/payment-proof`)
          .set("X-Order-Access-Token", "not-the-token")
          .attach("file", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "x.png");
        expect(stranger.status).toBe(404);

        const confirm = await request(server)
          .patch(`/api/v1/admin/orders/${id}/confirm-transfer`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(confirm.status).toBe(200);
        const paid = await prisma.order.findUniqueOrThrow({ where: { id } });
        expect(paid.status).toBe("PAID");
        expect(paid.paymentStatus).toBe("PAID");

        const customerTry = await request(server)
          .patch(`/api/v1/admin/orders/${id}/confirm-transfer`)
          .set("Authorization", `Bearer ${customerToken}`);
        expect(customerTry.status).toBe(403);
      } finally {
        await resetInstapay();
      }
    });

    it("5d) /auth/me never returns password, reset/verification tokens or the 2FA secret", async () => {
      for (const token of [customerToken, adminToken]) {
        const res = await request(server).get("/api/v1/auth/me").set("Authorization", `Bearer ${token}`);
        expect(res.status).toBe(200);
        for (const key of [
          "passwordHash",
          "passwordResetToken",
          "emailVerificationToken",
          "twoFactorSecretEnc",
          "twoFactorLastUsedStep",
          "failedLoginAttempts",
          "lockedUntil",
        ]) {
          expect(res.body).not.toHaveProperty(key);
        }
      }
    });

    it("5e) no GET route anywhere returns password hashes, tokens or 2FA secrets", async () => {
      const SENSITIVE = new Set([
        "passwordHash",
        "passwordResetToken",
        "emailVerificationToken",
        "twoFactorSecretEnc",
        "tokenHash",
        "codeHash",
        "guestAccessTokenHash",
      ]);
      const customer = await prisma.user.findUniqueOrThrow({ where: { email: customerEmail } });
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: adminEmail } });
      const anyOrder = await prisma.order.findFirst({ select: { id: true, orderNumber: true } });
      const fill = (path: string) =>
        path
          .replace(/:(id|userId|customerId)\b/g, customer.id)
          .replace(/:orderNumber\b/g, anyOrder?.orderNumber ?? "x")
          .replace(/:productId\b/g, productId)
          .replace(/:slug\b/g, `audit-product-${stamp}`)
          .replace(/:[A-Za-z]+/g, "x");
      const leaks: string[] = [];
      const scan = (value: unknown, where: string) => {
        if (Array.isArray(value)) value.forEach((v, i) => scan(v, `${where}[${i}]`));
        else if (value && typeof value === "object") {
          for (const [k, v] of Object.entries(value)) {
            if (SENSITIVE.has(k) && v !== undefined) leaks.push(`${where}.${k}`);
            scan(v, `${where}.${k}`);
          }
        }
      };
      const gets = collectRoutes().filter((r) => r.method === "GET" && !/webhook|internal|dispatch/.test(r.path));
      let checked = 0;
      for (const route of gets) {
        for (const token of [adminToken, customerToken]) {
          const res = await request(server).get(fill(route.path)).set("Authorization", `Bearer ${token}`);
          if (res.status !== 200 || !res.type.includes("json")) continue;
          checked += 1;
          scan(res.body, `${route.method} ${route.path}`);
        }
      }
      expect(checked).toBeGreaterThan(40);
      expect([...new Set(leaks)]).toEqual([]);
      void admin;
    });

    it("5f) a burst of parallel wrong passwords still locks the caller's address (atomic counter), not the owner's account", async () => {
      const email = `audit-burst-${stamp}@example.com`;
      const created = await prisma.user.create({
        data: { email, fullName: "Burst", passwordHash: await bcrypt.hash(password, 4), role: UserRole.CUSTOMER },
      });
      await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          request(server).post("/api/v1/auth/login").send({ email, password: "wrong-password" }),
        ),
      );
      // P2-B-003: the lock is on (account, this address); the account itself stays open for other addresses
      const locks = await prisma.loginLock.findMany({ where: { userId: created.id } });
      expect(locks).toHaveLength(1);
      expect(locks[0].lockedUntil).not.toBeNull();
      expect(locks[0].lockedUntil!.getTime()).toBeGreaterThan(Date.now());
      expect((await prisma.user.findUniqueOrThrow({ where: { email } })).lockedUntil).toBeNull();
      // even the right password is refused from this address while locked, with the SAME answer as a wrong one (P2b-S2-5: no password oracle)
      expect((await request(server).post("/api/v1/auth/login").send({ email, password })).status).toBe(401);
      await prisma.user.delete({ where: { email } });
    });

    it("5f2) P2-B-003: forgot-password called twice keeps the first reset token", async () => {
      const email = `audit-forgot-${stamp}@example.com`;
      await prisma.user.create({
        data: { email, fullName: "Forgot", passwordHash: await bcrypt.hash(password, 4), role: UserRole.CUSTOMER },
      });
      const first = await request(server).post("/api/v1/auth/forgot-password").send({ email });
      expect(first.status).toBeLessThan(300);
      const before = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(before.passwordResetToken).not.toBeNull();
      const second = await request(server).post("/api/v1/auth/forgot-password").send({ email });
      expect(second.status).toBeLessThan(300);
      expect(second.body.message).toBe(first.body.message);
      const after = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(after.passwordResetToken).toBe(before.passwordResetToken);
      await prisma.auditLog.deleteMany({ where: { entityId: before.id } });
      await prisma.user.delete({ where: { email } });
    });

    it("5g) a deactivated account cannot log in", async () => {
      const email = `audit-inactive-${stamp}@example.com`;
      await prisma.user.create({
        data: {
          email,
          fullName: "Off",
          passwordHash: await bcrypt.hash(password, 4),
          role: UserRole.CUSTOMER,
          isActive: false,
        },
      });
      const res = await request(server).post("/api/v1/auth/login").send({ email, password });
      expect(res.status).toBe(403);
      expect(res.body.accessToken).toBeUndefined();
      await prisma.user.delete({ where: { email } });
    });

    it("5h) 'enforce 2FA' is enforced by the API, not only by the dashboard", async () => {
      const settingsBefore = await prisma.systemSettings.findUnique({ where: { id: "default" } });
      await prisma.systemSettings.upsert({
        where: { id: "default" },
        create: { id: "default", enforce2FAGlobally: true },
        update: { enforce2FAGlobally: true },
      });
      // the flag is cached for 10s per process; clear it for the test
      (app.get(AuthService) as unknown as { enforceCache: unknown }).enforceCache = null;
      try {
        const blocked = await request(server).get("/api/v1/admin/orders").set("Authorization", `Bearer ${adminToken}`);
        expect(blocked.status).toBe(403);
        const setup = await request(server).get("/api/v1/auth/2fa/status").set("Authorization", `Bearer ${adminToken}`);
        expect(setup.status).not.toBe(403);
        const me = await request(server).get("/api/v1/auth/me").set("Authorization", `Bearer ${adminToken}`);
        expect(me.status).toBe(200);
      } finally {
        await prisma.systemSettings.update({
          where: { id: "default" },
          data: { enforce2FAGlobally: settingsBefore?.enforce2FAGlobally ?? false },
        });
        (app.get(AuthService) as unknown as { enforceCache: unknown }).enforceCache = null;
      }
      const allowed = await request(server).get("/api/v1/admin/orders").set("Authorization", `Bearer ${adminToken}`);
      expect(allowed.status).toBe(200);
    });

    it("5c) a logged-in customer's order belongs to their account and opens without a guest token", async () => {
      const me = await prisma.user.findUniqueOrThrow({ where: { email: customerEmail } });
      const created = await request(server)
        .post("/api/v1/orders")
        .set("Authorization", `Bearer ${customerToken}`)
        .send(goodOrder());
      expect(created.status).toBe(201);
      const saved = await prisma.order.findUniqueOrThrow({ where: { id: created.body.id } });
      expect(saved.userId).toBe(me.id);
      expect(saved.guestAccessTokenHash).toBeNull();

      const mine = await request(server)
        .get(`/api/v1/orders/${created.body.orderNumber}`)
        .set("Authorization", `Bearer ${customerToken}`);
      expect(mine.status).toBe(200);

      // another logged-in user (the admin is not an owner, but admins may see everything) and a guest
      const guest = await request(server).get(`/api/v1/orders/${created.body.orderNumber}`);
      expect(guest.status).toBe(404);
    });

    it("6) deleting a sold product hides it but keeps the old order intact", async () => {
      const res = await request(server)
        .delete(`/api/v1/products/${productId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect([200, 204]).toContain(res.status);

      const raw = createPrismaClient();
      try {
        const product = await raw.product.findUniqueOrThrow({ where: { id: productId } });
        expect(product.deletedAt).not.toBeNull();
        const order = await raw.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
        expect(order.items).toHaveLength(1);
        expect(order.items[0].productVariantId).toBe(variantId);
      } finally {
        await raw.$disconnect();
      }
      const store = await request(server).get(`/api/v1/products/audit-product-${stamp}`);
      expect(store.status).toBe(404);
    });
  });
});
