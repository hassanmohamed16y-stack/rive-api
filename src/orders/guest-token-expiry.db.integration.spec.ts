import { NotFoundException } from "@nestjs/common";
import { hashGuestToken } from "../common/utils/order-ownership";
import { PaymentMethod, ProductStatus, Size } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import { createPrismaClient } from "../prisma/client-factory";

/** Guest token expiry on a real PostgreSQL (throwaway database only): a new order gets an expiry, an expired token is refused, a legacy NULL still works. */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("guest token expiry (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  } as any;
  const orders = new OrdersService(prisma as any, audit);
  const tag = `gte-${Date.now()}`;
  let zoneId = "",
    categoryId = "",
    productId = "",
    variantId = "",
    city = "";

  beforeAll(async () => {
    await prisma.$connect();
    const zone = await prisma.shippingZone.create({ data: { cityLabel: `City ${tag}`, price: 5, isActive: true } });
    zoneId = zone.id;
    city = zone.cityLabel;
    categoryId = (await prisma.category.create({ data: { name: tag, slug: tag } })).id;
    productId = (
      await prisma.product.create({
        data: { name: "P", slug: tag, categoryId, price: 10, status: ProductStatus.ACTIVE },
      })
    ).id;
    variantId = (
      await prisma.productVariant.create({ data: { productId, sku: tag, size: Size.M, price: 10, stock: 50 } })
    ).id;
  });
  afterAll(async () => {
    const found = await prisma.order.findMany({
      where: { items: { some: { productVariantId: variantId } } },
      select: { id: true },
    });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: found.map((o) => o.id) } } });
    await prisma.order.deleteMany({ where: { id: { in: found.map((o) => o.id) } } });
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.shippingZone.delete({ where: { id: zoneId } });
    await prisma.$disconnect();
  });

  const place = (key: string) =>
    orders.create({
      customerName: "Guest",
      customerEmail: "g@example.com",
      shippingAddress: "5 Nile St",
      shippingCity: city,
      // one phone per test: a phone keeps at most 3 unconfirmed guest COD orders open (P2-A-002)
      shippingPhone: `010123456${key.slice(-2)}`,
      paymentMethod: PaymentMethod.COD,
      idempotencyKey: key,
      items: [{ productVariantId: variantId, quantity: 1 }],
    } as any) as Promise<any>;

  it("X-01 a new guest order gets an expiry about 90 days ahead, and the token works", async () => {
    const created = await place("x01");
    const row = await prisma.order.findUniqueOrThrow({ where: { orderNumber: created.orderNumber } });
    const days = (row.guestAccessTokenExpiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
    await expect(
      orders.findOne(created.orderNumber, { guestAccessToken: created.guestAccessToken }),
    ).resolves.toMatchObject({ orderNumber: created.orderNumber });
  });

  it("X-02 once the expiry has passed the right token is refused (404), and an admin still sees the order", async () => {
    const created = await place("x02");
    await prisma.order.update({
      where: { orderNumber: created.orderNumber },
      data: { guestAccessTokenExpiresAt: new Date(Date.now() - 1000) },
    });
    await expect(
      orders.findOne(created.orderNumber, { guestAccessToken: created.guestAccessToken }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(orders.findOne(created.orderNumber, { roleName: "full_admin" })).resolves.toBeDefined();
  });

  it("X-03 P2-B-004: an order whose expiry is NULL is treated as expired (token refused)", async () => {
    const created = await place("x03");
    await prisma.order.update({
      where: { orderNumber: created.orderNumber },
      data: { guestAccessTokenExpiresAt: null },
    });
    await expect(
      orders.findOne(created.orderNumber, { guestAccessToken: created.guestAccessToken }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("X-04 an idempotent replay returns the same order with a fresh token (only a hash is stored); the old token stops working, the new one works, the expiry is unchanged", async () => {
    const a = await place("x04");
    const before = await prisma.order.findUniqueOrThrow({ where: { id: a.id } });
    const b = await place("x04");
    expect(b.id).toBe(a.id);
    expect(b.guestAccessToken).toMatch(/^[0-9a-f]{64}$/);
    expect(b.guestAccessToken).not.toBe(a.guestAccessToken);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: a.id } });
    expect(after.guestAccessTokenHash).toBe(hashGuestToken(b.guestAccessToken));
    expect(after.guestAccessTokenExpiresAt).toEqual(before.guestAccessTokenExpiresAt);
    await expect(orders.findOne(a.orderNumber, { guestAccessToken: a.guestAccessToken })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(orders.findOne(a.orderNumber, { guestAccessToken: b.guestAccessToken })).resolves.toMatchObject({
      id: a.id,
    });
  });

  it("X-05 the database holds the hash only: the plain token appears in no column of the order row", async () => {
    const a = await place("x05");
    const row = await prisma.order.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.guestAccessTokenHash).toBe(hashGuestToken(a.guestAccessToken));
    expect(JSON.stringify(row)).not.toContain(a.guestAccessToken);
  });
});
