process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";

/**
 * Public routes against a real server and database: fields the API does not declare are refused (nobody can set their own
 * price, status, owner or role), and awkward search text never produces a server error or leaks internals.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("Public input hardening (real server, real database)", () => {
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as any, "shouldSkip").mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(async () => {
    if (app) await app.close();
    jest.restoreAllMocks();
  });

  const baseOrder = {
    customerName: "Hardening Test",
    shippingAddress: "1 Test Street",
    shippingCity: "Cairo",
    shippingPhone: "01012345678",
    paymentMethod: "COD",
    items: [{ productVariantId: "does-not-exist", quantity: 1 }],
  };

  it.each([
    ["totalAmount", 1],
    ["subtotal", 1],
    ["discount", 999],
    ["shippingFee", 0],
    ["status", "DELIVERED"],
    ["paymentStatus", "PAID"],
    ["userId", "someone-else"],
    ["guestAccessToken", "chosen-by-caller"],
  ])("an order that sets %s itself is refused before anything is written", async (field, value) => {
    const res = await request(server)
      .post("/api/v1/orders")
      .send({ ...baseOrder, [field]: value });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain(`${field} should not exist`);
  });

  it("a staff login that adds a role field is refused", async () => {
    const res = await request(server)
      .post("/api/v1/auth/login")
      .send({ email: "nobody@example.com", password: "x".repeat(12), role: "ADMIN", roleName: "full_admin" });
    expect(res.status).toBe(400);
  });

  it("a coupon check that names its own discount is refused", async () => {
    const res = await request(server)
      .post("/api/v1/coupons/validate")
      .send({ code: "ANY", subtotal: 100, discountAmount: 100 });
    expect(res.status).toBe(400);
  });

  it("answers errors without stack traces, SQL or file paths", async () => {
    const res = await request(server).post("/api/v1/orders").send({ nonsense: true });
    const text = JSON.stringify(res.body);
    expect(res.status).toBe(400);
    expect(text).not.toMatch(/node_modules|\/home\/|prisma|SELECT |at \w+\.\w+ \(/i);
    expect(res.body.stack).toBeUndefined();
  });

  const awkwardSearches = [
    "%",
    "_",
    "\\",
    "\\\\%",
    "(((",
    ".*",
    "[a-",
    "a|b|c",
    "' OR 1=1 --",
    '"; DROP TABLE "Product"; --',
    "<script>alert(1)</script>",
    "\u0000abc",
    "ـــفُسْتَانٌ",
    "فستان".repeat(400),
    "٠١٢٣٤٥٦٧٨٩",
    "أإآ ىي ةه",
  ];

  it.each(
    awkwardSearches.map((s) => [s.length > 30 ? `${s.slice(0, 12)}... (${s.length} chars)` : JSON.stringify(s), s]),
  )("search text %s never causes a server error", async (_label, text) => {
    const res = await request(server).get("/api/v1/products").query({ search: text, limit: 5 });
    expect(res.status).toBeLessThan(500);
    expect(JSON.stringify(res.body)).not.toMatch(/prisma|SELECT |node_modules/i);
  });
});
