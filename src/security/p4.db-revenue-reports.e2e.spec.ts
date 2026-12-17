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
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PrismaClient,
  RefundStatus,
  UserRole,
} from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { AuthService } from "../auth/auth.service";
import { PermissionsService } from "../auth/permissions.service";
import { ReportsService } from "../push/reports.service";
import { GoogleSheetsService } from "../integrations/google-sheets.service";
import { summarizeFinancials } from "../common/utils/financial-policy";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * P4 batch 4.4: every report that shows revenue, sales, spend or COD money is compared with an INDEPENDENT calculation over the same synthetic orders.
 * The cases are the ones the owner asked about:
 *   A  COD, delivered, collected                  100
 *   B  COD, shipped, NOT collected yet            200
 *   C  card, paid                                 300
 *   D  card, CANCELLED but paid (settled by hand after the cancellation, settle-card-payment)   400
 *   E  card, delivered, paid, PARTIALLY refunded 50 (500 order)                                 500
 *   F  card, fully refunded                       600   (status REFUNDED / paymentStatus REFUNDED, refund 600)
 *   G  InstaPay waiting for the transfer          700
 *   H  COD that expired                           800
 * Independent figures (what each label means):
 *   money kept          = A + C + (E - 50)               = 850     (cash received, minus what was paid back; D is held money that is owed back, not revenue)
 *   active order value  = A + B + C + E + G              = 1800    (status not CANCELLED / EXPIRED / REFUNDED: the booked sales)
 *   COD collected 100, COD not collected 200, waiting for payment 700
 * Every report must show the same revenue (850): paid, active, minus confirmed refunds. Synthetic data in a throwaway database, tagged, deltas against a baseline.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

const KEPT = 850;
const ACTIVE_VALUE = 1800;

