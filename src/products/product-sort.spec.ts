import { ValidationPipe } from "@nestjs/common";
import { ProductStatus } from "../generated/prisma/client";
import { ListProductsQueryDto } from "./dto/list-products-query.dto";
import { DEFAULT_PRODUCT_ORDER, PRODUCT_SORT_FIELDS, SORT_ORDERS, buildProductOrderBy } from "./product-sort";
import { ProductsService } from "./products.service";

/** The same pipe settings as the application (app.config.ts). */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  forbidUnknownValues: true,
  stopAtFirstError: true,
  validationError: { value: false },
});
const parse = (query: Record<string, string>) =>
  pipe.transform(query, { type: "query", metatype: ListProductsQueryDto });

/** What the storefront sends for each of its sort choices (rive-store app/shop/page.tsx mapSortParams). */
const STORE_SORT_CHOICES: Array<[string, Record<string, string>]> = [
  ["default", {}],
  ["price-asc", { sortBy: "price", sortOrder: "asc" }],
  ["price-desc", { sortBy: "price", sortOrder: "desc" }],
  ["name", { sortBy: "name", sortOrder: "asc" }],
];

describe("buildProductOrderBy", () => {
  it("is the shop's order with the unique id as the last tie-breaker when nothing is asked for", () => {
    expect(buildProductOrderBy()).toEqual([{ displayOrder: "asc" }, { createdAt: "desc" }, { id: "asc" }]);
    expect(buildProductOrderBy()).toBe(DEFAULT_PRODUCT_ORDER);
  });

  it.each(PRODUCT_SORT_FIELDS.flatMap((field) => SORT_ORDERS.map((order) => [field, order] as const)))(
    "sorts by %s %s first and always ends with the unique id",
    (field, order) => {
      const orderBy = buildProductOrderBy(field, order);
      expect(orderBy[0]).toEqual({ [field]: order });
      expect(orderBy[orderBy.length - 1]).toEqual({ id: "asc" });
      // no field appears twice: the requested field is not repeated as a tie-breaker
      const keys = orderBy.map((o) => Object.keys(o)[0]);
      expect(new Set(keys).size).toBe(keys.length);
    },
  );

  it("price sort breaks ties by shop order, then newest, then id (stable)", () => {
    expect(buildProductOrderBy("price", "desc")).toEqual([
      { price: "desc" },
      { displayOrder: "asc" },
      { createdAt: "desc" },
      { id: "asc" },
    ]);
  });

  it("defaults the direction to ascending", () => {
    expect(buildProductOrderBy("name")[0]).toEqual({ name: "asc" });
  });

  it.each(["passwordHash", "id", "category.name", "price; DROP TABLE", "", "__proto__", "constructor"])(
    "refuses a field outside the allowlist (%s)",
    (field) => {
      expect(() => buildProductOrderBy(field as never, "asc")).toThrow(/Unsupported product sort field/);
    },
  );

  it.each(["ASC", "up", "", "asc,desc", "1"])("refuses a direction outside the allowlist (%s)", (direction) => {
    expect(() => buildProductOrderBy("price", direction as never)).toThrow(/Unsupported sort direction/);
  });
});

