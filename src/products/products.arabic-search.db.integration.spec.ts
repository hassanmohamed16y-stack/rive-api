import { ProductStatus } from "../generated/prisma/client";
import { ProductsService } from "./products.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** T9: spelling variants find each other against real PostgreSQL (the SQL fold and foldArabic must agree). */
describeWithDatabase("Product search folds Arabic spelling variants (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ProductsService(prisma as never, { record: jest.fn() } as never);
  const tag = `ar${Date.now()}`;
  let categoryId = "";
  const ids: string[] = [];
  const mk = async (name: string, extra: { description?: string } = {}) => {
    const p = await prisma.product.create({
      data: { name, slug: `${tag}-${ids.length}`, categoryId, price: 100, status: ProductStatus.ACTIVE, ...extra },
    });
    ids.push(p.id);
    return p.id;
  };
  const search = async (term: string) =>
    (await service.findAll({ search: term }, { page: 1, limit: 50 })).data.map((p: { id: string }) => p.id);

  let dress: string, esdal: string, size: string, latin: string, other: string;
  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `C ${tag}`, slug: `c-${tag}` } })).id;
    dress = await mk("فُسْتَان سهرة"); // with diacritics
    esdal = await mk("إسدال صلاة"); // hamza alef
    size = await mk("بلوزة مقاس ٣٨"); // taa-marbuta + Arabic-Indic digits
    latin = await mk("Red Linen Shirt", { description: "ناعمة جدًا" });
    other = await mk("حقيبة جلد");
  });
  afterAll(async () => {
    await prisma.product.deleteMany({ where: { id: { in: ids } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("a plain spelling finds a diacritized name", async () => {
    expect(await search("فستان")).toContain(dress);
  });
  it("a diacritized or stretched spelling finds a plain name", async () => {
    expect(await search("حَقِيبَة")).toContain(other);
    expect(await search("جـلـد")).toContain(other);
  });
  it("alef with and without hamza find each other", async () => {
    expect(await search("اسدال")).toContain(esdal);
    expect(await search("إسدال")).toContain(esdal);
  });
  it("taa-marbuta / haa and ASCII / Arabic-Indic digits find each other", async () => {
    expect(await search("بلوزه")).toContain(size);
    expect(await search("مقاس 38")).toContain(size);
    expect(await search("مقاس ٣٨")).toContain(size);
  });
  it("Latin search stays case-insensitive and also reads the description", async () => {
    expect(await search("RED linen")).toContain(latin);
    expect(await search("ناعمه")).toContain(latin);
  });
  it("a term that matches nothing returns nothing, and wildcards are literal", async () => {
    expect(await search("zzzz-no-match")).toEqual([]);
    expect(await search("%")).toEqual([]);
    expect(await search("_")).toEqual([]);
  });
  it("does not return products the search did not match", async () => {
    const r = await search("فستان");
    expect(r).not.toContain(other);
    expect(r).not.toContain(esdal);
  });
});
