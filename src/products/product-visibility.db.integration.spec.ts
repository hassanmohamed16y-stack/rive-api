import { ProductStatus, Size } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { BundlesService } from "../bundles/bundles.service";
import { WishlistService } from "../wishlist/wishlist.service";
import { ProductsService } from "./products.service";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-050 / 051 on real PostgreSQL, with the production soft-delete middleware: one visibility rule for every public read. */
describeWithDatabase("Public product visibility (real PostgreSQL)", () => {
  const prisma = new PrismaService();
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  } as never;
  const tag = `vis${Date.now()}`;
  const ids: Record<string, string> = {};
  let customerId = "";
  let bundleOk = "";
  let bundleBroken = "";

  beforeAll(async () => {
    await prisma.onModuleInit();
    const categoryId = (await prisma.category.create({ data: { name: tag, slug: tag } })).id;
    for (const [key, status, deleted] of [
      ["live", ProductStatus.ACTIVE, false],
      ["draft", ProductStatus.DRAFT, false],
      ["gone", ProductStatus.ACTIVE, true],
    ] as const) {
      const p = await prisma.product.create({
        data: { name: `${tag}-${key}`, slug: `${tag}-${key}`, categoryId, price: 10, status },
      });
      await prisma.productVariant.create({
        data: { productId: p.id, sku: `${tag}-${key}`, size: Size.M, price: 10, stock: 5 },
      });
      ids[key] = p.id;
      if (deleted) await prisma.product.update({ where: { id: p.id }, data: { deletedAt: new Date() } });
    }
    customerId = (
      await prisma.user.create({
        data: { email: `${tag}@example.test`, fullName: "c", passwordHash: "x", role: "CUSTOMER" },
      })
    ).id;
    for (const k of Object.keys(ids)) await prisma.wishlistItem.create({ data: { customerId, productId: ids[k] } });
    bundleOk = (
      await prisma.bundle.create({
        data: { name: `${tag}-ok`, productIds: [ids.live], bundlePrice: 5, isActive: true },
      })
    ).id;
    bundleBroken = (
      await prisma.bundle.create({
        data: { name: `${tag}-bad`, productIds: [ids.live, ids.gone], bundlePrice: 5, isActive: true },
      })
    ).id;
  });
  afterAll(async () => {
    await prisma.bundle.deleteMany({ where: { id: { in: [bundleOk, bundleBroken] } } });
    await prisma.wishlistItem.deleteMany({ where: { customerId } });
    await prisma.user.deleteMany({ where: { id: customerId } });
    await prisma.$executeRaw`DELETE FROM "ProductVariant" WHERE "sku" LIKE ${tag + "%"}`;
    await prisma.$executeRaw`DELETE FROM "Product" WHERE "slug" LIKE ${tag + "%"}`;
    await prisma.category.deleteMany({ where: { slug: tag } });
    await prisma.$disconnect();
  });

  it("the public catalog list and the product page show only the live product", async () => {
    const products = new ProductsService(prisma, audit);
    const list = await products.findAll({ search: tag }, { page: 1, limit: 50 });
    expect(list.data.map((p) => p.slug)).toEqual([`${tag}-live`]);
    // a public caller cannot ask for drafts
    const asked = await products.findAll({ search: tag, status: ProductStatus.DRAFT }, { page: 1, limit: 50 });
    expect(asked.data.map((p) => p.slug)).toEqual([`${tag}-live`]);
    await expect(products.findOneBySlug(`${tag}-draft`)).rejects.toThrow("was not found");
    await expect(products.findOneBySlug(`${tag}-gone`)).rejects.toThrow("was not found");
    await expect(products.findOneBySlug(`${tag}-live`)).resolves.toMatchObject({ slug: `${tag}-live` });
  });

  it("the wishlist shows only live products (051) and refuses to add a hidden one", async () => {
    const wishlist = new WishlistService(prisma);
    const items = await wishlist.getWishlist(customerId);
    expect(items.map((i) => i.productId)).toEqual([ids.live]);
    await expect(wishlist.addToWishlist(customerId, ids.draft)).rejects.toThrow("was not found");
  });

  it("a bundle containing a deleted product disappears from the public list and detail", async () => {
    const bundles = new BundlesService(prisma, audit);
    const list = await bundles.findAllPublic({ page: 1, limit: 100 });
    const names = list.data.map((b) => b.name);
    expect(names).toContain(`${tag}-ok`);
    expect(names).not.toContain(`${tag}-bad`);
    await expect(bundles.findOnePublic(bundleBroken)).rejects.toThrow("was not found");
    await expect(bundles.findOnePublic(bundleOk)).resolves.toMatchObject({ id: bundleOk });
  });
});
