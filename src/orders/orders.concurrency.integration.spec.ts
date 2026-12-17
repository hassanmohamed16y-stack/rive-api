import { ProductStatus, Size } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("OrdersService PostgreSQL concurrency", () => {
  const prisma = createPrismaClient();
  const service = new OrdersService(
    prisma as any,
    { record: jest.fn().mockResolvedValue(undefined), recordStrict: jest.fn().mockResolvedValue(undefined) } as any,
  );
  let variantId: string;
  let categoryId: string;
  let productId: string;
  let shippingZoneId: string;

  beforeAll(async () => {
    await prisma.$connect();
    // Card (ONLINE) orders need both switches on: the server gate and the business setting.
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
    await prisma.siteSettings.upsert({
      where: { id: "default" },
      update: { cardPaymentEnabled: true },
      create: { id: "default", cardPaymentEnabled: true },
    });
    const zone = await prisma.shippingZone.create({
      data: {
        cityLabel: `Concurrency City ${Date.now()}`,
        price: 5,
        isActive: true,
      },
    });
    shippingZoneId = zone.id;
    const category = await prisma.category.create({
      data: {
        name: `Concurrency ${Date.now()}`,
        slug: `concurrency-${Date.now()}`,
      },
    });
    categoryId = category.id;
    const product = await prisma.product.create({
      data: {
        name: "Concurrency test product",
        slug: `concurrency-product-${Date.now()}`,
        categoryId,
        price: 10,
        status: ProductStatus.ACTIVE,
      },
    });
    productId = product.id;
    const variant = await prisma.productVariant.create({
      data: {
        productId,
        sku: `CONCURRENCY-${Date.now()}`,
        size: Size.S,
        price: 10,
        stock: 1,
      },
    });
    variantId = variant.id;
  });

  const couponIds: string[] = [];

  async function makeVariant(stock: number) {
    const variant = await prisma.productVariant.create({
      data: {
        productId,
        sku: `CONCURRENCY-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        size: Size.M,
        price: 10,
        stock,
      },
    });
    return variant.id;
  }

  async function orderFor(
    items: { productVariantId: string; quantity: number }[],
    extra: Record<string, unknown> = {},
  ) {
    const zone = await prisma.shippingZone.findUniqueOrThrow({
      where: { id: shippingZoneId },
    });
    return {
      customerName: "Test Customer",
      customerEmail: "concurrency@example.com",
      shippingAddress: "12 Test Street, Apartment 4",
      shippingCity: zone.cityLabel,
      shippingPhone: "01000000000",
      items,
      ...extra,
    };
  }

  afterAll(async () => {
    const orders = await prisma.order.findMany({
      where: { items: { some: { productVariant: { productId } } } },
      select: { id: true },
    });
    await prisma.orderItem.deleteMany({
      where: { orderId: { in: orders.map((order) => order.id) } },
    });
    await prisma.order.deleteMany({
      where: { id: { in: orders.map((order) => order.id) } },
    });
    if (couponIds.length) {
      await prisma.coupon.deleteMany({ where: { id: { in: couponIds } } });
    }
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    if (shippingZoneId) {
      await prisma.shippingZone.delete({ where: { id: shippingZoneId } });
    }
    await prisma.$disconnect();
  });

  it("allows exactly one simultaneous reservation when only one unit exists", async () => {
    const zone = await prisma.shippingZone.findUniqueOrThrow({
      where: { id: shippingZoneId },
    });
    const order = {
      customerName: "Test Customer",
      customerEmail: "concurrency@example.com",
      shippingAddress: "12 Test Street, Apartment 4",
      shippingCity: zone.cityLabel,
      shippingPhone: "01000000000",
      items: [{ productVariantId: variantId, quantity: 1 }],
    };

    const results = await Promise.allSettled([service.create(order), service.create(order)]);
    const variant = await prisma.productVariant.findUniqueOrThrow({
      where: { id: variantId },
    });
    const orders = await prisma.order.findMany({
      where: { items: { some: { productVariantId: variantId } } },
    });

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(variant.stock).toBe(0);
    expect(orders).toHaveLength(1);
  });

  it("sells exactly the units in stock when ten buyers race for three", async () => {
    const id = await makeVariant(3);
    const order = await orderFor([{ productVariantId: id, quantity: 1 }]);

    const results = await Promise.allSettled(Array.from({ length: 10 }, () => service.create(order)));
    const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id } });
    const orders = await prisma.order.count({
      where: { items: { some: { productVariantId: id } } },
    });

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(7);
    expect(variant.stock).toBe(0);
    expect(orders).toBe(3);
  });

  it("rolls back the whole order when one item is out of stock", async () => {
    const inStock = await makeVariant(5);
    const soldOut = await makeVariant(0);
    const order = await orderFor([
      { productVariantId: inStock, quantity: 2 },
      { productVariantId: soldOut, quantity: 1 },
    ]);

    await expect(service.create(order)).rejects.toBeDefined();

    const first = await prisma.productVariant.findUniqueOrThrow({ where: { id: inStock } });
    const orders = await prisma.order.count({
      where: { items: { some: { productVariantId: { in: [inStock, soldOut] } } } },
    });
    expect(first.stock).toBe(5);
    expect(orders).toBe(0);
  });

  it("lets a single-use coupon be used only once under concurrent checkouts", async () => {
    const id = await makeVariant(10);
    const coupon = await prisma.coupon.create({
      data: {
        code: `ONCE${Date.now()}`,
        type: "FIXED",
        value: 1,
        usageLimit: 1,
        isActive: true,
      },
    });
    couponIds.push(coupon.id);
    const order = await orderFor([{ productVariantId: id, quantity: 1 }], {
      couponCode: coupon.code,
    });

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.create(order)));
    const after = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id } });
    const ok = results.filter((r) => r.status === "fulfilled").length;

    expect(ok).toBe(1);
    expect(after.usageCount).toBe(1);
    // Failed checkouts must give their reserved stock back.
    expect(variant.stock).toBe(10 - ok);
  });

  it("never ends up paid with its stock returned when payment and cancel race", async () => {
    // Repeat to make the interleaving likely; each round is one order and one unit.
    for (let round = 0; round < 15; round += 1) {
      const id = await makeVariant(1);
      const created = await service.create(await orderFor([{ productVariantId: id, quantity: 1 }]));
      await Promise.allSettled([service.markPaid(created.id), service.cancelByOrderNumber(created.orderNumber)]);
      const after = await prisma.order.findUniqueOrThrow({ where: { id: created.id } });
      const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id } });
      if (after.status === "PAID") {
        expect(variant.stock).toBe(0);
      } else {
        expect(after.status).toBe("CANCELLED");
        expect(variant.stock).toBe(1);
      }
    }
  });

  it("COUP-01: a once-per-customer coupon cannot be used twice by parallel checkouts on different products", async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `PERCUST${Date.now()}`,
        type: "FIXED",
        value: 1,
        usagePerCustomer: 1,
        isActive: true,
      },
    });
    couponIds.push(coupon.id);
    // Different variants: no shared stock row serializes the requests, which is what hid this race.
    const variants = await Promise.all(Array.from({ length: 12 }, () => makeVariant(5)));
    const phone = "01099999999";
    const results = await Promise.allSettled(
      variants.map(async (variantId) =>
        service.create(
          await orderFor([{ productVariantId: variantId, quantity: 1 }], {
            couponCode: coupon.code,
            shippingPhone: phone,
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const used = await prisma.order.count({ where: { couponId: coupon.id } });
    expect(used).toBe(1);
  });

  const perCustomerCoupon = async (tag: string) => {
    const coupon = await prisma.coupon.create({
      data: { code: `PERMAIL${tag}${Date.now()}`, type: "FIXED", value: 1, usagePerCustomer: 1, isActive: true },
    });
    couponIds.push(coupon.id);
    return coupon;
  };

  it("COUP-02: a different phone number alone does not get a second use (same mailbox, written differently)", async () => {
    const coupon = await perCustomerCoupon("A");
    const v1 = await makeVariant(5);
    const v2 = await makeVariant(5);
    const v3 = await makeVariant(5);
    const first = await orderFor([{ productVariantId: v1, quantity: 1 }], {
      couponCode: coupon.code,
      shippingPhone: "01011111111",
      customerEmail: "Shopper@Example.com",
    });
    await service.create(first);
    for (const [variant, phone, email] of [
      [v2, "01022222222", "shopper@example.com"],
      [v3, "01033333333", "shopper+second@example.com"],
    ] as const) {
      await expect(
        service.create(
          await orderFor([{ productVariantId: variant, quantity: 1 }], {
            couponCode: coupon.code,
            shippingPhone: phone,
            customerEmail: email,
          }),
        ),
      ).rejects.toThrow("Coupon customer usage limit reached");
    }
    const stored = await prisma.order.findFirstOrThrow({ where: { couponId: coupon.id } });
    expect(stored.customerEmailKey).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.customerEmailKey).not.toContain("shopper");
  });

  it("COUP-03: a different phone AND a different e-mail is a different customer", async () => {
    const coupon = await perCustomerCoupon("B");
    const [v1, v2] = [await makeVariant(5), await makeVariant(5)];
    await service.create(
      await orderFor([{ productVariantId: v1, quantity: 1 }], {
        couponCode: coupon.code,
        shippingPhone: "01044444444",
        customerEmail: "one@example.com",
      }),
    );
    await service.create(
      await orderFor([{ productVariantId: v2, quantity: 1 }], {
        couponCode: coupon.code,
        shippingPhone: "01055555555",
        customerEmail: "two@example.com",
      }),
    );
    expect(await prisma.order.count({ where: { couponId: coupon.id } })).toBe(2);
  });

  it("COUP-04: parallel checkouts with different phones but one mailbox use the coupon once", async () => {
    const coupon = await perCustomerCoupon("C");
    const variants = await Promise.all(Array.from({ length: 10 }, () => makeVariant(5)));
    const results = await Promise.allSettled(
      variants.map(async (variantId, i) =>
        service.create(
          await orderFor([{ productVariantId: variantId, quantity: 1 }], {
            couponCode: coupon.code,
            shippingPhone: `0106000000${i}`,
            customerEmail: i % 2 ? `racer+${i}@example.com` : "RACER@example.com",
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.order.count({ where: { couponId: coupon.id } })).toBe(1);
  });
});
