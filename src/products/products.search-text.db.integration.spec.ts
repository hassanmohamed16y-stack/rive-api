import { ProductStatus } from "../generated/prisma/client";
import { ProductsService } from "./products.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** P4: search runs on the stored "searchText" (real PostgreSQL): fields never match across each other, updates keep it current, the index exists. */
describeWithDatabase("Product searchText (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ProductsService(prisma as never, { record: jest.fn() } as never);
  const tag = `st${Date.now()}`;
  let categoryId = "";
  const ids: string[] = [];
  const mk = async (name: string, extra: { description?: string; shortDescription?: string } = {}) => {
    const p = await prisma.product.create({
      data: { name, slug: `${tag}-${ids.length}`, categoryId, price: 100, status: ProductStatus.ACTIVE, ...extra },
    });
    ids.push(p.id);
    return p.id;
  };
  const search = async (term: string) =>
    (await service.findAll({ search: term }, { page: 1, limit: 50 })).data.map((p: { id: string }) => p.id);

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `C ${tag}`, slug: `c-${tag}` } })).id;
  });
  afterAll(async () => {
    await prisma.product.deleteMany({ where: { id: { in: ids } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("PS-4 a term cannot match across the name / description boundary", async () => {
    const a = await mk(`${tag} سروال`, { description: "قطن" });
    expect(await search(`${tag} سروال قطن`)).not.toContain(a);
    expect(await search(`${tag} سروال`)).toContain(a);
    expect(await search("قطن")).toContain(a);
  });
  it("PS-5 control characters in the typed term are dropped, not matched", async () => {
    const a = await mk(`${tag} جاكيت`, { description: "صوف" });
    // the typed separator is dropped (term becomes "جاكيتصوف"), so it can never reach across the stored name/description boundary
    expect(await search(`${tag} جاكيت\u001fصوف`)).not.toContain(a);
    expect(await search(`${tag} جاكيت`)).toContain(a);
  });
  it("PS-6 editing the name or description changes what is found, with no extra step", async () => {
    const a = await mk(`${tag} فستان`);
    expect(await search(`${tag} إسدال`)).not.toContain(a);
    await prisma.product.update({ where: { id: a }, data: { name: `${tag} اسدال` } });
    expect(await search(`${tag} إسدال`)).toContain(a);
    expect(await search(`${tag} فستان`)).not.toContain(a);
  });
  it("PS-7 the column cannot be written by the application, and the trigram index is there", async () => {
    await expect(
      prisma.$executeRawUnsafe(`UPDATE "Product" SET "searchText" = 'x' WHERE id = '${ids[0]}'`),
    ).rejects.toThrow();
    const idx = await prisma.$queryRaw<
      Array<{ indexdef: string }>
    >`SELECT indexdef FROM pg_indexes WHERE indexname = 'Product_searchText_trgm_idx'`;
    expect(idx[0]?.indexdef).toMatch(/gin_trgm_ops/);
  });
});
