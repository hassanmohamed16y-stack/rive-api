import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { createPrismaClient } from "../prisma/client-factory";
import { AdminDashboardService } from "./admin-dashboard.service";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** D4 on real PostgreSQL. Fixtures live in 2033 (winter, Cairo UTC+2): current 2033-02-10..12, previous 2033-02-07..09. */
describeWithDatabase("AdminDashboardService.getBreakdowns (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AdminDashboardService(prisma as never);
  const tag = `bd${Date.now()}`;
  const NOW = new Date("2033-03-01T10:00:00Z");
  const orderIds: string[] = [];
  let categoryId = "";
  const productIds: string[] = [];
  const variantIds: string[] = [];
  let n = 0;

  const product = async (name: string) => {
    const p = await prisma.product.create({
      data: { name: `${name} ${tag}`, slug: `${tag}-${n++}`, categoryId, price: 100 },
    });
    productIds.push(p.id);
    const v = await prisma.productVariant.create({
      data: { productId: p.id, sku: `${tag}-${n++}`, price: 100, stock: 100 },
    });
    variantIds.push(v.id);
    return { name: p.name, variantId: v.id };
  };
  const order = async (
    createdAt: string,
    o: {
      total: number;
      city?: string;
      method?: PaymentMethod;
      status?: OrderStatus;
      pay?: PaymentStatus;
      item?: { variantId: string; qty: number };
    },
  ) => {
    const row = await prisma.order.create({
      data: {
        orderNumber: `RIV-${tag}-${n++}`,
        createdAt: new Date(createdAt),
        totalAmount: o.total,
        status: o.status ?? OrderStatus.DELIVERED,
        paymentStatus: o.pay ?? PaymentStatus.PAID,
        paymentMethod: o.method ?? PaymentMethod.COD,
        shippingCity: o.city ?? null,
        shippingPhone: `${tag}-${n}`,
        ...(o.item
          ? {
              items: {
                create: [
                  {
                    productVariantId: o.item.variantId,
                    quantity: o.item.qty,
                    unitPrice: 100,
                    totalPrice: 100 * o.item.qty,
                  },
                ],
              },
            }
          : {}),
      },
    });
    orderIds.push(row.id);
  };
  const period = () => service.getBreakdowns("custom", { from: "2033-02-10", to: "2033-02-12" }, NOW);
  let a: Awaited<ReturnType<typeof product>>;
  let b: Awaited<ReturnType<typeof product>>;

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `BD ${tag}`, slug: `bd-${tag}` } })).id;
    a = await product("A");
    b = await product("B");
    // previous: A sells 2, B sells 1; Cairo 200 / Alex 100; two COD
    await order("2033-02-08T10:00:00Z", { total: 200, city: "Cairo", item: { variantId: a.variantId, qty: 2 } });
    await order("2033-02-08T11:00:00Z", { total: 100, city: "Alex", item: { variantId: b.variantId, qty: 1 } });
    // current: A sells 5, B sells 1; Cairo 500 + Giza 300; COD x2, INSTAPAY x1, a cancelled order that must not count
    await order("2033-02-10T10:00:00Z", { total: 500, city: "Cairo", item: { variantId: a.variantId, qty: 5 } });
    await order("2033-02-11T10:00:00Z", {
      total: 300,
      city: "Giza",
      method: PaymentMethod.INSTAPAY,
      item: { variantId: b.variantId, qty: 1 },
    });
    await order("2033-02-12T10:00:00Z", { total: 50, city: "Cairo", item: { variantId: b.variantId, qty: 1 } });
    await order("2033-02-12T11:00:00Z", {
      total: 999,
      city: "Cairo",
      status: OrderStatus.CANCELLED,
      method: PaymentMethod.ONLINE,
      item: { variantId: a.variantId, qty: 9 },
    });
  });
  afterAll(async () => {
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.category.deleteMany({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("top products by units with the previous period and the change; cancelled orders do not count", async () => {
    const r = await period();
    expect(r.topProducts.map((x) => [x.label, x.current, x.previous, x.changePct])).toEqual([
      [a.name, 5, 2, 150],
      [b.name, 2, 1, 100],
    ]);
  });

  it("top cities by net revenue (the one revenue definition), cancelled money excluded, new city has no change", async () => {
    const r = await period();
    expect(r.topCities.map((x) => [x.label, x.current, x.previous, x.changePct])).toEqual([
      ["Cairo", 550, 200, 175],
      ["Giza", 300, 0, null],
    ]);
  });

  it("payment split counts active orders and gives shares that add up", async () => {
    const r = await period();
    expect(r.paymentSplit.map((x) => [x.key, x.current, x.previous, x.sharePct])).toEqual([
      ["COD", 2, 2, 66.7],
      ["INSTAPAY", 1, 0, 33.3],
    ]);
    expect(r.paymentSplit.some((x) => x.key === "ONLINE")).toBe(false);
  });

  it("today at a glance uses the current Cairo day and shows the time of the last order", async () => {
    const t = await service.getBreakdowns("7d", {}, new Date("2033-02-11T20:00:00Z")); // Cairo 22:00 on 02-11
    expect(t.today).toMatchObject({
      day: "2033-02-11",
      orders: 1,
      revenue: 300,
      lastOrderAt: "2033-02-11T10:00:00.000Z",
    });
    const quiet = await service.getBreakdowns("7d", {}, new Date("2033-02-20T10:00:00Z"));
    expect(quiet.today).toMatchObject({ orders: 0, revenue: 0, lastOrderAt: null });
  });

  it("an empty period gives empty lists, no NaN", async () => {
    const r = await service.getBreakdowns("custom", { from: "2033-01-01", to: "2033-01-03" }, NOW);
    expect(r.topProducts).toEqual([]);
    expect(r.topCities).toEqual([]);
    expect(r.paymentSplit).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/NaN|Infinity/);
  });

  it("'today' compares with the same elapsed hours of yesterday", async () => {
    await order("2033-02-14T08:00:00Z", { total: 100, city: "Cairo", item: { variantId: a.variantId, qty: 1 } }); // yesterday 10:00 Cairo: inside
    await order("2033-02-14T15:00:00Z", { total: 100, city: "Cairo", item: { variantId: a.variantId, qty: 4 } }); // yesterday 17:00: outside
    const r = await service.getBreakdowns("today", {}, new Date("2033-02-15T10:00:00Z")); // 12:00 Cairo
    expect(r.previous.until).toBe("12:00:00");
    expect(r.topProducts).toEqual([]); // nothing sold yet today
    await order("2033-02-15T08:00:00Z", { total: 100, city: "Cairo", item: { variantId: a.variantId, qty: 3 } }); // today 10:00 Cairo
    const r2 = await service.getBreakdowns("today", {}, new Date("2033-02-15T10:00:00Z"));
    expect(r2.topProducts.map((x) => [x.current, x.previous])).toEqual([[3, 1]]); // yesterday counts only 1 (not 5)
    expect(r2.topCities.map((x) => [x.current, x.previous])).toEqual([[100, 100]]); // not 200
  });
});
