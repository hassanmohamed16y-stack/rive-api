process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import { UserRole } from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { PrismaService } from "../prisma/prisma.service";
import { createPrismaClient } from "../prisma/client-factory";
import { PERMISSION_KEYS } from "../auth/permission-catalog";
import { collectRoutes } from "./route-inventory";

/**
 * Authorization matrix against a real server and database.
 * For every permission in the catalog, a staff role that holds every OTHER permission must be refused (403) on every route that
 * declares that permission, whatever the HTTP method. A staff role with no permission at all must be refused on every route that
 * declares any permission, and on every route behind the full-admin guard. Guards run before validation, so no handler is reached
 * by a refused request and the checks cannot change data.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

const fill = (path: string) => path.replace(/:[A-Za-z]+/g, "x0");

describeWithDatabase("Staff permission matrix (real server, real database)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  const stamp = Date.now();
  const password = "Password123!";
  const email = `matrix-staff-${stamp}@example.com`;
  const roleName = `matrix_role_${stamp}`;
  let roleId = "";
  let token = "";
  const permissionIds = new Map<string, string>();

  const setRolePermissions = async (keys: string[]) => {
    await prisma.rolePermission.deleteMany({ where: { roleId } });
    if (keys.length) {
      await prisma.rolePermission.createMany({
        data: keys.map((key) => ({ roleId, permissionId: permissionIds.get(key) as string })),
      });
    }
  };

  const call = (method: string, path: string) =>
    (request(server) as any)[method.toLowerCase()](fill(path)).set("Authorization", `Bearer ${token}`);

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    prisma = moduleRef.get(PrismaService);
    const auth = moduleRef.get(AuthService);

    for (const key of PERMISSION_KEYS) {
      const row = await prisma.permission.upsert({ where: { key }, update: {}, create: { key, label: key } });
      permissionIds.set(key, row.id);
    }
    roleId = (await prisma.role.create({ data: { name: roleName, label: roleName } })).id;
    await prisma.user.create({
      data: {
        email,
        fullName: "Matrix Staff",
        passwordHash: await bcrypt.hash(password, 10),
        role: UserRole.ADMIN,
        roleId,
      },
    });
    token = ((await auth.login({ email, password })) as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    const raw = createPrismaClient();
    const user = await raw.user.findUnique({ where: { email }, select: { id: true } });
    if (user) {
      await raw.refreshToken.deleteMany({ where: { userId: user.id } });
      await raw.user.deleteMany({ where: { id: user.id } });
    }
    await raw.role.deleteMany({ where: { name: roleName } });
    await raw.$disconnect();
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  const guarded = collectRoutes().filter((r) => r.guards.includes("PermissionsGuard") && r.permissions.length > 0);

  it("has routes to check", () => {
    expect(guarded.length).toBeGreaterThan(100);
    expect(new Set(guarded.flatMap((r) => r.permissions)).size).toBeGreaterThan(30);
  });

  it("refuses a staff role with no permission on every permission-guarded route", async () => {
    await setRolePermissions([]);
    const wrong: string[] = [];
    for (const r of guarded) {
      const res = await call(r.method, r.path);
      if (res.status !== 403) wrong.push(`${r.method} ${r.path} -> ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it("refuses a staff role that holds everything except one permission, for every permission", async () => {
    const wrong: string[] = [];
    const declared = new Set(guarded.flatMap((r) => r.permissions));
    for (const key of declared) {
      if (!permissionIds.has(key)) continue;
      await setRolePermissions(PERMISSION_KEYS.filter((k) => k !== key));
      for (const r of guarded.filter((x) => x.permissions.includes(key))) {
        const res = await call(r.method, r.path);
        if (res.status !== 403) wrong.push(`${key}: ${r.method} ${r.path} -> ${res.status}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("keeps full-admin-only routes closed to a staff role that holds every permission", async () => {
    await setRolePermissions([...PERMISSION_KEYS]);
    const fullAdminOnly = collectRoutes().filter((r) => r.guards.includes("FullAdminGuard"));
    expect(fullAdminOnly.length).toBeGreaterThan(5);
    const wrong: string[] = [];
    for (const r of fullAdminOnly) {
      const res = await call(r.method, r.path);
      if (res.status !== 403) wrong.push(`${r.method} ${r.path} -> ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });
});
