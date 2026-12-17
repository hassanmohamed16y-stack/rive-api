import { createPrismaClient } from "../prisma/client-factory";
import { PushService } from "./push.service";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** R3 on real PostgreSQL: one "low stock" notification per downward crossing, product name and quantity only. */
describeWithDatabase("PushService.checkLowStock (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new PushService(prisma as never);
  const tag = `ls${Date.now()}`;
  let productId = "";
  const categoryIds: string[] = [];
  let variantId = "";
  let t = Date.parse("2030-01-01T10:00:00Z");
  const mine = () =>
    prisma.adminNotification.findMany({
      where: { sourceKey: { startsWith: `lowstock:${variantId}:` } },
      orderBy: { createdAt: "asc" },
    });
  const tick = () => service.checkLowStock(new Date((t += 60_000)));

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.alertSettings.upsert({
      where: { id: "default" },
      update: { lowStockThreshold: 5, lowStockAlertsEnabled: true },
      create: { id: "default", lowStockThreshold: 5, alertEmails: [] },
    });
    const categoryId = (await prisma.category.create({ data: { name: `LS ${tag}`, slug: `ls-${tag}` } })).id;
    categoryIds.push(categoryId);
    productId = (
      await prisma.product.create({ data: { name: `قميص ${tag}`, slug: `p-${tag}`, categoryId, price: 100 } })
    ).id;
    variantId = (await prisma.productVariant.create({ data: { productId, sku: `${tag}-A`, price: 100, stock: 20 } }))
      .id;
  });
  afterAll(async () => {
    await prisma.adminNotification.deleteMany({ where: { sourceKey: { startsWith: `lowstock:${variantId}:` } } });
    await prisma.product.deleteMany({ where: { id: productId } });
    await prisma.category.deleteMany({ where: { id: { in: categoryIds } } });
    await prisma.$disconnect();
  });

  it("is silent while the stock is above the threshold", async () => {
    await tick();
    expect(await mine()).toHaveLength(0);
  });

  it("announces once when the stock falls to the threshold, with the product name and the quantity only", async () => {
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 5 } });
    await tick();
    const rows = await mine();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "stock.low", permission: "products.view", body: "المتبقي: 5" });
    expect(rows[0].title).toContain(`قميص ${tag}`);
    expect(JSON.stringify(rows[0])).not.toMatch(/phone|email|customer|@/i);
  });

  it("does NOT announce again on later orders while it stays low", async () => {
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 3 } });
    await tick();
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 0 } });
    await tick();
    await tick();
    expect(await mine()).toHaveLength(1);
  });

  it("announces again after a restock above the threshold and a new fall (a new crossing)", async () => {
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 30 } });
    await tick();
    expect(await prisma.lowStockAlertState.count({ where: { variantId } })).toBe(0);
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 4 } });
    await tick();
    const rows = await mine();
    expect(rows).toHaveLength(2);
    expect(rows[1].body).toBe("المتبقي: 4");
  });

  it("with the switch off it stays quiet but remembers, so switching on later does not announce old news", async () => {
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 30 } });
    await tick();
    await prisma.alertSettings.update({ where: { id: "default" }, data: { lowStockAlertsEnabled: false } });
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 2 } });
    await tick();
    await prisma.alertSettings.update({ where: { id: "default" }, data: { lowStockAlertsEnabled: true } });
    await tick();
    expect(await mine()).toHaveLength(2);
  });

  it("ignores unavailable variants", async () => {
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 30 } });
    await tick();
    await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 1, isAvailable: false } });
    await tick();
    expect(await mine()).toHaveLength(2);
  });
});
