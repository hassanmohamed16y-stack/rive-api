import { Prisma, ProductStatus } from "../generated/prisma/client";
import { ProductsService } from "./products.service";
import { buildProductOrderBy } from "./product-sort";
import { escapeLike, foldArabic } from "../common/utils/arabic-search";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/**
 * A term that matches every product must be answered by the database in one paged query, and the pages must be exactly what the earlier
 * "read the matching ids first, then page them" approach returned (same order, same content, same total).
 */
describeWithDatabase("Product search: broad and normal terms (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ProductsService(prisma as never, { record: jest.fn() } as never);
  const tag = `bt${Date.now()}`;
  const COUNT = 600;
  let categoryId = "";

  /** The previous implementation, kept here as the oracle: ids first (LIMIT 5000), then the usual filters, sort and page on them. */
  const previous = async (term: string, page: number, limit: number) => {
    const folded = escapeLike(foldArabic(term.trim()).replace(/[\u0000-\u001f]/g, ""));
    const matches = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "Product" WHERE "deletedAt" IS NULL AND "searchText" LIKE ${`%${folded}%`} LIMIT 5000`);
    const where: Prisma.ProductWhereInput = {
      deletedAt: null,
      status: { in: [ProductStatus.ACTIVE, ProductStatus.PUBLISHED] },
      id: { in: matches.map((m) => m.id) },
    };
    const [data, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: buildProductOrderBy(undefined, undefined),
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.product.count({ where }),
    ]);
    return { ids: data.map((p) => p.id), total };
  };
  const current = async (term: string, page: number, limit: number) => {
    const r = await service.findAll({ search: term }, { page, limit });
    return { ids: r.data.map((p: { id: string }) => p.id), total: r.meta.total };
  };

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `C ${tag}`, slug: `c-${tag}` } })).id;
    const rows = Array.from({ length: COUNT }, (_, i) => ({
      name: `${tag} ${["فستان", "إسدال", "عباية", "Shirt"][i % 4]} ${i}`,
      slug: `${tag}-${i}`,
      description: i % 50 === 0 ? `50% off_special \\ edition ${tag}` : `common description ${tag}`,
      categoryId,
      price: 100 + (i % 7) * 10,
      displayOrder: i % 5,
      status: ProductStatus.ACTIVE,
    }));
    await prisma.product.createMany({ data: rows });
  });
  afterAll(async () => {
    await prisma.product.deleteMany({ where: { slug: { startsWith: tag } } });
    await prisma.category.deleteMany({ where: { slug: `c-${tag}` } });
    await prisma.$disconnect();
  });

  it("B-01 a term that matches every product is paged by the database: right total, right page size, no id list", async () => {
    const first = await current(tag, 1, 24);
    expect(first.total).toBe(COUNT);
    expect(first.ids).toHaveLength(24);
    const last = await current(tag, 25, 24);
    expect(last.ids).toHaveLength(COUNT - 24 * 24);
  });

  it("B-02 every page of the broad term equals what the previous approach returned (order and content)", async () => {
    for (const page of [1, 2, 7, 25, 26]) {
      expect(await current(tag, page, 24)).toEqual(await previous(tag, page, 24));
    }
  });

  it.each(["فستان", "فُسْتَان", "اسدال", "عبايه", "shirt", "SHIRT", `${tag} فستان 4`, "غيرموجودة"])(
    "B-03 normal term %s: same pages and total as before",
    async (term) => {
      for (const page of [1, 2, 3]) {
        expect(await current(term, page, 20)).toEqual(await previous(term, page, 20));
      }
    },
  );

  it("B-04 wildcard characters in the term are matched literally", async () => {
    const percent = await current("50% off", 1, 50);
    expect(percent.total).toBe(Math.ceil(COUNT / 50));
    expect(percent).toEqual(await previous("50% off", 1, 50));
    expect((await current("off_special", 1, 50)).total).toBe(Math.ceil(COUNT / 50));
    expect((await current("off-special", 1, 50)).total).toBe(0); // "_" is not a wildcard
    expect((await current("%", 1, 50)).total).toBe(Math.ceil(COUNT / 50)); // only the "%" in the description
    expect((await current("\\ edition", 1, 50)).total).toBe(Math.ceil(COUNT / 50));
    expect(await current("_", 1, 50)).toEqual(await previous("_", 1, 50));
  });

  it("B-05 a search combines with the other filters before paging", async () => {
    const r = await service.findAll(
      { search: tag, minPrice: "150", sortBy: "price", sortOrder: "asc" },
      { page: 1, limit: 10 },
    );
    const expected = await prisma.product.count({ where: { slug: { startsWith: tag }, price: { gte: 150 } } });
    expect(r.meta.total).toBe(expected);
    expect(r.data.every((p: { price: unknown }) => Number(p.price) >= 150)).toBe(true);
  });
});
