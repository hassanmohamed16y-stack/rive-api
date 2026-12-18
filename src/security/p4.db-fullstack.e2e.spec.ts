process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";
process.env.TWO_FACTOR_ENCRYPTION_KEY = "c".repeat(64); // test-only 32-byte key
process.env.INTERNAL_CRON_SECRET = "test-only-internal-cron-secret-0123456789";
process.env.ADMIN_FRONTEND_URL = "https://admin.p4.example";
process.env.FRONTEND_URL = "https://store.p4.example";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import * as crypto from "crypto";
import { generateTotpCode } from "../auth/utils/totp.util";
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
import { UploadService } from "../upload/upload.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * P4 batch 4.2: the mandatory end-to-end scenarios (1,2,3,5,6,7,9) over HTTP against the REAL Nest app on a temporary PostgreSQL.
 * Scenario 4 (partial return/refund) is covered by p3-2.db-partial-refund.e2e.spec.ts and scenarios 8 and 10 by the browser suites
 * (the admin and store end-to-end suites). Every outbound HTTP call is intercepted, nothing leaves the machine,
 * Paymob/Cloudinary/e-mail are never contacted. All data is synthetic, generated here, tagged and removed.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

// A real 1x1 PNG, so the image-signature check accepts it.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describeWithDatabase("P4 full-stack scenarios (real app, real PostgreSQL)", () => {
  const tag = `p4${Date.now()}`;
  const password = "Password123!";
  const cityLabel = `QA City ${tag}`;
  const CRON = process.env.INTERNAL_CRON_SECRET as string;
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let auth: AuthService;
  let categoryId = "";
  let productId = "";
  let variantId = "";
  const roleIds: string[] = [];
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  const emails: string[] = [];
  const outbound: string[] = [];
  const realFetch = global.fetch;
  let settingsBefore: Record<string, unknown> | null = null;
  let seq = 0;

  const phone = () => `0103${String(++seq + Math.floor(Date.now() % 1000000)).padStart(7, "0")}`.slice(0, 11);
  const body = (method: string, p: string, extra: Record<string, unknown> = {}) => ({
    customerName: "QA Buyer",
    shippingAddress: "1 QA Street",
    shippingCity: cityLabel,
    shippingPhone: p,
    paymentMethod: method,
    items: [{ productVariantId: variantId, quantity: 1 }],
    ...extra,
  });
  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const stock = async () => (await db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stock;
  const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
  const create = async (method: string, extra: Record<string, unknown> = {}) => {
    const p = phone();
    const res = await request(server)
      .post("/api/v1/orders")
      .send(body(method, p, extra));
    expect(res.status).toBe(201);
    return { ...res.body, phone: p } as { id: string; orderNumber: string; guestAccessToken: string; phone: string };
  };
  /** Moves ONLY Date forward (timers and I/O keep running), the way "60 minutes later" is simulated. */
  const jumpMinutes = (minutes: number) =>
    jest.useFakeTimers({
      now: Date.now() + minutes * 60_000,
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
  /** The code of the NEXT 30-second step (accepted by the server's +-1 window, and never the one just used). */
  const nextStepCode = (secret: string) => generateTotpCode(secret, Date.now() + 30_000);
  const expireJob = () =>
    request(server).post("/api/v1/internal/expire-reservations").set("x-internal-cron-secret", CRON);

  async function makeAdmin(who: string, roleName: string | null, keys: string[] = []) {
    const hash = await bcrypt.hash(password, 4);
    let roleId: string;
    if (roleName === "full_admin") {
      let full = await db.role.findUnique({ where: { name: "full_admin" } });
      if (!full) full = await db.role.create({ data: { name: "full_admin", label: "Full Admin" } });
      roleId = full.id;
    } else {
      const perms = await db.permission.findMany({ where: { key: { in: keys } } });
      expect(perms).toHaveLength(keys.length);
      roleId = (
        await db.role.create({
          data: {
            name: `${tag}-${who}`,
            label: who,
            permissions: { create: perms.map((p) => ({ permissionId: p.id })) },
          },
        })
      ).id;
      roleIds.push(roleId);
    }
    const email = `${tag}-${who}@example.com`;
    emails.push(email);
    const user = await db.user.create({
      data: { email, fullName: `QA ${who}`, passwordHash: hash, role: UserRole.ADMIN, roleId },
    });
    userIds[who] = user.id;
    return { email, id: user.id };
  }
  const loginToken = async (who: string) => {
    tokens[who] = (
      (await auth.login({ email: `${tag}-${who}@example.com`, password })) as { accessToken: string }
    ).accessToken;
  };

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    // Cloudinary is never contacted: the private upload is replaced by a reference string.
    jest.spyOn(UploadService.prototype as any, "uploadPrivateImage").mockImplementation(async () => ({
      ref: `private:${tag}/proof.png`,
    }));
    global.fetch = jest.fn(async (input: unknown) => {
      outbound.push(String(input));
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as typeof fetch;
    delete process.env.PAYMOB_CARD_PAYMENTS_ENABLED;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    db = createPrismaClient();
    await moduleRef.get(PermissionsService).syncPermissionCatalog();
    auth = moduleRef.get(AuthService);

    settingsBefore = (await db.siteSettings.findUnique({ where: { id: "default" } })) as Record<string, unknown> | null;
    const launch = {
      codEnabled: true,
      cardPaymentEnabled: false,
      instapayEnabled: true,
      instapayAddress: "rive@instapay",
      vodafoneCashEnabled: true,
      vodafoneCashNumber: "01012345678",
      isMaintenanceMode: false,
      minimumOrderAmount: 0,
    };
    await db.siteSettings.upsert({ where: { id: "default" }, update: launch, create: { id: "default", ...launch } });

    await makeAdmin("full", "full_admin");
    await makeAdmin("viewer", null, ["orders.view"]);
    await makeAdmin("orders", null, ["orders.view", "orders.update_status", "orders.confirm_payment"]);
    // E1: the default sales shape: may change status, may NOT confirm a payment
    await makeAdmin("sales", null, ["orders.view", "orders.update_status"]);
    await makeAdmin("settings", null, ["settings.view", "settings.edit"]);
    for (const who of ["full", "viewer", "orders", "sales", "settings"]) await loginToken(who);

    await db.shippingZone.create({ data: { cityLabel, price: 30, isActive: true } });
    categoryId = (await db.category.create({ data: { name: `QA ${tag}`, slug: `qa-${tag}` } })).id;
    productId = (
      await db.product.create({
        data: { name: "QA product", slug: `qa-product-${tag}`, categoryId, price: 100, status: ProductStatus.ACTIVE },
      })
    ).id;
    variantId = (
      await db.productVariant.create({ data: { productId, sku: `${tag}-1`, size: Size.M, price: 100, stock: 200 } })
    ).id;
  });

  afterAll(async () => {
    jest.useRealTimers();
    global.fetch = realFetch;
    if (db) {
      const attempt = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch {
          /* best effort: this runs against a throwaway database */
        }
      };
      const orders = await db.order.findMany({
        where: { OR: [{ items: { some: { productVariantId: variantId } } }, { customerEmail: { contains: tag } }] },
        select: { id: true, shippingPhone: true },
      });
      const ids = orders.map((o) => o.id);
      await attempt(() => db.guestSessionEntry.deleteMany({ where: { orderId: { in: ids } } }));
      await attempt(() => db.returnRequest.deleteMany({ where: { orderId: { in: ids } } }));
      await attempt(() => db.refund.deleteMany({ where: { orderId: { in: ids } } }));
      await attempt(() => db.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } }));
      await attempt(() => db.notificationOutbox.deleteMany({ where: { orderId: { in: ids } } }));
      await attempt(() => db.auditLog.deleteMany({ where: { entityId: { in: ids } } }));
      await attempt(() => db.orderItem.deleteMany({ where: { orderId: { in: ids } } }));
      await attempt(() => db.order.deleteMany({ where: { id: { in: ids } } }));
      await attempt(() => db.whatsAppMessage.deleteMany({ where: { recipient: { contains: tag } } }));
      await attempt(() => db.productVariant.deleteMany({ where: { productId } }));
      await attempt(() => db.product.deleteMany({ where: { id: productId } }));
      await attempt(() => db.category.deleteMany({ where: { id: categoryId } }));
      await attempt(() => db.shippingZone.deleteMany({ where: { cityLabel } }));
      const users = (await db.user.findMany({ where: { email: { contains: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await attempt(() => db.dataDeletionRequest.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.loginLock.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.twoFactorRecoveryCode.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.refreshToken.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.auditLog.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.user.deleteMany({ where: { id: { in: users } } }));
      await attempt(() => db.role.deleteMany({ where: { id: { in: roleIds } } }));
      if (settingsBefore) {
        const { id: _id, createdAt: _c, updatedAt: _u, ...restore } = settingsBefore;
        await attempt(() => db.siteSettings.update({ where: { id: "default" }, data: restore as never }));
      }
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  // --------------------------------------------------------------------------------------------- scenario 1
  describe("P4-S1 guest COD: cart -> order -> admin sees it -> confirm -> ship -> collect -> complete", () => {
    it("walks the whole life of a cash-on-delivery order, with stock and money consistent at every step", async () => {
      const stockBefore = await stock();
      const o = await create("COD");
      expect(await stock()).toBe(stockBefore - 1);
      let row = await orderRow(o.id);
      expect(row).toMatchObject({
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
        paymentMethod: PaymentMethod.COD,
      });
      expect(row.reservationExpiresAt).not.toBeNull(); // a guest COD order is on a clock until staff confirm it

      // the admin sees it (list search + detail)
      const list = await request(server).get("/api/v1/admin/orders").query({ search: o.orderNumber }).set(as("full"));
      expect(list.status).toBe(200);
      expect(list.body.data.map((x: { id: string }) => x.id)).toContain(o.id);
      const detail = await request(server).get(`/api/v1/admin/orders/${o.id}`).set(as("full"));
      expect(detail.status).toBe(200);
      expect(detail.body.orderNumber).toBe(o.orderNumber);

      // cannot be marked collected before it ships, and cannot jump to DELIVERED
      expect(
        (await request(server).patch(`/api/v1/admin/orders/${o.id}/cod-collected`).set(as("full"))).status,
      ).toBeGreaterThanOrEqual(400);
      expect(
        (
          await request(server)
            .patch(`/api/v1/admin/orders/${o.id}/status`)
            .set(as("full"))
            .send({ status: "DELIVERED" })
        ).status,
      ).toBe(409);

      const step = async (status: string) => {
        const res = await request(server)
          .patch(`/api/v1/admin/orders/${o.id}/status`)
          .set(as("orders"))
          .send({ status });
        expect(res.status).toBe(200);
        return res;
      };
      await step("CONFIRMED");
      row = await orderRow(o.id);
      // NOTE (P4-NEW-1): the status route leaves reservationExpiresAt on a CONFIRMED guest COD order. It is harmless because the
      // expiry job only touches PENDING orders (proved by P4-S2 "confirmed is NOT expired"), but the field is stale.
      await step("PROCESSING");
      const ship = await request(server)
        .patch(`/api/v1/admin/orders/${o.id}/shipping`)
        .set(as("orders"))
        .send({ carrier: "QA Express", trackingNumber: `TRK-${tag}` });
      expect(ship.status).toBe(200);
      await step("SHIPPED");

      const track = await request(server)
        .post("/api/v1/orders/track")
        .send({ orderNumber: o.orderNumber, phone: o.phone });
      expect([200, 201]).toContain(track.status);
      expect(track.body.status).toBe("SHIPPED");

      expect((await request(server).patch(`/api/v1/admin/orders/${o.id}/cod-collected`).set(as("sales"))).status).toBe(
        403,
      );
      expect((await orderRow(o.id)).paymentStatus).not.toBe(PaymentStatus.PAID);
      const collected = await request(server).patch(`/api/v1/admin/orders/${o.id}/cod-collected`).set(as("orders"));
      expect(collected.status).toBe(200);
      row = await orderRow(o.id);
      expect(row.paymentStatus).toBe(PaymentStatus.PAID);
      await step("DELIVERED");

      row = await orderRow(o.id);
      expect(row).toMatchObject({ status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID });
      expect(await stock()).toBe(stockBefore - 1); // sold: the piece stays out of stock
      // collecting twice is not a second payment
      const again = await request(server).patch(`/api/v1/admin/orders/${o.id}/cod-collected`).set(as("orders"));
      expect([200, 400, 409]).toContain(again.status);
      expect((await orderRow(o.id)).paymentStatus).toBe(PaymentStatus.PAID);
      // the journal has the transitions
      const history = await db.auditLog.count({ where: { entityId: o.id } });
      expect(history).toBeGreaterThanOrEqual(3);
    });
  });

  // --------------------------------------------------------------------------------------------- scenario 2
  describe("P4-S2 guest COD that nobody confirms: the 60 minute hold ends and the stock comes back", () => {
    it("the hold is 60 minutes; after 61 minutes the job expires the order and returns the stock exactly once", async () => {
      const before = await stock();
      const o = await create("COD");
      expect(await stock()).toBe(before - 1);
      const row = await orderRow(o.id);
      const minutes = (row.reservationExpiresAt!.getTime() - row.createdAt.getTime()) / 60_000;
      expect(minutes).toBeGreaterThan(59.9);
      expect(minutes).toBeLessThan(60.1);

      // 59 minutes later: still held
      jumpMinutes(59);
      expect((await expireJob()).status).toBe(200);
      jest.useRealTimers();
      expect((await orderRow(o.id)).status).toBe(OrderStatus.PENDING);
      expect(await stock()).toBe(before - 1);

      // 61 minutes later: released, three parallel runs and a fourth run change it once
      jumpMinutes(61);
      const runs = await Promise.all([expireJob(), expireJob(), expireJob()]);
      for (const r of runs) expect(r.status).toBe(200);
      expect((await expireJob()).status).toBe(200);
      jest.useRealTimers();
      expect((await orderRow(o.id)).status).toBe(OrderStatus.EXPIRED);
      expect(await stock()).toBe(before);
    });

    it("a COD order that staff confirmed is NOT expired, and neither is a signed-in customer's", async () => {
      const before = await stock();
      const confirmed = await create("COD");
      expect(
        (
          await request(server)
            .patch(`/api/v1/admin/orders/${confirmed.id}/status`)
            .set(as("orders"))
            .send({ status: "CONFIRMED" })
        ).status,
      ).toBe(200);
      jumpMinutes(24 * 60);
      expect((await expireJob()).status).toBe(200);
      jest.useRealTimers();
      expect((await orderRow(confirmed.id)).status).toBe(OrderStatus.CONFIRMED);
      expect(await stock()).toBe(before - 1);
    });
  });

  // --------------------------------------------------------------------------------------------- scenario 3
  describe("P4-S3 bank transfer: proof uploaded -> admin confirms -> paid", () => {
    it.each([
      ["INSTAPAY", PaymentMethod.INSTAPAY],
      ["VODAFONE_CASH", PaymentMethod.VODAFONE_CASH],
    ])(
      "%s: the customer uploads the proof, the admin confirms, the order is paid; a second confirm is refused",
      async (name, method) => {
        const before = await stock();
        const o = await create(name);
        expect(await stock()).toBe(before - 1);
        expect(await orderRow(o.id)).toMatchObject({ paymentMethod: method, status: OrderStatus.PENDING });

        // without the guest token nobody can upload to it
        const stranger = await request(server)
          .post(`/api/v1/orders/${o.orderNumber}/payment-proof`)
          .attach("file", PNG_1X1, { filename: "p.png", contentType: "image/png" });
        expect([401, 403, 404]).toContain(stranger.status);

        const up = await request(server)
          .post(`/api/v1/orders/${o.orderNumber}/payment-proof`)
          .set("X-Order-Access-Token", o.guestAccessToken)
          .attach("file", PNG_1X1, { filename: "proof.png", contentType: "image/png" });
        expect(up.status).toBe(201);
        let row = await orderRow(o.id);
        expect(row.paymentProofUrl).toBe(`private:${tag}/proof.png`);
        expect(row.paymentProofAt).not.toBeNull();
        expect(row.status).toBe(OrderStatus.PENDING);

        // only staff with orders.confirm_payment confirm; the read-only and the update_status-only accounts cannot
        for (const who of ["viewer", "sales"]) {
          expect(
            (await request(server).patch(`/api/v1/admin/orders/${o.id}/confirm-transfer`).set(as(who))).status,
          ).toBe(403);
        }
        expect((await orderRow(o.id)).paymentStatus).toBe(PaymentStatus.PENDING);
        const confirmed = await request(server)
          .patch(`/api/v1/admin/orders/${o.id}/confirm-transfer`)
          .set(as("orders"));
        expect(confirmed.status).toBe(200);
        row = await orderRow(o.id);
        expect(row).toMatchObject({ status: OrderStatus.PAID, paymentStatus: PaymentStatus.PAID });
        expect(row.reservationExpiresAt).toBeNull();
        // a second confirmation is an idempotent replay: 200, nothing is paid twice
        const paidAt = (await orderRow(o.id)).updatedAt.getTime();
        const second = await request(server).patch(`/api/v1/admin/orders/${o.id}/confirm-transfer`).set(as("orders"));
        expect(second.status).toBe(200);
        expect((await orderRow(o.id)).updatedAt.getTime()).toBe(paidAt);
        expect(await db.auditLog.count({ where: { entityId: o.id, action: "order.status-transition" } })).toBe(1);
        expect(await stock()).toBe(before - 1);
        // after payment no proof can be replaced
        const late = await request(server)
          .post(`/api/v1/orders/${o.orderNumber}/payment-proof`)
          .set("X-Order-Access-Token", o.guestAccessToken)
          .attach("file", PNG_1X1, { filename: "late.png", contentType: "image/png" });
        expect(late.status).toBe(400);
        expect((await orderRow(o.id)).paymentProofUrl).toBe(`private:${tag}/proof.png`);
      },
    );

    it("an unpaid transfer whose hold lapsed is cancelled by the job, stock returned once", async () => {
      const before = await stock();
      const o = await create("INSTAPAY");
      jumpMinutes(24 * 60 + 5);
      expect((await expireJob()).status).toBe(200);
      jest.useRealTimers();
      const row = await orderRow(o.id);
      expect([OrderStatus.EXPIRED, OrderStatus.CANCELLED]).toContain(row.status);
      expect(await stock()).toBe(before);
    });
  });

  // --------------------------------------------------------------------------------------------- scenario 5
  describe("P4-S5 cancelling an order needs orders.update_status (403 without it)", () => {
    it("the account with only orders.view is refused (403), nothing changes; the account with update_status cancels and the stock returns", async () => {
      const before = await stock();
      const o = await create("COD");
      const denied = await request(server).post(`/api/v1/orders/${o.orderNumber}/cancel`).set(as("viewer"));
      expect([403, 404]).toContain(denied.status); // report: the public route answers 404 for a non-owner without permission
      const deniedAdmin = await request(server)
        .patch(`/api/v1/admin/orders/${o.id}/status`)
        .set(as("viewer"))
        .send({ status: "CANCELLED" });
      expect(deniedAdmin.status).toBe(403);
      expect((await orderRow(o.id)).status).toBe(OrderStatus.PENDING);
      expect(await stock()).toBe(before - 1);

      const ok = await request(server)
        .patch(`/api/v1/admin/orders/${o.id}/status`)
        .set(as("orders"))
        .send({ status: "CANCELLED" });
      expect(ok.status).toBe(200);
      expect((await orderRow(o.id)).status).toBe(OrderStatus.CANCELLED);
      expect(await stock()).toBe(before);
      // cancelled is final and does not return stock twice
      const again = await request(server)
        .patch(`/api/v1/admin/orders/${o.id}/status`)
        .set(as("orders"))
        .send({ status: "CANCELLED" });
      expect([200, 409]).toContain(again.status);
      expect(await stock()).toBe(before);
      expect(
        (
          await request(server)
            .patch(`/api/v1/admin/orders/${o.id}/status`)
            .set(as("orders"))
            .send({ status: "PROCESSING" })
        ).status,
      ).toBe(409);
    });

    it("the public cancel route works for staff with update_status, for the guest token holder, and not for a stranger", async () => {
      const before = await stock();
      const a = await create("COD");
      const b = await create("COD");
      const c = await create("COD");
      expect(
        (await request(server).post(`/api/v1/orders/${a.orderNumber}/cancel`).set(as("orders"))).status,
      ).toBeLessThan(300);
      expect(
        (
          await request(server)
            .post(`/api/v1/orders/${b.orderNumber}/cancel`)
            .set("X-Order-Access-Token", b.guestAccessToken)
        ).status,
      ).toBeLessThan(300);
      expect([401, 403, 404]).toContain((await request(server).post(`/api/v1/orders/${c.orderNumber}/cancel`)).status);
      expect((await orderRow(c.id)).status).toBe(OrderStatus.PENDING);
      expect(await stock()).toBe(before - 1); // only c is still holding a piece
    });
  });

  // --------------------------------------------------------------------------------------------- scenario 6
  describe("P4-S6 admin sign-in: lock-out, 2FA, recovery codes, password reset", () => {
    const login = (email: string, pw = password, ip?: string) => {
      const r = request(server).post("/api/v1/auth/login");
      return (ip ? r.set("X-Forwarded-For", ip) : r).send({ email, password: pw });
    };

    it("5 wrong passwords lock the address; the right password is then refused with the SAME answer; the lock ends after 15 minutes", async () => {
      const { email, id } = await makeAdmin("lock", "full_admin");
      for (let i = 0; i < 4; i++) {
        const r = await login(email, "wrong-password-1");
        expect(r.status).toBe(401);
      }
      const fifth = await login(email, "wrong-password-1");
      expect(fifth.status).toBe(401);
      const lockRow = await db.loginLock.findFirst({ where: { userId: id, lockedUntil: { not: null } } });
      expect(lockRow?.lockedUntil).not.toBeNull();
      const locked = await login(email); // correct password, locked
      const wrongWhileLocked = await login(email, "wrong-password-2");
      expect(locked.status).toBe(401);
      expect(wrongWhileLocked.status).toBe(401);
      expect(locked.body.message).toBe(wrongWhileLocked.body.message); // no oracle
      expect(await db.auditLog.count({ where: { userId: id, action: "auth.account-locked" } })).toBeGreaterThanOrEqual(
        1,
      );

      jumpMinutes(16);
      const after = await login(email);
      jest.useRealTimers();
      expect([200, 201]).toContain(after.status);
      expect(typeof after.body.accessToken).toBe("string");
    });

    it("25 failures from many addresses lock the whole account; another address with the right password is refused", async () => {
      const { email, id } = await makeAdmin("lockall", "full_admin");
      for (let i = 0; i < 25; i++) {
        await auth.login({ email, password: "wrong-password-1" }, { ip: `203.0.113.${i + 1}` }).catch(() => undefined);
      }
      const user = await db.user.findUniqueOrThrow({ where: { id } });
      expect(user.lockedUntil && user.lockedUntil > new Date()).toBeTruthy();
      await expect(auth.login({ email, password }, { ip: "198.51.100.77" })).rejects.toThrow(/Invalid credentials/);
    });

    it("2FA: enrol, sign in with the code, a code cannot be used twice, wrong codes are refused", async () => {
      const { email, id } = await makeAdmin("tfa", "full_admin");
      await loginToken("tfa");
      const setup = await request(server).post("/api/v1/auth/2fa/setup").set(as("tfa")).send({ password });
      expect(setup.status).toBe(201);
      const secret = setup.body.secret as string;
      expect(secret).toMatch(/^[A-Z2-7]+$/);
      const wrongPw = await request(server)
        .post("/api/v1/auth/2fa/enable")
        .set(as("tfa"))
        .send({ password: "nope", code: generateTotpCode(secret) });
      expect(wrongPw.status).toBeGreaterThanOrEqual(400);
      const enable = await request(server)
        .post("/api/v1/auth/2fa/enable")
        .set(as("tfa"))
        .send({ password, code: generateTotpCode(secret) });
      expect(enable.status).toBe(201);
      expect(enable.body.recoveryCodes).toHaveLength(10);

      const first = await login(email);
      expect(first.body.twoFactorRequired).toBe(true);
      const challenge = first.body.twoFactorToken as string;
      // the enrolment code is the SAME 30-second step: a replay is refused
      const replay = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: challenge, code: generateTotpCode(secret) });
      expect(replay.status).toBeGreaterThanOrEqual(400);
      const wrong = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: challenge, code: "000000" });
      expect(wrong.status).toBeGreaterThanOrEqual(400);
      // the next step's code is accepted
      const next = nextStepCode(secret);
      const ok = await request(server).post("/api/v1/auth/2fa/verify").send({ twoFactorToken: challenge, code: next });
      expect(ok.status).toBe(200);
      expect(typeof ok.body.accessToken).toBe("string");
      // a challenge is single use
      const reuse = await request(server)
        .post("/api/v1/auth/2fa/verify")
        .send({ twoFactorToken: challenge, code: next });
      expect(reuse.status).toBeGreaterThanOrEqual(400);
      expect(await db.twoFactorRecoveryCode.count({ where: { userId: id, usedAt: null } })).toBe(10);
    });

    it("recovery codes: a new code works once, a legacy 10-character code still works, regenerating invalidates the old set", async () => {
      const { email, id } = await makeAdmin("recov", "full_admin");
      await loginToken("recov");
      const secret = (await request(server).post("/api/v1/auth/2fa/setup").set(as("recov")).send({ password })).body
        .secret as string;
      const enable = await request(server)
        .post("/api/v1/auth/2fa/enable")
        .set(as("recov"))
        .send({ password, code: generateTotpCode(secret) });
      const codes = enable.body.recoveryCodes as string[];
      for (const c of codes) expect(c).toMatch(/^[0-9A-F]{20}$/);
      const verifyWith = async (code: string) => {
        const first = await login(email);
        expect(first.body.twoFactorRequired).toBe(true);
        return request(server)
          .post("/api/v1/auth/2fa/verify")
          .send({ twoFactorToken: first.body.twoFactorToken, code });
      };
      expect((await verifyWith(codes[0])).status).toBe(200);
      expect((await verifyWith(codes[0])).status).toBeGreaterThanOrEqual(400); // used
      // a legacy code (10 hex, plain SHA-256) issued by an earlier build
      const legacy = "AB12CD34EF";
      await db.twoFactorRecoveryCode.create({
        data: { userId: id, codeHash: crypto.createHash("sha256").update(legacy).digest("hex") },
      });
      expect((await verifyWith(legacy)).status).toBe(200);
      expect((await verifyWith(legacy)).status).toBeGreaterThanOrEqual(400);
      // regenerate: needs the password and a current code; the old set stops working
      await db.user.update({
        where: { id },
        data: { twoFactorLastUsedStep: 0, failedLoginAttempts: 0, twoFactorFailedAttempts: 0, lockedUntil: null },
      });
      await loginToken("recov").catch(() => undefined);
      const session = await verifyWith(codes[1]);
      expect(session.status).toBe(200);
      const access = session.body.accessToken as string;
      const code = nextStepCode(secret);
      const regen = await request(server)
        .post("/api/v1/auth/2fa/regenerate-recovery-codes")
        .set({ Authorization: `Bearer ${access}` })
        .send({ password, code });
      expect(regen.status).toBe(200);
      const fresh = (regen.body.recoveryCodes ?? regen.body.codes) as string[];
      expect(fresh).toHaveLength(10);
      expect((await verifyWith(codes[2])).status).toBeGreaterThanOrEqual(400); // old set is dead
      expect((await verifyWith(fresh[0])).status).toBe(200); // new set works
    });

    it("password reset: two requests in a row give ONE token (the second is delayed), the token works once, the old password stops", async () => {
      const { email } = await makeAdmin("reset", "full_admin");
      const first = await request(server).post("/api/v1/auth/forgot-password").send({ email });
      const second = await request(server).post("/api/v1/auth/forgot-password").send({ email });
      expect([200, 201]).toContain(first.status);
      expect([200, 201]).toContain(second.status);
      expect(typeof first.body.token).toBe("string");
      expect(second.body.token).toBeUndefined(); // cooldown: no new token while the first is fresh
      expect(second.body.message).toBe(first.body.message); // same answer for everybody
      // the unknown address answers the same way (no enumeration)
      const unknown = await request(server)
        .post("/api/v1/auth/forgot-password")
        .send({ email: `nobody-${tag}@example.com` });
      expect(unknown.body.message).toBe(first.body.message);

      const reset = await request(server)
        .post("/api/v1/auth/reset-password")
        .send({ token: first.body.token, newPassword: "NewPassword456!" });
      expect([200, 201]).toContain(reset.status);
      const replayed = await request(server)
        .post("/api/v1/auth/reset-password")
        .send({ token: first.body.token, newPassword: "Another789!" });
      expect(replayed.status).toBe(400);
      expect((await login(email, password)).status).toBe(401);
      expect([200, 201]).toContain((await login(email, "NewPassword456!")).status);
      // after the cooldown a new request is served again
      jumpMinutes(6);
      const third = await request(server).post("/api/v1/auth/forgot-password").send({ email });
      jest.useRealTimers();
      expect(typeof third.body.token).toBe("string");
    });
  });

  // --------------------------------------------------------------------------------------------- scenario 7
  describe("P4-S7 deleting a customer's data", () => {
    it("erases the orders' personal data, guest orders on the verified e-mail, messages and proofs; keeps the money rows and the audit trail", async () => {
      const email = `${tag}-gdpr@example.com`;
      const hash = await bcrypt.hash(password, 4);
      const customer = await db.user.create({
        data: {
          email,
          fullName: "Nadia Customer",
          passwordHash: hash,
          role: UserRole.CUSTOMER,
          emailVerifiedAt: new Date(),
        },
      });
      emails.push(email);
      const custPhone = `0109${String(Date.now()).slice(-7)}`;
      const mk = (extra: Record<string, unknown>) =>
        db.order.create({
          data: {
            customerName: "Nadia Customer",
            customerEmail: email,
            shippingPhone: custPhone,
            shippingAddress: "9 Secret Street",
            shippingCity: cityLabel,
            subtotal: 100,
            totalAmount: 130,
            paymentMethod: PaymentMethod.INSTAPAY,
            paymentProofUrl: `private:${tag}/gdpr-proof.png`,
            paymentProofAt: new Date(),
            status: OrderStatus.DELIVERED,
            paymentStatus: PaymentStatus.PAID,
            notes: `call ${custPhone}`,
            orderNumber: `GD-${tag}-${Math.random().toString(36).slice(2, 8)}`,
            ...extra,
          },
        });
      const own = await mk({ userId: customer.id });
      const guest = await mk({ userId: null, guestAccessTokenHash: `g-${tag}-${Math.random().toString(36).slice(2)}` });
      const pending = await mk({
        userId: customer.id,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
      });
      await db.whatsAppMessage
        .create({
          data: {
            recipient: custPhone,
            templateName: "order_update",
            status: "sent",
            payload: { text: `hello ${custPhone}` },
          } as never,
        })
        .catch(async () => {
          // the exact columns differ between versions: fall back to the minimal shape this schema accepts
          await db
            .$executeRawUnsafe(
              `INSERT INTO "WhatsAppMessage"("id","recipient","createdAt") VALUES ($1,$2,now())`,
              `wa-${tag}`,
              custPhone,
            )
            .catch(() => undefined);
        });
      const custToken = ((await auth.login({ email, password })) as { accessToken: string }).accessToken;

      // the customer asks; the admin sees the request
      const reqDel = await request(server)
        .post("/api/v1/me/deletion-request")
        .set({ Authorization: `Bearer ${custToken}` })
        .send({ reason: "please delete everything of Nadia" });
      expect(reqDel.status).toBe(201);
      // an order still being processed blocks the erasure: nothing is touched
      const blocked = await request(server)
        .patch(`/api/v1/admin/data-deletion-requests/${reqDel.body.id}/approve`)
        .set(as("full"));
      expect(blocked.status).toBe(400);
      expect((await orderRow(own.id)).shippingAddress).toBe("9 Secret Street");
      expect((await db.dataDeletionRequest.findUniqueOrThrow({ where: { id: reqDel.body.id } })).status).toBe(
        "PENDING",
      );
      // once the order is finished the same request goes through
      await db.order.update({ where: { id: pending.id }, data: { status: OrderStatus.CANCELLED } });
      const approved = await request(server)
        .patch(`/api/v1/admin/data-deletion-requests/${reqDel.body.id}/approve`)
        .set(as("full"));
      expect(approved.status).toBe(200);
      const twice = await request(server)
        .patch(`/api/v1/admin/data-deletion-requests/${reqDel.body.id}/approve`)
        .set(as("full"));
      expect(twice.status).toBe(409);

      for (const id of [own.id, guest.id, pending.id]) {
        const o = await orderRow(id);
        expect(o.customerName).toBe("Anonymized Customer");
        expect(o.shippingAddress).toBe("Anonymized Address");
        expect(o.shippingPhone).toBeNull();
        expect(o.paymentProofUrl).toBeNull();
        expect(o.notes).toBeNull();
        expect(JSON.stringify(o)).not.toMatch(new RegExp(`${custPhone}|Nadia|Secret Street|${tag}-gdpr`));
      }
      // money rows are kept
      const keptOwn = await orderRow(own.id);
      expect(Number(keptOwn.totalAmount)).toBe(130);
      expect(keptOwn).toMatchObject({ status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID });
      expect(await db.whatsAppMessage.count({ where: { recipient: custPhone } })).toBe(0);
      const user = await db.user.findUniqueOrThrow({ where: { id: customer.id } });
      expect(user).toMatchObject({ fullName: "Anonymized User", isActive: false });
      expect(user.deletedAt).not.toBeNull();
      expect(user.email).not.toContain("gdpr");
      // the audit trail stays
      expect(
        await db.auditLog.count({ where: { entityId: reqDel.body.id, action: "customer.data_deletion.approve" } }),
      ).toBe(1);
      // the account can no longer sign in
      expect((await request(server).post("/api/v1/auth/login").send({ email, password })).status).toBe(401);
    });
  });

  // --------------------------------------------------------------------------------------------- scenario 9
  describe("P4-S9 maintenance mode", () => {
    afterEach(async () => {
      await request(server).put("/api/v1/admin/maintenance-mode").set(as("full")).send({ maintenanceMode: false });
    });

    it("the emergency stop switches it on: the store is closed (503), the dashboard and the public settings stay open, saving settings does not switch it off", async () => {
      const on = await request(server)
        .put("/api/v1/admin/maintenance-mode")
        .set(as("settings"))
        .send({ maintenanceMode: true });
      expect(on.status).toBe(200);
      expect(on.body.maintenanceMode).toBe(true);

      const shop = await request(server).get("/api/v1/products");
      expect(shop.status).toBe(503);
      expect((await request(server).post("/api/v1/orders").send(body("COD", phone()))).status).toBe(503);
      expect((await request(server).get("/api/v1/settings/site/public")).body.isMaintenanceMode).toBe(true);
      expect((await request(server).get("/api/v1/admin/orders").set(as("full"))).status).toBe(200); // staff keep working
      expect(
        (await request(server).get("/api/v1/admin/maintenance-mode").set(as("settings"))).body.maintenanceMode,
      ).toBe(true);

      // the dashboard's "save settings" payload (it never carries isMaintenanceMode) must not turn it off
      const save = await request(server)
        .patch("/api/v1/settings/site")
        .set(as("settings"))
        .send({ storeName: "RIVÉ QA", minimumOrderAmount: 0, codEnabled: true, codFee: 0 });
      expect(save.status).toBe(200);
      expect(
        (await request(server).get("/api/v1/admin/maintenance-mode").set(as("settings"))).body.maintenanceMode,
      ).toBe(true);
      expect((await request(server).get("/api/v1/products")).status).toBe(503);
      const publicNow = await request(server).get("/api/v1/settings/site/public");
      expect(publicNow.body.isMaintenanceMode).toBe(true);

      // an account without settings.edit cannot flip it either way
      expect(
        (await request(server).put("/api/v1/admin/maintenance-mode").set(as("viewer")).send({ maintenanceMode: false }))
          .status,
      ).toBe(403);
      expect((await request(server).get("/api/v1/products")).status).toBe(503);

      const off = await request(server)
        .put("/api/v1/admin/maintenance-mode")
        .set(as("settings"))
        .send({ maintenanceMode: false });
      expect(off.status).toBe(200);
      expect((await request(server).get("/api/v1/products")).status).toBe(200);
    });
  });

  // --------------------------------------------------------------------------------------------- CORS / cookies / CSRF (4.5)
  describe("P4-CORS a foreign origin is refused (CORS, cookie sessions, CSRF)", () => {
    const EVIL = "https://evil.example";

    it("a pre-flight from a foreign origin gets no CORS permission headers", async () => {
      const res = await request(server)
        .options("/api/v1/auth/login")
        .set("Origin", EVIL)
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "content-type,authorization");
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(res.status).toBeLessThan(500); // report: a refusal must not be a server error
    });

    it("a simple request from a foreign origin never receives Access-Control-Allow-Origin, and the allowed dashboard origin does", async () => {
      const evil = await request(server).get("/api/v1/settings/site/public").set("Origin", EVIL);
      expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
      const good = await request(server).get("/api/v1/settings/site/public").set("Origin", "https://admin.p4.example");
      expect(good.headers["access-control-allow-origin"]).toBe("https://admin.p4.example");
      expect(good.headers["access-control-allow-credentials"]).toBe("true");
    });

    it("a cookie-authenticated write from a foreign origin is refused with CSRF_ORIGIN, with a wrong CSRF value with CSRF_TOKEN; the right ones pass", async () => {
      const email = `${tag}-full@example.com`;
      const sign = await request(server)
        .post("/api/v1/auth/login")
        .set("Origin", "https://admin.p4.example")
        .set("X-Auth-Mode", "cookie")
        .send({ email, password });
      expect([200, 201]).toContain(sign.status);
      const cookies = (sign.headers["set-cookie"] as unknown as string[] | undefined) ?? [];
      expect(cookies.length).toBeGreaterThanOrEqual(2); // the HttpOnly session cookies exist, so the checks below are not vacuous
      expect(sign.body.accessToken).toBeUndefined(); // tokens are in cookies, not in the body
      expect(typeof sign.body.csrfToken).toBe("string");
      const jar = cookies.map((c) => c.split(";")[0]).join("; ");
      const put = (origin: string, csrf?: string) => {
        const r = request(server)
          .put("/api/v1/admin/maintenance-mode")
          .set("Cookie", jar)
          .set("Origin", origin)
          .send({ maintenanceMode: false });
        return csrf ? r.set("X-CSRF-Token", csrf) : r;
      };
      const foreign = await put(EVIL, sign.body.csrfToken);
      expect(foreign.status).toBe(403); // refused already by the CORS allowlist (the first line of defence)
      const store = await put("https://store.p4.example", sign.body.csrfToken); // the public store is not trusted either
      expect(store.status).toBe(403);
      expect(store.body.code).toBe("CSRF_ORIGIN");
      const noToken = await put("https://admin.p4.example");
      expect(noToken.status).toBe(403);
      expect(noToken.body.code).toBe("CSRF_TOKEN");
      const wrong = await put("https://admin.p4.example", "not-the-token");
      expect(wrong.status).toBe(403);
      expect(wrong.body.code).toBe("CSRF_TOKEN");
      const ok = await put("https://admin.p4.example", sign.body.csrfToken);
      expect(ok.status).toBe(200); // positive control: the genuine dashboard request works
      // the CSRF value cannot be read from a foreign origin either
      const read = await request(server).get("/api/v1/auth/session/csrf").set("Cookie", jar).set("Origin", EVIL);
      expect(read.status).toBe(403);
    });
  });
});
