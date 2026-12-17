import { NotFoundException } from "@nestjs/common";
import { ProductsService } from "./products.service";

/** A6: the old slug of a renamed product is remembered (unit tests with a fake Prisma). */
function make(
  opts: { currentSlug?: string; updatedSlug?: string; txFails?: boolean; found?: { slug: string } | null } = {},
) {
  const history = {
    deleteMany: jest.fn().mockReturnValue("del"),
    upsert: jest.fn().mockReturnValue("ups"),
  };
  const prisma: any = {
    product: {
      findUnique: jest.fn().mockResolvedValue({ price: 100, slug: opts.currentSlug ?? "old-slug" }),
      update: jest.fn().mockResolvedValue({ id: "p1", slug: opts.updatedSlug ?? "new-slug", price: 100 }),
      findFirst: jest.fn().mockResolvedValue(opts.found ?? null),
    },
    productSlugHistory: history,
    priceHistory: { create: jest.fn() },
    $transaction: jest.fn().mockImplementation(async () => {
      if (opts.txFails) throw new Error("db down");
      return [];
    }),
  };
  return { service: new ProductsService(prisma, { record: jest.fn() } as any), prisma };
}

describe("A6 product slug history", () => {
  it("SH-1 a changed slug stores the old one for this product and drops a history row that equals the new live slug", async () => {
    const { service, prisma } = make();
    await service.update("p1", { slug: "new-slug" });
    expect(prisma.productSlugHistory.deleteMany).toHaveBeenCalledWith({ where: { slug: "new-slug" } });
    expect(prisma.productSlugHistory.upsert).toHaveBeenCalledWith({
      where: { slug: "old-slug" },
      create: { productId: "p1", slug: "old-slug" },
      update: { productId: "p1" },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1); // both writes are one transaction
  });

  it("SH-2 an update that keeps the slug (or does not send one) stores nothing", async () => {
    const same = make({ currentSlug: "same", updatedSlug: "same" });
    await same.service.update("p1", { name: "x" });
    expect(same.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("SH-3 if remembering fails the owner's edit still succeeds (a warning is logged, nothing throws)", async () => {
    const { service } = make({ txFails: true });
    await expect(service.update("p1", { slug: "new-slug" })).resolves.toMatchObject({ slug: "new-slug" });
  });

  it("SH-4 the redirect lookup answers the CURRENT slug of a public product, 404 otherwise", async () => {
    const hit = make({ found: { slug: "new-slug" } });
    await expect(hit.service.findRedirectSlug("old-slug")).resolves.toEqual({ slug: "new-slug" });
    expect(hit.prisma.product.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ slugHistory: { some: { slug: "old-slug" } }, deletedAt: null }),
      }),
    );
    await expect(make({ found: null }).service.findRedirectSlug("nope")).rejects.toBeInstanceOf(NotFoundException);
  });
});