describe("ListProductsQueryDto sorting", () => {
  it.each(STORE_SORT_CHOICES)("accepts exactly what the storefront sends for %s", async (_name, query) => {
    const dto = await parse(query);
    expect(dto).toBeInstanceOf(ListProductsQueryDto);
    expect(dto.sortBy).toBe(query.sortBy);
    expect(dto.sortOrder).toBe(query.sortOrder);
  });

  it.each(PRODUCT_SORT_FIELDS)("accepts sortBy=%s with and without a direction", async (field) => {
    await expect(parse({ sortBy: field })).resolves.toMatchObject({ sortBy: field });
    await expect(parse({ sortBy: field, sortOrder: "desc" })).resolves.toMatchObject({
      sortBy: field,
      sortOrder: "desc",
    });
  });

  it.each(["status", "id", "passwordHash", "cost", "price,name", "PRICE", "-price", ""])(
    "rejects an invalid sortBy (%s) with 400",
    async (value) => {
      await expect(parse({ sortBy: value })).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each(["ASC", "descending", "up", "1", ""])("rejects an invalid sortOrder (%s) with 400", async (value) => {
    await expect(parse({ sortBy: "price", sortOrder: value })).rejects.toMatchObject({ status: 400 });
  });

  it("rejects a direction without a field (nothing to sort by)", async () => {
    await expect(parse({ sortOrder: "asc" })).rejects.toMatchObject({ status: 400 });
  });

  it("still rejects unknown parameters, so the contract stays closed", async () => {
    await expect(parse({ sortBy: "price", sortOrder: "asc", orderBy: "price" })).rejects.toMatchObject({ status: 400 });
  });

  it("keeps the existing filters working together with a sort", async () => {
    const dto = await parse({
      category: "dresses",
      collection: "summer",
      minPrice: "100",
      maxPrice: "900",
      isFeatured: "true",
      search: "فستان",
      page: "2",
      limit: "12",
      sortBy: "price",
      sortOrder: "desc",
    });
    expect(dto).toMatchObject({
      category: "dresses",
      collection: "summer",
      minPrice: "100",
      maxPrice: "900",
      isFeatured: "true",
      search: "فستان",
      page: 2,
      limit: 12,
      sortBy: "price",
      sortOrder: "desc",
    });
  });
});

describe("ProductsService.findAll sorting (database query)", () => {
  function createService() {
    const prisma = {
      product: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: "p-match" }]),
    };
    return { service: new ProductsService(prisma as any, { record: jest.fn() } as any), prisma };
  }

  it("sorts in the database: the allowlisted order goes into findMany", async () => {
    const { service, prisma } = createService();
    await service.findAll({ sortBy: "price", sortOrder: "asc" }, { page: 1, limit: 20 });
    expect(prisma.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ price: "asc" }, { displayOrder: "asc" }, { createdAt: "desc" }, { id: "asc" }],
      }),
    );
  });

  it("no sort asked: the default order with the id tie-breaker", async () => {
    const { service, prisma } = createService();
    await service.findAll(undefined, { page: 1, limit: 20 });
    expect(prisma.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }, { id: "asc" }] }),
    );
  });

  it("combines a sort with every filter, keeping the public visibility rule", async () => {
    const { service, prisma } = createService();
    await service.findAll(
      {
        category: "dresses",
        collection: "summer",
        minPrice: "100",
        maxPrice: "900",
        isFeatured: "true",
        search: "x",
        sortBy: "name",
        sortOrder: "asc",
      },
      { page: 1, limit: 20 },
    );
    const args = prisma.product.findMany.mock.calls[0][0];
    expect(args.where.status).toEqual({ in: [ProductStatus.ACTIVE, ProductStatus.PUBLISHED] });
    expect(args.where.category).toEqual({ slug: "dresses" });
    expect(args.where.price).toEqual({ lte: 900, gte: 100 });
    expect(args.where.isFeatured).toBe(true);
    // T9: the Arabic-aware match is one more condition of the list query (no id list is read first)
    expect(args.where.AND).toEqual([{ searchText: { contains: "x" } }]);
    expect(args.where.id).toBeUndefined();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(args.orderBy[0]).toEqual({ name: "asc" });
  });

  it("every page of one query uses the same order, with skip/take for the page (stable pagination)", async () => {
    const { service, prisma } = createService();
    await service.findAll({ sortBy: "price", sortOrder: "desc" }, { page: 1, limit: 10 });
    await service.findAll({ sortBy: "price", sortOrder: "desc" }, { page: 3, limit: 10 });
    const [first, third] = prisma.product.findMany.mock.calls.map((c) => c[0]);
    expect(first.orderBy).toEqual(third.orderBy);
    expect(first.orderBy[first.orderBy.length - 1]).toEqual({ id: "asc" });
    expect([first.skip, first.take]).toEqual([0, 10]);
    expect([third.skip, third.take]).toEqual([20, 10]);
  });

  it("a field outside the allowlist never reaches the database", async () => {
    const { service, prisma } = createService();
    await expect(service.findAll({ sortBy: "passwordHash" as never }, { page: 1, limit: 20 })).rejects.toThrow(
      /Unsupported product sort field/,
    );
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });
});
