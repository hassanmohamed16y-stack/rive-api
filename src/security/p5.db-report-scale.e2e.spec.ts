process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.PAYMOB_HMAC_SECRET = "test-only-paymob-hmac-secret";
process.env.PAYMOB_INTEGRATION_ID_CARD = "4242";
process.env.PAYMOB_API_KEY = "test-only-api-key";
process.env.TWO_FACTOR_ENCRYPTION_KEY = "c".repeat(64);
process.env.INTERNAL_CRON_SECRET = "test-only-internal-cron-secret-0123456789";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import { PrismaClient, UserRole } from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { PermissionsService } from "../auth/permissions.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * P5 batch 5.4: the revenue reports must keep working on a store with MORE paid orders than one database statement can bind
 * (PostgreSQL allows 32,767 bind variables; the reports used to pass every order id in an `IN (...)` list and answered 500).
 * 33,000 synthetic paid orders (10.00 each, one line of 1 x 10.00) are inserted with generate_series; 5 of them have a confirmed refund of 4.00.
 * The expected figures are computed independently here, from the numbers above.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

const N = 33_000;
const REFUNDED_ORDERS = 5;
const EXPECTED = N * 10 - REFUNDED_ORDERS * 4; // money kept

describeWithDatabase("P5 revenue reports on more paid orders than a statement can bind (real PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const tag = `scale${Date.now()}`;
  const city = `ScaleCity ${tag}`;
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let token = "";
  const as = () => ({ Authorization: `Bearer ${token}` });
  const get = async (path: string) => {
    const res = await request(server).get(path).set(as());
    return res;
  };

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    db = createPrismaClient();
    await moduleRef.get(PermissionsService).syncPermissionCatalog();
    let full = await db.role.findUnique({ where: { name: "full_admin" } });
    if (!full) full = await db.role.create({ data: { name: "full_admin", label: "Full Admin" } });
    await db.user.create({
      data: {
        email: `${tag}-admin@example.com`,
        fullName: "QA Admin",
        passwordHash: await bcrypt.hash("Password123!", 4),
        role: UserRole.ADMIN,
        roleId: full.id,
      },
    });
    token = (
      (await moduleRef.get(AuthService).login({ email: `${tag}-admin@example.com`, password: "Password123!" })) as {
        accessToken: string;
      }
    ).accessToken;

    const category = await db.category.create({ data: { name: `Scale ${tag}`, slug: `scale-${tag}` } });
    const product = await db.product.create({
      data: { name: `Scale ${tag}`, slug: `scale-${tag}`, price: 10, categoryId: category.id },
    });
    const variant = await db.productVariant.create({
      data: { productId: product.id, sku: `SCALE-${tag}`, price: 10, stock: 5 },
    });
    await db.$executeRawUnsafe(`
      INSERT INTO "Order"(id,"orderNumber",status,"paymentStatus","paymentMethod",subtotal,"totalAmount","shippingCity","createdAt","updatedAt")
      SELECT '${tag}o'||g, '${tag}-'||g, 'DELIVERED', 'PAID', 'COD', 10, 10, '${city}', now(), now() FROM generate_series(1,${N}) g`);
    await db.$executeRawUnsafe(`
      INSERT INTO "OrderItem"(id,"orderId","productVariantId",quantity,"unitPrice","totalPrice")
      SELECT '${tag}i'||g, '${tag}o'||g, '${variant.id}', 1, 10, 10 FROM generate_series(1,${N}) g`);
    await db.$executeRawUnsafe(`
      INSERT INTO "Refund"(id,"orderId",status,"amountCents","paymobTransactionId","idempotencyKey","updatedAt")
      SELECT '${tag}r'||g, '${tag}o'||g, 'CONFIRMED', 400, 'tx-${tag}-'||g, '${tag}-r'||g, now() FROM generate_series(1,${REFUNDED_ORDERS}) g`);
  });

  afterAll(async () => {
    if (db) {
      try {
        await db.$executeRawUnsafe(`DELETE FROM "Refund" WHERE id LIKE '${tag}r%'`);
        await db.$executeRawUnsafe(`DELETE FROM "OrderItem" WHERE id LIKE '${tag}i%'`);
        await db.$executeRawUnsafe(`DELETE FROM "Order" WHERE id LIKE '${tag}o%'`);
      } catch {
        /* throwaway database */
      }
      await db.$disconnect();
    }
    if (app) await app.close();
  });

  it("sales by region answers and counts every order (not 500)", async () => {
    const res = await get("/api/v1/admin/dashboard/sales-by-region");
    expect(res.status).toBe(200);
    const row = (res.body as Array<{ region: string; totalRevenue: number; totalOrders: number }>).find(
      (r) => r.region === city,
    );
    expect(row?.totalOrders).toBe(N);
    expect(row?.totalRevenue).toBe(EXPECTED);
  });

  it("sales by category answers and subtracts the confirmed refunds in proportion", async () => {
    const res = await get("/api/v1/admin/dashboard/sales-by-category");
    expect(res.status).toBe(200);
    const row = (res.body as Array<{ categoryName: string; totalRevenue: number; totalQuantitySold: number }>).find(
      (r) => r.categoryName === `Scale ${tag}`,
    );
    expect(row?.totalQuantitySold).toBe(N);
    expect(row?.totalRevenue).toBe(EXPECTED);
  });

  it("sales report (daily buckets) answers and its total is the revenue", async () => {
    const res = await get("/api/v1/admin/dashboard/sales-report?days=30");
    expect(res.status).toBe(200);
    expect(res.body.totalRevenue).toBeGreaterThanOrEqual(EXPECTED);
    expect(res.body.orderCount).toBeGreaterThanOrEqual(N);
  });

  it("analytics overview answers and its 30-day sales include the orders", async () => {
    const res = await get("/api/v1/analytics/overview");
    expect(res.status).toBe(200);
    expect(Number(res.body.totalSales30Days)).toBeGreaterThanOrEqual(EXPECTED);
  });

  it("dashboard overview revenue includes the orders net of the refunds", async () => {
    const res = await get("/api/v1/admin/dashboard/overview");
    expect(res.status).toBe(200);
    expect(Number(res.body.revenue)).toBeGreaterThanOrEqual(EXPECTED);
  });
});
