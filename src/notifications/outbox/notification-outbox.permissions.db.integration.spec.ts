process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import { PaymentMethod, PrismaClient, UserRole } from "../../generated/prisma/client";
import { AppModule } from "../../app.module";
import { configureApp } from "../../app.config";
import { AuthService } from "../../auth/auth.service";
import { PermissionsService } from "../../auth/permissions.service";
import { createPrismaClient } from "../../prisma/client-factory";

/**
 * The customer-notification outbox admin routes with the REAL guards, real roles and permission catalog on a throwaway PostgreSQL.
 * The Admin UI hides buttons; this proves the BACKEND refuses, so hiding is never the only protection. No message is sent.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

type Who = "full" | "viewer" | "updater" | "none" | "customerWithRole" | "customer";
const WAMID = "wamid.HBgLMjAxMDEyMzQ1Njc4";

describeWithDatabase("outbox admin routes: permissions enforced by the backend (real PostgreSQL)", () => {
  const tag = `obperm${Date.now()}`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  const tokens = {} as Record<Who, string>;
  const roleIds: string[] = [];
  const orderIds: string[] = [];
  let seq = 0;

  const call = (method: "get" | "post", path: string, who?: Who) => {
    const r = request(server)[method](`/api/v1/admin/notification-outbox${path}`);
    return who ? r.set("Authorization", `Bearer ${tokens[who]}`) : r;
  };
  const row = async (status: "FAILED" | "UNKNOWN" | "SENT") => {
    const o = await db.order.create({
      data: {
        orderNumber: `${tag}-${++seq}`,
        totalAmount: 10,
        paymentMethod: PaymentMethod.ONLINE,
        paymentStatus: "PAID",
        shippingPhone: "+201012345678",
      } as never,
    });
    orderIds.push(o.id);
    return db.notificationOutbox.create({
      data: {
        orderId: o.id,
        type: "payment_verified_late",
        status,
        attempts: 1,
        lastError: status === "SENT" ? null : "TIMEOUT",
      } as never,
    });
  };
  const stateOf = async (id: string) => (await db.notificationOutbox.findUniqueOrThrow({ where: { id } })).status;

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as never, "shouldSkip" as never).mockResolvedValue(true as never);
    db = createPrismaClient();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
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
      ["viewer", UserRole.ADMIN, await roleWith("viewer", ["orders.view"])],
      ["updater", UserRole.ADMIN, await roleWith("updater", ["orders.view", "orders.update_status"])],
      ["none", UserRole.ADMIN, await roleWith("none", [])],
      ["customerWithRole", UserRole.CUSTOMER, await roleWith("customerAll", ["orders.view", "orders.update_status"])],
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
  });

  afterAll(async () => {
    if (db) {
      const users = (await db.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await db.notificationOutbox.deleteMany({ where: { orderId: { in: orderIds } } });
      await db.order.deleteMany({ where: { id: { in: orderIds } } });
      await db.auditLog.deleteMany({ where: { userId: { in: users } } });
      await db.refreshToken.deleteMany({ where: { userId: { in: users } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.rolePermission.deleteMany({ where: { roleId: { in: roleIds } } });
      await db.role.deleteMany({ where: { id: { in: roleIds } } });
      await db.$disconnect();
    }
    if (app) await app.close();
  });

  it("A-01 nobody without a staff session reads or changes anything", async () => {
    const f = await row("FAILED");
    expect((await call("get", "")).status).toBe(401);
    expect((await call("get", "/summary")).status).toBe(401);
    expect((await call("post", `/${f.id}/requeue`).send({ note: "x" })).status).toBe(401);
    expect((await call("post", `/${f.id}/mark-delivered`).send({ note: "x", providerMessageId: WAMID })).status).toBe(
      401,
    );
    expect(await stateOf(f.id)).toBe("FAILED");
  });

  it("A-02 a customer (even one carrying a staff role) and a role with no permission are refused on every route", async () => {
    const u = await row("UNKNOWN");
    for (const who of ["customer", "customerWithRole", "none"] as Who[]) {
      expect((await call("get", "", who)).status).toBe(403);
      expect((await call("get", "/summary", who)).status).toBe(403);
      expect(
        (await call("post", `/${u.id}/requeue`, who).send({ note: "n", acceptPossibleDuplicate: true })).status,
      ).toBe(403);
      expect(
        (await call("post", `/${u.id}/mark-delivered`, who).send({ note: "n", providerMessageId: WAMID })).status,
      ).toBe(403);
    }
    expect(await stateOf(u.id)).toBe("UNKNOWN");
  });

  it("A-03 orders.view can read (list, search, summary) but cannot requeue or mark delivered", async () => {
    const f = await row("FAILED");
    const u = await row("UNKNOWN");
    expect((await call("get", "", "viewer")).status).toBe(200);
    expect((await call("get", "/summary", "viewer")).status).toBe(200);
    const found = await call("get", `?orderNumber=${encodeURIComponent(tag)}`, "viewer");
    expect(found.status).toBe(200);
    expect(found.body.data.length).toBeGreaterThanOrEqual(2);
    expect((await call("post", `/${f.id}/requeue`, "viewer").send({ note: "retry" })).status).toBe(403);
    expect(
      (await call("post", `/${u.id}/mark-delivered`, "viewer").send({ note: "n", providerMessageId: WAMID })).status,
    ).toBe(403);
    expect(await stateOf(f.id)).toBe("FAILED");
    expect(await stateOf(u.id)).toBe("UNKNOWN");
    expect(
      await db.auditLog.count({
        where: { action: { startsWith: "notification.outbox_" }, entityId: { in: [f.id, u.id] } },
      }),
    ).toBe(0);
  });

  it("A-04 orders.update_status can requeue FAILED; UNKNOWN needs the duplicate acknowledgement; each action leaves an audit row", async () => {
    const f = await row("FAILED");
    const ok = await call("post", `/${f.id}/requeue`, "updater").send({ note: "template fixed" });
    expect(ok.status).toBe(200);
    expect(await stateOf(f.id)).toBe("PENDING");
    const u = await row("UNKNOWN");
    const refused = await call("post", `/${u.id}/requeue`, "updater").send({ note: "customer says not received" });
    expect(refused.status).toBe(400);
    expect(await stateOf(u.id)).toBe("UNKNOWN");
    expect(
      (
        await call("post", `/${u.id}/requeue`, "updater").send({
          note: "customer says not received",
          acceptPossibleDuplicate: true,
        })
      ).status,
    ).toBe(200);
    expect(await stateOf(u.id)).toBe("PENDING");
    expect(
      await db.auditLog.count({ where: { action: "notification.outbox_requeued", entityId: { in: [f.id, u.id] } } }),
    ).toBe(2);
  });

  it("A-05 mark-delivered needs real evidence, only for UNKNOWN, and is journaled", async () => {
    const u = await row("UNKNOWN");
    expect((await call("post", `/${u.id}/mark-delivered`, "updater").send({ note: "seen in Meta" })).status).toBe(400);
    expect(
      (
        await call("post", `/${u.id}/mark-delivered`, "updater").send({
          note: "seen in Meta",
          providerMessageId: "not-a-message-id",
        })
      ).status,
    ).toBe(400);
    expect(await stateOf(u.id)).toBe("UNKNOWN");
    const done = await call("post", `/${u.id}/mark-delivered`, "updater").send({
      note: "seen in Meta",
      providerMessageId: WAMID,
    });
    expect(done.status).toBe(200);
    const after = await db.notificationOutbox.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.status).toBe("SENT");
    expect(after.providerMessageId).toBe(WAMID);
    expect(await db.auditLog.count({ where: { action: "notification.outbox_marked_delivered", entityId: u.id } })).toBe(
      1,
    );
    // already resolved / not UNKNOWN: refused
    const s = await row("SENT");
    expect(
      (await call("post", `/${s.id}/mark-delivered`, "full").send({ note: "again", providerMessageId: WAMID })).status,
    ).toBe(409);
    expect((await call("post", `/${s.id}/requeue`, "full").send({ note: "again" })).status).toBe(409);
  });

  it("A-06 full_admin may do all of it", async () => {
    const f = await row("FAILED");
    expect((await call("get", "/summary", "full")).status).toBe(200);
    expect((await call("post", `/${f.id}/requeue`, "full").send({ note: "ok" })).status).toBe(200);
  });
});
