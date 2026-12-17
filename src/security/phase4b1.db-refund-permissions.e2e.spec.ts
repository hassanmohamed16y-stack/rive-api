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
import { PaymobService, paymentRefundedEventId } from "../payment/paymob.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * Phase 4B.1: the three refund permissions are separate, on a real PostgreSQL with real roles,
 * the real guards and the real catalog sync. Paymob is a fetch mock: no real refund.
 *
 *   orders.refund   start a refund            POST /admin/orders/:id/refund
 *   refunds.view    see attempts and queue    GET /admin/refunds, /summary, order detail `refunds`
 *   refunds.resolve resolve UNKNOWN           POST /admin/orders/:id/refunds/:refundId/resolve
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type Who = "full" | "refunder" | "viewer" | "resolver" | "viewResolver" | "none" | "customerWithRole" | "customer";

describeWithDatabase("Phase 4B.1 refund permission separation (real PostgreSQL)", () => {
  const tag = `p4b1p${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let orders: OrdersService;
  let paymob: PaymobService;
  let permissions: PermissionsService;
  const tokens = {} as Record<Who, string>;
  const roleIdOf = {} as Record<string, string>;
  let categoryId = "";
  let productId = "";
  const cityLabel = `QA City ${tag}`;
  const variantIds: string[] = [];
  const realFetch = global.fetch;
  let refundCalls = 0;
  let seq = 990000;
  let refundReply: () => Promise<Response> = async () => okRefund();
  const okRefund = () =>
    ({ ok: true, status: 200, json: async () => ({ id: ++seq }), text: async () => "" }) as unknown as Response;

  const http = (method: "get" | "post" | "put", path: string, who?: Who) => {
    const r = request(server)[method](path);
    return who ? r.set("Authorization", `Bearer ${tokens[who]}`) : r;
  };
  const resolveBody = { outcome: "FAILED", note: "Not in the Paymob refunds list", confirmVerified: true };

  async function paidOrder() {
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
  async function unknownRefund() {
    const o = await paidOrder();
    refundReply = async () => {
      throw new Error("socket hang up");
    };
    await expect(paymob.refundTransaction(o.id)).rejects.toThrow();
    refundReply = async () => okRefund();
    const row = await db.refund.findFirstOrThrow({ where: { orderId: o.id } });
    expect(row.status).toBe(RefundStatus.UNKNOWN);
    return { order: o, refund: row };
  }
  const keysOfRole = async (roleId: string) =>
    (await db.rolePermission.findMany({ where: { roleId }, include: { permission: true } }))
      .map((rp) => rp.permission.key)
      .sort();

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    global.fetch = jest.fn(async (input: unknown) => {
      if (String(input).includes("void_refund/refund")) {
        refundCalls++;
        return refundReply();
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as typeof fetch;
    db = createPrismaClient();
    // Card (ONLINE) orders need both switches on: the server gate and the business setting.
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
    await db.siteSettings.upsert({
      where: { id: "default" },
      update: { cardPaymentEnabled: true },
      create: { id: "default", cardPaymentEnabled: true },
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    orders = moduleRef.get(OrdersService);
    paymob = moduleRef.get(PaymobService);
    permissions = moduleRef.get(PermissionsService);
    await permissions.syncPermissionCatalog();
    const auth = moduleRef.get(AuthService);
    const hash = await bcrypt.hash(password, 4);

    let fullAdmin = await db.role.findUnique({ where: { name: "full_admin" } });
    if (!fullAdmin) fullAdmin = await db.role.create({ data: { name: "full_admin", label: "Full Admin" } });
    roleIdOf.full_admin = fullAdmin.id;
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
      roleIdOf[name] = role.id;
      return role.id;
    };
    // A custom role of an existing shop, as it was before the refund permissions existed.
    await roleWith("existing", ["orders.view", "orders.refund"]);
    const users: Array<[Who, UserRole, string | null]> = [
      ["full", UserRole.ADMIN, fullAdmin.id],
      ["refunder", UserRole.ADMIN, await roleWith("refunder", ["orders.view", "orders.refund"])],
      ["viewer", UserRole.ADMIN, await roleWith("viewer", ["orders.view", "refunds.view"])],
      ["resolver", UserRole.ADMIN, await roleWith("resolver", ["orders.view", "refunds.resolve"])],
      ["viewResolver", UserRole.ADMIN, await roleWith("viewResolver", ["refunds.view", "refunds.resolve"])],
      ["none", UserRole.ADMIN, await roleWith("none", [])],
      // a customer account that somehow carries a role with every refund permission
      [
        "customerWithRole",
        UserRole.CUSTOMER,
        await roleWith("customerAll", ["orders.view", "orders.refund", "refunds.view", "refunds.resolve"]),
      ],
      ["customer", UserRole.CUSTOMER, null],
    ];
    for (const [who, role, roleId] of users) {
      await db.user.create({
        data: {
          email: `${tag}-${who.toLowerCase()}@example.com`,
          fullName: `QA ${who}`,
          passwordHash: hash,
          role,
          ...(roleId ? { roleId } : {}),
        },
      });
      tokens[who] = (
        (await auth.login({ email: `${tag}-${who.toLowerCase()}@example.com`, password })) as { accessToken: string }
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
      const users = (await db.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await db.auditLog.deleteMany({ where: { userId: { in: users } } });
      await db.refreshToken.deleteMany({ where: { userId: { in: users } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      const ownRoles = Object.entries(roleIdOf)
        .filter(([k]) => k !== "full_admin")
        .map(([, v]) => v);
      await db.rolePermission.deleteMany({ where: { roleId: { in: ownRoles } } });
      await db.role.deleteMany({ where: { id: { in: ownRoles } } });
      await db.$disconnect();
    }
    if (app) await app.close();
  });

  //                     start refund  list/summary  resolve  order detail  refunds in detail
  const matrix: Array<[Who, number, number, number, number, boolean]> = [
    ["full", 200, 200, 200, 200, true],
    ["refunder", 200, 403, 403, 200, false],
    ["viewer", 403, 200, 403, 200, true],
    ["resolver", 403, 403, 200, 200, false],
    ["viewResolver", 403, 200, 200, 403, false],
    ["none", 403, 403, 403, 403, false],
    ["customerWithRole", 403, 403, 403, 403, false],
    ["customer", 403, 403, 403, 403, false],
  ];

  it.each(matrix)(
    "P4B1-P01 %s: start %i, view %i, resolve %i, order detail %i (refunds shown: %s)",
    async (who, start, view, resolve, detail, shown) => {
      // start a refund (orders.refund)
      const o = await paidOrder();
      const calls = refundCalls;
      const started = await http("post", `/api/v1/admin/orders/${o.id}/refund`, who).send({});
      expect(started.status).toBe(start);
      expect(refundCalls - calls).toBe(start === 200 ? 1 : 0); // a refused request never reaches Paymob
      if (start !== 200)
        expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe(OrderStatus.PAID);

      // see the queue (refunds.view)
      for (const path of [
        "/api/v1/admin/refunds",
        "/api/admin/refunds",
        "/api/v1/admin/refunds/summary",
        "/api/admin/refunds/summary",
      ]) {
        expect((await http("get", path, who)).status).toBe(view);
      }

      // resolve an UNKNOWN refund (refunds.resolve)
      const u = await unknownRefund();
      const resolved = await http(
        "post",
        `/api/v1/admin/orders/${u.order.id}/refunds/${u.refund.id}/resolve`,
        who,
      ).send(resolveBody);
      expect(resolved.status).toBe(resolve);
      expect((await db.refund.findUniqueOrThrow({ where: { id: u.refund.id } })).status).toBe(
        resolve === 200 ? RefundStatus.FAILED : RefundStatus.UNKNOWN,
      );

      // order detail (orders.view); refund attempts only with refunds.view
      const d = await http("get", `/api/v1/admin/orders/${u.order.id}`, who);
      expect(d.status).toBe(detail);
      if (detail === 200) {
        if (shown)
          expect(d.body.refunds).toEqual(expect.arrayContaining([expect.objectContaining({ id: u.refund.id })]));
        else expect(d.body).not.toHaveProperty("refunds");
      }
    },
  );

  it("P4B1-P02 without a token everything is 401", async () => {
    const u = await unknownRefund();
    expect((await http("post", `/api/v1/admin/orders/${u.order.id}/refund`).send({})).status).toBe(401);
    expect((await http("get", "/api/v1/admin/refunds")).status).toBe(401);
    expect((await http("get", "/api/v1/admin/refunds/summary")).status).toBe(401);
    expect(
      (await http("post", `/api/v1/admin/orders/${u.order.id}/refunds/${u.refund.id}/resolve`).send(resolveBody))
        .status,
    ).toBe(401);
    expect((await db.refund.findUniqueOrThrow({ where: { id: u.refund.id } })).status).toBe(RefundStatus.UNKNOWN);
  });

  it("P4B1-P03 orders.refund alone never includes refunds.resolve; granting it through the roles API works at once, removing it takes it away", async () => {
    const u = await unknownRefund();
    const path = `/api/v1/admin/orders/${u.order.id}/refunds/${u.refund.id}/resolve`;
    expect((await http("post", path, "refunder").send(resolveBody)).status).toBe(403);
    // only full_admin may change roles
    expect(
      (
        await http("put", `/api/v1/roles/${roleIdOf.refunder}/permissions`, "viewResolver").send({
          permissionKeys: ["orders.view", "orders.refund", "refunds.resolve"],
        })
      ).status,
    ).toBe(403);
    expect(await keysOfRole(roleIdOf.refunder)).toEqual(["orders.refund", "orders.view"]);
    // full_admin grants it: the same token works at once (permissions are read on every request)
    expect(
      (
        await http("put", `/api/v1/roles/${roleIdOf.refunder}/permissions`, "full").send({
          permissionKeys: ["orders.view", "orders.refund", "refunds.resolve"],
        })
      ).status,
    ).toBe(200);
    expect(await keysOfRole(roleIdOf.refunder)).toEqual(["orders.refund", "orders.view", "refunds.resolve"]);
    expect((await http("post", path, "refunder").send(resolveBody)).status).toBe(200);
    // and it can still not see the queue (refunds.view is separate)
    expect((await http("get", "/api/v1/admin/refunds", "refunder")).status).toBe(403);
    // removed again: refused again
    expect(
      (
        await http("put", `/api/v1/roles/${roleIdOf.refunder}/permissions`, "full").send({
          permissionKeys: ["orders.view", "orders.refund"],
        })
      ).status,
    ).toBe(200);
    const u2 = await unknownRefund();
    expect(
      (
        await http("post", `/api/v1/admin/orders/${u2.order.id}/refunds/${u2.refund.id}/resolve`, "refunder").send(
          resolveBody,
        )
      ).status,
    ).toBe(403);
  });

  it("P4B1-P04 the catalog sync adds both permissions, gives them to full_admin only, and never to existing roles; a second sync changes nothing", async () => {
    // First boot after the upgrade: the database does not know the refund permissions yet.
    const known = (await db.permission.findMany({ select: { id: true, key: true } })).filter(
      (p) => !p.key.startsWith("refunds."),
    );
    await expect(permissions.syncPermissionCatalog(known)).resolves.toBe(true);
    const catalog = await db.permission.findMany({ where: { key: { in: ["refunds.view", "refunds.resolve"] } } });
    expect(catalog.map((p) => p.key).sort()).toEqual(["refunds.resolve", "refunds.view"]);
    expect(catalog.every((p) => p.label.length > 0)).toBe(true);
    expect(await keysOfRole(roleIdOf.full_admin)).toEqual(
      expect.arrayContaining(["orders.refund", "refunds.resolve", "refunds.view"]),
    );
    // the role that existed before the sync keeps exactly what it had
    expect(await keysOfRole(roleIdOf.existing)).toEqual(["orders.refund", "orders.view"]);
    // no role other than full_admin and this suite's own got a refund permission
    const holders = await db.rolePermission.findMany({
      where: { permission: { key: { in: ["refunds.view", "refunds.resolve"] } } },
      select: { roleId: true },
    });
    const allowed = new Set(Object.values(roleIdOf));
    expect(holders.every((h) => allowed.has(h.roleId))).toBe(true);
    const before = await db.rolePermission.count();
    await expect(permissions.syncPermissionCatalog()).resolves.toBe(false);
    expect(await db.rolePermission.count()).toBe(before);
  });

  it("P4B1-P05 full_admin is not locked out: it starts, views and resolves; an admin role editor can still list the new permissions", async () => {
    const u = await unknownRefund();
    expect(
      (await http("get", "/api/v1/admin/refunds?needsReview=true&limit=100", "full")).body.data.map(
        (r: { id: string }) => r.id,
      ),
    ).toContain(u.refund.id);
    expect(
      (
        await http("post", `/api/v1/admin/orders/${u.order.id}/refunds/${u.refund.id}/resolve`, "full").send({
          ...resolveBody,
          outcome: "CONFIRMED",
          paymobReference: `PMB${tag}`,
          note: "Seen as refunded in Paymob",
        })
      ).status,
    ).toBe(200);
    const list = await http("get", "/api/v1/permissions", "full");
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain("refunds.resolve");
  });
});
