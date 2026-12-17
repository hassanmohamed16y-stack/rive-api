import { OrderStatus, ProductStatus, Size } from "../generated/prisma/client";
import { AdminDashboardService } from "./admin-dashboard.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-035 on real PostgreSQL: only orders that are actual sales feed the top-products ranking. */
describeWithDatabase("AdminDashboardService.getTopProducts (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AdminDashboardService(prisma as never);
  const tag = `tp${Date.now()}`;
  let categoryId = "";
  let productId = "";
  let variantId = "";
  const orderIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `TP ${tag}`, slug: `tp-${tag}` } })).id;
    productId = (
      await prisma.product.create({
        data: { name: "TP product", slug: `tp-p-${tag}`, categoryId, price: 10, status: ProductStatus.ACTIVE },
      })
    ).id;
    variantId = (
      await prisma.productVariant.create({ data: { productId, sku: `TP-${tag}`, size: Size.M, price: 10, stock: 100 } })
    ).id;
    const mk = async (status: OrderStatus, quantity: number) => {
      const o = await prisma.order.create({
        data: {
          orderNumber: `RIV-${tag}-${orderIds.length}`,
          totalAmount: quantity * 10,
          status,
          items: { create: [{ productVariantId: variantId, quantity, unitPrice: 10, totalPrice: quantity * 10 }] },
        },
      });
      orderIds.push(o.id);
    };
    await mk(OrderStatus.DELIVERED, 2);
    await mk(OrderStatus.SHIPPED, 3);
    for (const st of [OrderStatus.PENDING, OrderStatus.CANCELLED, OrderStatus.EXPIRED, OrderStatus.REFUNDED])
      await mk(st, 50);
  });
  afterAll(async () => {
    await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("counts 5 sold units (DELIVERED + SHIPPED), not the 200 units on pending / cancelled / expired / refunded orders", async () => {
    const top = await service.getTopProducts(50);
    const row = top.find((t) => t.variantId === variantId);
    expect(row?.totalQuantitySold).toBe(5);
    expect(row?.totalRevenue).toBe(50);
  });
});
