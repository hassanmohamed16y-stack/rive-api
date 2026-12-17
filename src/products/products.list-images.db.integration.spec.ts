import { ProductStatus, Size } from "../generated/prisma/client";
import { ProductsService } from "./products.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** The public list must give every card a photo (and a hover photo), even when no image was flagged primary. */
describeWithDatabase("ProductsService.findAll images (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ProductsService(prisma as never, { record: jest.fn() } as never);
  const tag = `li${Date.now()}`;
  let categoryId = "";
  const productIds: string[] = [];

  async function product(slug: string, images: { url: string; isPrimary: boolean }[]) {
    const p = await prisma.product.create({
      data: {
        name: slug,
        slug: `${slug}-${tag}`,
        categoryId,
        price: 10,
        status: ProductStatus.ACTIVE,
        variants: { create: [{ sku: `${slug}-${tag}`, size: Size.M, price: 10, stock: 1 }] },
        images: { create: images },
      },
    });
    productIds.push(p.id);
    return p;
  }
  const listed = async (id: string) => {
    const res = await service.findAll({ search: undefined, category: `cat-${tag}` }, { page: 1, limit: 100 });
    return res.data.find((p) => p.id === id)!;
  };

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `Cat ${tag}`, slug: `cat-${tag}` } })).id;
  });
  afterAll(async () => {
    await prisma.productVariant.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.productImage.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("a product whose images were never flagged primary still lists its photo (it used to list none)", async () => {
    const p = await product("noprimary", [
      { url: "https://res.cloudinary.com/x/a.jpg", isPrimary: false },
      { url: "https://res.cloudinary.com/x/b.jpg", isPrimary: false },
    ]);
    const row = await listed(p.id);
    expect(row.images.length).toBe(2);
  });

  it("lists the primary photo first and at most two photos", async () => {
    const p = await product("withprimary", [
      { url: "https://res.cloudinary.com/x/1.jpg", isPrimary: false },
      { url: "https://res.cloudinary.com/x/2.jpg", isPrimary: true },
      { url: "https://res.cloudinary.com/x/3.jpg", isPrimary: false },
    ]);
    const row = await listed(p.id);
    expect(row.images).toHaveLength(2);
    expect(row.images[0].url).toBe("https://res.cloudinary.com/x/2.jpg");
    expect(row.images[0].isPrimary).toBe(true);
  });

  it("a product with no images lists an empty array", async () => {
    const p = await product("noimages", []);
    expect((await listed(p.id)).images).toEqual([]);
  });
});
