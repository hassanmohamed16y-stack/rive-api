import { BadRequestException } from "@nestjs/common";
import { OrderStatus, PaymentMethod, ProductStatus, Size } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * P3 batch 3.3 (P2-A-002, P2b-S1-007) on a real PostgreSQL (throwaway database only): a guest COD order expires
 * and gives back its stock and coupon use; its confirmation messages are written only when staff confirm it;
 * one phone cannot keep more than three such orders open.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("P3-3 guest COD expiry, no message before confirmation, per-phone cap (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  } as any;
  const outbox = { dispatchDue: jest.fn().mockResolvedValue({}) } as any;
  const orders = new OrdersService(prisma as any, audit, undefined, undefined, undefined, undefined, outbox);
  const tag = `g33-${Date.now()}`;
  let zoneId = "",
    categoryId = "",
    productId = "",
    variantId = "",
    couponId = "",
    city = "";
  let phoneSeq = 0;
  const nextPhone = () => `0101${String(Date.now() % 10_000).padStart(4, "0")}${String(++phoneSeq).padStart(3, "0")}`;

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
      await prisma.productVariant.create({ data: { productId, sku: tag, size: Size.M, price: 10, stock: 100 } })
    ).id;
    couponId = (
      await prisma.coupon.create({ data: { code: tag.toUpperCase(), type: "FIXED", value: 1, usageLimit: 50 } })
    ).id;
  });
  afterAll(async () => {
    const found = await prisma.order.findMany({
      where: { items: { some: { productVariantId: variantId } } },
      select: { id: true },
    });
    const ids = found.map((o) => o.id);
    await prisma.notificationOutbox.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } }).catch(() => undefined);
    await prisma.order.deleteMany({ where: { id: { in: ids } } });
    await prisma.coupon.delete({ where: { id: couponId } });
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.shippingZone.delete({ where: { id: zoneId } });
    await prisma.$disconnect();
  });

  const place = (phone: string, extra: Record<string, unknown> = {}) =>
    orders.create({
      customerName: "Guest",
      customerEmail: "g@example.com",
      shippingAddress: "5 Nile St",
      shippingCity: city,
      shippingPhone: phone,
      paymentMethod: PaymentMethod.COD,
      items: [{ productVariantId: variantId, quantity: 2 }],
      ...extra,
    } as any) as Promise<any>;
  const stock = async () => (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stock;

  it("G33-1 the expiry job gives back the stock and the coupon use of a lapsed guest COD order", async () => {
    const stockBefore = await stock();
    const created = await place(nextPhone(), { couponCode: tag.toUpperCase() });
    expect(await stock()).toBe(stockBefore - 2);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: couponId } })).usageCount).toBe(1);
    const row = await prisma.order.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.reservationExpiresAt).not.toBeNull();
    // time passes
    await prisma.order.update({
      where: { id: created.id },
      data: { reservationExpiresAt: new Date(Date.now() - 1000) },
    });
    await orders.expirePendingReservations();
    expect((await prisma.order.findUniqueOrThrow({ where: { id: created.id } })).status).toBe(OrderStatus.EXPIRED);
    expect(await stock()).toBe(stockBefore);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: couponId } })).usageCount).toBe(0);
  });

  it("G33-2 no customer message is written at creation; staff confirming the order writes it (once), and the order no longer expires", async () => {
    const created = await place(nextPhone());
    expect(await prisma.notificationOutbox.count({ where: { orderId: created.id } })).toBe(0);
    await orders.transitionStatus(created.id, OrderStatus.CONFIRMED, undefined);
    const rows = await prisma.notificationOutbox.findMany({ where: { orderId: created.id } });
    expect(rows.map((r) => `${r.type}/${r.channel}`).sort()).toEqual([
      "order_created/whatsapp",
      "order_created_email/email",
    ]);
    // staff-confirmed: the hold no longer applies
    await prisma.order.update({
      where: { id: created.id },
      data: { reservationExpiresAt: new Date(Date.now() - 1000) },
    });
    await orders.expirePendingReservations();
    expect((await prisma.order.findUniqueOrThrow({ where: { id: created.id } })).status).toBe(OrderStatus.CONFIRMED);
  });

  it("G33-3 one phone number cannot keep more than three guest COD orders open; another phone is not affected", async () => {
    const phone = nextPhone();
    await place(phone);
    await place(phone);
    await place(phone);
    await expect(place(phone)).rejects.toBeInstanceOf(BadRequestException);
    await expect(place(nextPhone())).resolves.toBeDefined();
    // a cancelled order stops counting
    const open = await prisma.order.findFirstOrThrow({
      where: { shippingPhone: { endsWith: phone.slice(1) }, status: "PENDING" },
    });
    await orders.transitionStatus(open.id, OrderStatus.CANCELLED, undefined);
    await expect(place(phone)).resolves.toBeDefined();
  });
});
