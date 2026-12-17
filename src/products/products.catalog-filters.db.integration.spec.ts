import { ProductStatus, Size } from "../generated/prisma/client";
import { ProductsService } from "./products.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-037: the discount and in-stock filters run in the database BEFORE pagination (real PostgreSQL). */
describeWithDatabase("ProductsService.findAll hasDiscount / inStockOnly (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ProductsService(prisma as never, { record: jest.fn() } as never);
  const tag = `cf${Date.now()}`;
  let categoryId = "";
  const productIds: string[] = [];

  async function product(
    n: number,
    opts: { price: number; compareAtPrice?: number | null; stock: number; isAvailable?: boolean },
  ) {
    const p = await prisma.product.create({
      data: {
        name: `p${n}`,
        slug: `p${n}-${tag}`,
        categoryId,
        price: opts.price,
        compareAtPrice: opts.compareAtPrice ?? null,
        status: ProductStatus.ACTIVE,
        // oldest first so the unfiltered order is deterministic
        createdAt: new Date(2026, 0, 1, 0, 0, n),
        variants: {
          create: [
            {
              sku: `p${n}-${tag}`,
              size: Size.M,
              price: opts.price,
              stock: opts.stock,
              isAvailable: opts.isAvailable ?? true,
            },
          ],
        },
      },
    });
    productIds.push(p.id);
    return p;
  }
  const list = (filters: Record<string, string>, page: number, limit: number) =>
    service.findAll({ category: `cat-${tag}`, sortBy: "createdAt", sortOrder: "asc", ...filters }, { page, limit });

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `Cat ${tag}`, slug: `cat-${tag}` } })).id;
    // 1..9: no discount / out of stock; 10 and 11: the only discounted (compare > price) and in-stock products
    for (let n = 1; n <= 9; n++) await product(n, { price: 100, compareAtPrice: n % 2 ? 100 : 80, stock: 0 }); // equal or LOWER compare price = not a discount
    await product(10, { price: 100, compareAtPrice: 150, stock: 3 });
    await product(11, { price: 50, compareAtPrice: 70, stock: 1 });
    await product(12, { price: 60, compareAtPrice: 90, stock: 2, isAvailable: false }); // discounted, but its only variant is unavailable
  });
  afterAll(async () => {
    await prisma.productVariant.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("hasDiscount means compareAtPrice > price, and matches on a later page are not lost to an empty first page", async () => {
    const page1 = await list({ hasDiscount: "true" }, 1, 2);
    expect(page1.meta.total).toBe(3); // 10, 11, 12 (not the equal / lower compare prices)
    expect(page1.data.map((p) => p.name)).toEqual(["p10", "p11"]);
    const page2 = await list({ hasDiscount: "true" }, 2, 2);
    expect(page2.data.map((p) => p.name)).toEqual(["p12"]);
    // the old behaviour (paginate first, filter later) would have returned an empty first page of 2 out of 12 products
    const all = await list({}, 1, 2);
    expect(all.data.map((p) => p.name)).not.toEqual(["p10", "p11"]);
  });

  it("A7: the generated column follows price edits: a product enters and leaves the discounted set when its prices change", async () => {
    const p10 = await prisma.product.findFirstOrThrow({ where: { name: "p10" } });
    const before = (await list({ hasDiscount: "true" }, 1, 10)).meta.total;
    await prisma.product.update({ where: { id: p10.id }, data: { compareAtPrice: null } });
    expect((await list({ hasDiscount: "true" }, 1, 10)).meta.total).toBe(before - 1);
    await prisma.product.update({ where: { id: p10.id }, data: { compareAtPrice: 1000, price: 10 } });
    expect((await list({ hasDiscount: "true" }, 1, 10)).meta.total).toBe(before);
    // equal prices are not a discount
    await prisma.product.update({ where: { id: p10.id }, data: { compareAtPrice: 10 } });
    expect((await list({ hasDiscount: "true" }, 1, 10)).meta.total).toBe(before - 1);
    await prisma.product.update({ where: { id: p10.id }, data: { price: 100, compareAtPrice: 150 } }); // back to the fixture
  });

  it("A7: a soft-deleted discounted product is not listed", async () => {
    const p11 = await prisma.product.findFirstOrThrow({ where: { name: "p11" } });
    await prisma.product.update({ where: { id: p11.id }, data: { deletedAt: new Date() } });
    const names = (await list({ hasDiscount: "true" }, 1, 10)).data.map((p) => p.name);
    expect(names).not.toContain("p11");
    await prisma.product.update({ where: { id: p11.id }, data: { deletedAt: null } });
  });

  it("inStockOnly keeps products with an available variant in stock; total and pages come from the filtered set", async () => {
    const res = await list({ inStockOnly: "true" }, 1, 1);
    expect(res.meta.total).toBe(2); // 10 and 11 (9 have no stock, 12 is unavailable)
    expect(res.meta.totalPages).toBe(2);
    expect(res.data.map((p) => p.name)).toEqual(["p10"]);
    expect((await list({ inStockOnly: "true" }, 2, 1)).data.map((p) => p.name)).toEqual(["p11"]);
  });

  it("both filters combine", async () => {
    const res = await list({ hasDiscount: "true", inStockOnly: "true" }, 1, 10);
    expect(res.data.map((p) => p.name)).toEqual(["p10", "p11"]);
    expect(res.meta.total).toBe(2);
  });

  it("no product matches: an empty page with total 0", async () => {
    await prisma.productVariant.updateMany({ where: { productId: { in: productIds } }, data: { stock: 0 } });
    const res = await list({ inStockOnly: "true" }, 1, 10);
    expect(res.data).toEqual([]);
    expect(res.meta.total).toBe(0);
  });
});
