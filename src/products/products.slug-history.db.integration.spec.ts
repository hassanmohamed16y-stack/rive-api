import { ProductStatus } from "../generated/prisma/client";
import { NotFoundException } from "@nestjs/common";
import { ProductsService } from "./products.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** A6 against real PostgreSQL: rename, redirect, live slug wins, hidden products never redirect, cascade on delete. */
describeWithDatabase("Product slug history (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ProductsService(prisma as never, { record: jest.fn() } as never);
  const tag = `sh${Date.now()}`;
  let categoryId = "";
  const ids: string[] = [];
  const mk = async (slug: string, status: ProductStatus = ProductStatus.ACTIVE) => {
    const p = await prisma.product.create({ data: { name: slug, slug, categoryId, price: 100, status } });
    ids.push(p.id);
    return p.id;
  };

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `C ${tag}`, slug: `c-${tag}` } })).id;
  });
  afterAll(async () => {
    await prisma.product.deleteMany({ where: { id: { in: ids } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("SH-5 renaming twice: both old slugs answer the newest slug", async () => {
    const id = await mk(`${tag}-a`);
    await service.update(id, { slug: `${tag}-b` });
    await service.update(id, { slug: `${tag}-c` });
    await expect(service.findRedirectSlug(`${tag}-a`)).resolves.toEqual({ slug: `${tag}-c` });
    await expect(service.findRedirectSlug(`${tag}-b`)).resolves.toEqual({ slug: `${tag}-c` });
  });

  it("SH-6 renaming back to an old slug removes it from the history (the live slug wins)", async () => {
    const id = await mk(`${tag}-d`);
    await service.update(id, { slug: `${tag}-e` });
    await service.update(id, { slug: `${tag}-d` });
    await expect(service.findRedirectSlug(`${tag}-d`)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.findRedirectSlug(`${tag}-e`)).resolves.toEqual({ slug: `${tag}-d` });
  });

  it("SH-7 an old slug taken over by another product moves to it (unique slug, no crash)", async () => {
    const first = await mk(`${tag}-f`);
    await service.update(first, { slug: `${tag}-g` });
    const second = await mk(`${tag}-h`);
    await service.update(second, { slug: `${tag}-f` });
    await service.update(second, { slug: `${tag}-i` });
    await expect(service.findRedirectSlug(`${tag}-f`)).resolves.toEqual({ slug: `${tag}-i` });
  });

  it("SH-8 a draft or deleted product never redirects", async () => {
    const id = await mk(`${tag}-j`);
    await service.update(id, { slug: `${tag}-k` });
    await prisma.product.update({ where: { id }, data: { status: ProductStatus.DRAFT } });
    await expect(service.findRedirectSlug(`${tag}-j`)).rejects.toBeInstanceOf(NotFoundException);
    await prisma.product.update({ where: { id }, data: { status: ProductStatus.ACTIVE, deletedAt: new Date() } });
    await expect(service.findRedirectSlug(`${tag}-j`)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("SH-9 deleting the product deletes its history (cascade)", async () => {
    const id = await mk(`${tag}-l`);
    await service.update(id, { slug: `${tag}-m` });
    await prisma.product.delete({ where: { id } });
    ids.splice(ids.indexOf(id), 1);
    expect(await prisma.productSlugHistory.count({ where: { slug: `${tag}-l` } })).toBe(0);
  });
});