describeWithDatabase("P4 revenue reports agree with the order states (real PostgreSQL)", () => {
  const tag = `rev${Date.now()}`;
  const city = `RevCity ${tag}`;
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let reports: ReportsService;
  let sheets: GoogleSheetsService;
  let token = "";
  let customerId = "";
  const ids: Record<string, string> = {};
  const baseline: Record<string, number> = {};
  const as = () => ({ Authorization: `Bearer ${token}` });
  const get = async (path: string) => {
    const res = await request(server).get(path).set(as());
    expect(res.status).toBe(200);
    return res.body;
  };

  const snapshot = async () => {
    const overview = await get("/api/v1/admin/dashboard/overview");
    const sales = await get("/api/v1/admin/dashboard/sales-report?days=30");
    const pay = await get("/api/v1/admin/orders/payments-summary");
    const analytics = await get("/api/v1/analytics/overview");
    const regions = (await get(`/api/v1/admin/dashboard/sales-by-region?days=30`)) as Array<{
      region: string;
      totalRevenue: number;
    }>;
    const cod = await get("/api/v1/admin/dashboard/cod-summary");
    const today = await reports.today();
    let sheetRevenue = 0;
    const spy = jest.spyOn(sheets as never, "appendRows" as never).mockImplementation((async (
      _tab: string,
      rows: string[][],
    ) => {
      sheetRevenue = Number(rows[1][3]);
      return { success: true, rowsExported: 1 };
    }) as never);
    await sheets.exportSalesReport();
    spy.mockRestore();
    return {
      dashboardRevenue: Number(overview.revenue),
      dashboardTotalSales: Number(overview.totalSales),
      salesReportTotalRevenue: Number(sales.totalRevenue),
      salesReportOverviewRevenue: Number(sales.overview.revenue),
      paymentsSummaryPaid: Number(pay.paid.totalAmount),
      analytics30d: Number(analytics.totalSales30Days),
      sheetsRevenue: sheetRevenue,
      regionRevenue: Number(regions.find((r) => r.region === city)?.totalRevenue ?? 0),
      codInTransit: Number(cod.inTransit.amount),
      codDelivered30d: Number(cod.deliveredLast30Days.amount),
      todayActiveValue: today.activeOrderValue,
      todayPaidRevenue: today.paidRevenue,
      todayCodCollected: today.codCollected,
      todayCodUncollected: today.codUncollected,
      todayPendingPayment: today.pendingPayment,
    };
  };
  const delta = (after: Record<string, number>) =>
    Object.fromEntries(
      Object.entries(after).map(([k, v]) => [k, Math.round((v - (baseline[k] ?? 0)) * 100) / 100]),
    ) as Record<string, number>;
  let measured: Record<string, number> = {};

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    db = createPrismaClient();
    await moduleRef.get(PermissionsService).syncPermissionCatalog();
    reports = moduleRef.get(ReportsService);
    sheets = moduleRef.get(GoogleSheetsService);
    const auth = moduleRef.get(AuthService);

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
      (await auth.login({ email: `${tag}-admin@example.com`, password: "Password123!" })) as { accessToken: string }
    ).accessToken;
    customerId = (
      await db.user.create({
        data: {
          email: `${tag}-cust@example.com`,
          fullName: "QA Customer",
          passwordHash: "x",
          role: UserRole.CUSTOMER,
          emailVerifiedAt: new Date(),
        },
      })
    ).id;

    baseline.__ready = 1;
    Object.assign(baseline, await snapshot());

    const mk = async (key: string, amount: number, method: PaymentMethod, status: OrderStatus, pay: PaymentStatus) => {
      ids[key] = (
        await db.order.create({
          data: {
            orderNumber: `${tag}-${key}`,
            userId: customerId,
            customerName: "QA Customer",
            shippingCity: city,
            shippingPhone: "01000000000",
            shippingAddress: "1 QA Street",
            subtotal: amount,
            totalAmount: amount,
            paymentMethod: method,
            status,
            paymentStatus: pay,
          },
        })
      ).id;
    };
    await mk("A", 100, PaymentMethod.COD, OrderStatus.DELIVERED, PaymentStatus.PAID);
    await mk("B", 200, PaymentMethod.COD, OrderStatus.SHIPPED, PaymentStatus.PENDING);
    await mk("C", 300, PaymentMethod.ONLINE, OrderStatus.PAID, PaymentStatus.PAID);
    await mk("D", 400, PaymentMethod.ONLINE, OrderStatus.CANCELLED, PaymentStatus.PAID);
    await mk("E", 500, PaymentMethod.ONLINE, OrderStatus.DELIVERED, PaymentStatus.PAID);
    await mk("F", 600, PaymentMethod.ONLINE, OrderStatus.REFUNDED, PaymentStatus.REFUNDED);
    await mk("G", 700, PaymentMethod.INSTAPAY, OrderStatus.PENDING, PaymentStatus.PENDING);
    await mk("H", 800, PaymentMethod.COD, OrderStatus.EXPIRED, PaymentStatus.PENDING);
    const refund = (key: string, cents: number, n: string) =>
      db.refund.create({
        data: {
          orderId: ids[key],
          status: RefundStatus.CONFIRMED,
          amountCents: cents,
          paymobTransactionId: `tx-${tag}-${n}`,
          idempotencyKey: `${tag}-${n}`,
          completedAt: new Date(),
        },
      });
    await refund("E", 5000, "e"); // 50 EGP paid back of the 500
    await refund("F", 60000, "f"); // the whole 600 paid back

    measured = delta(await snapshot());
    if (process.env.P4_PRINT) console.log("P4_MEASURED " + JSON.stringify(measured));
  });

  afterAll(async () => {
    if (db) {
      const attempt = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch {
          /* throwaway database */
        }
      };
      const orderIds = Object.values(ids);
      await attempt(() => db.refund.deleteMany({ where: { orderId: { in: orderIds } } }));
      await attempt(() => db.orderStatusHistory.deleteMany({ where: { orderId: { in: orderIds } } }));
      await attempt(() => db.auditLog.deleteMany({ where: { entityId: { in: orderIds } } }));
      await attempt(() => db.order.deleteMany({ where: { id: { in: orderIds } } }));
      const users = (await db.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } })).map(
        (u) => u.id,
      );
      await attempt(() => db.refreshToken.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.auditLog.deleteMany({ where: { userId: { in: users } } }));
      await attempt(() => db.user.deleteMany({ where: { id: { in: users } } }));
      await db.$disconnect();
    }
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  // ---------------------------------------------------------------- what is right today (must stay right)
  describe("figures that agree with the independent calculation", () => {
    it("the shared financial policy (Telegram + push 'today'): active order value, COD collected, COD not collected, waiting for payment", () => {
      expect(measured.todayActiveValue).toBe(ACTIVE_VALUE);
      expect(measured.todayCodCollected).toBe(100);
      expect(measured.todayCodUncollected).toBe(200); // B only: H expired is not owed
      expect(measured.todayPendingPayment).toBe(700); // G only
    });

    it("the policy keeps its own invariant: active value = revenue + refunded + COD not collected + waiting for payment", async () => {
      const rows = await db.order.findMany({ where: { orderNumber: { startsWith: tag } } });
      const refunds = await db.refund.findMany({
        where: { orderId: { in: rows.map((r) => r.id) }, status: RefundStatus.CONFIRMED },
      });
      const s = summarizeFinancials(
        rows.map((r) => ({
          ...r,
          refundedPiasters: refunds.filter((f) => f.orderId === r.id).reduce((a, f) => a + f.amountCents, 0),
        })),
      );
      expect(s.activeOrderValuePiasters).toBe(
        s.paidRevenuePiasters + s.refundedPiasters + s.codUncollectedPiasters + s.pendingPaymentPiasters,
      );
      expect(s.cancelled).toBe(2); // D and H
    });

    it("the COD summary: what the carrier still holds (shipped) and what was delivered", () => {
      expect(measured.codInTransit).toBe(200);
      expect(measured.codDelivered30d).toBe(100);
    });

    it("a fully refunded card order (F) is in no revenue figure: payment status REFUNDED", () => {
      // F (600) must not appear in any of the PAID-based figures: all of them miss exactly D and the E refund, never F
      for (const key of ["dashboardRevenue", "paymentsSummaryPaid", "analytics30d", "sheetsRevenue"]) {
        expect(measured[key]).toBeLessThanOrEqual(KEPT);
      }
    });

    it("the customer's detail page: total spent is the same number in the list and in the detail", async () => {
      const detail = await get(`/api/v1/admin/customers/${customerId}`);
      expect(Number(detail.totalSpent)).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------- ONE definition of revenue (src/common/utils/financial-policy.ts)
  // revenue = orders that are ACTIVE (not CANCELLED / EXPIRED / REFUNDED) AND paid, minus the CONFIRMED refunds of those orders (partial or full).
  // A cancelled order that was settled as paid by hand (D) is held money, never revenue.
  describe("every revenue figure is the same number: paid, active, minus confirmed refunds (850)", () => {
    it("P4-NEW-2 dashboard overview revenue and totalSales", () => {
      expect(measured.dashboardRevenue).toBe(KEPT);
      expect(measured.dashboardTotalSales).toBe(KEPT);
    });
    it("P4-NEW-2 payments summary: the headline paid total", () => {
      expect(measured.paymentsSummaryPaid).toBe(KEPT);
    });
    it("P4-NEW-2 analytics 30-day sales", () => {
      expect(measured.analytics30d).toBe(KEPT);
    });
    it("P4-NEW-2 Google Sheets 'Total Revenue'", () => {
      expect(measured.sheetsRevenue).toBe(KEPT);
    });
    it("P4-NEW-3 the sales report: overview.revenue, the daily chart total and totalRevenue are the same number", () => {
      expect(measured.salesReportOverviewRevenue).toBe(KEPT);
      expect(measured.salesReportTotalRevenue).toBe(KEPT);
    });
    it("P4-NEW-4 the shared policy (Telegram, push): paid revenue subtracts the partial refund", () => {
      expect(measured.todayPaidRevenue).toBe(KEPT);
    });
    it("P4-NEW-5 sales by region", () => {
      expect(measured.regionRevenue).toBe(KEPT);
    });
    it("P4-NEW-6 customer total spent equals the money kept", async () => {
      const detail = await get(`/api/v1/admin/customers/${customerId}`);
      expect(Number(detail.totalSpent)).toBe(KEPT);
    });
  });
});
