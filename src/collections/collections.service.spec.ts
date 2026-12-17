import { ConflictException } from "@nestjs/common";
import { CollectionsService } from "./collections.service";

describe("CollectionsService", () => {
  let service: CollectionsService;
  let prisma: any;
  let auditLogService: any;

  beforeEach(() => {
    prisma = {
      collection: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      product: {
        findUnique: jest.fn(),
      },
      productCollection: {
        findUnique: jest.fn(),
        create: jest.fn(),
        deleteMany: jest.fn(),
      },
    };
    auditLogService = {
      record: jest.fn().mockResolvedValue({}),
    };
    service = new CollectionsService(prisma as any, auditLogService as any);
  });

  it("public views only include live, published products; admin view keeps drafts", async () => {
    const publicFilter = {
      deletedAt: null,
      status: { in: ["ACTIVE", "PUBLISHED"] },
    };

    await service.findAll({}, { page: 1, limit: 10 }, true);
    expect(prisma.collection.findMany.mock.calls[0][0].include.products.where).toEqual({
      product: publicFilter,
    });

    await service.findAll({}, { page: 1, limit: 10 });
    expect(prisma.collection.findMany.mock.calls[1][0].include.products.where).toEqual({
      product: { deletedAt: null },
    });

    prisma.collection.findUnique.mockResolvedValue({ id: "c1", products: [] });
    await service.findOneBySlug("summer");
    expect(prisma.collection.findUnique.mock.calls[0][0].include.products.where).toEqual({
      product: publicFilter,
    });
  });

  describe("RIV-REV-084: public collection answers carry no internal fields at any depth", () => {
    const internal = { createdById: "staff-1", updatedById: "staff-2", deletedAt: null };
    const row = () => ({
      id: "c1",
      slug: "s",
      name: "C",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      ...internal,
      products: [
        {
          collectionId: "c1",
          productId: "p1",
          ...internal,
          product: {
            id: "p1",
            name: "P",
            ...internal,
            category: { id: "k1", name: "K", ...internal, parent: { id: "k0", ...internal } },
            images: [{ id: "i1", url: "u", ...internal }],
            variants: [{ id: "v1", sku: "S", ...internal, price: { toString: () => "10" } }],
          },
        },
      ],
    });
    const hasInternal = (v: unknown): boolean =>
      Array.isArray(v)
        ? v.some(hasInternal)
        : v && typeof v === "object" && !(v instanceof Date)
          ? Object.entries(v).some(
              ([k, x]) => ["createdById", "updatedById", "deletedAt"].includes(k) || hasInternal(x),
            )
          : false;

    it("list (public) strips nested product / category / variant / image internals and keeps storefront fields", async () => {
      prisma.collection.findMany.mockResolvedValue([row()]);
      const res = await service.findAll({}, { page: 1, limit: 10 }, true);
      expect(hasInternal(res.data)).toBe(false);
      expect(res.data[0].products[0].product).toMatchObject({
        id: "p1",
        name: "P",
        category: { id: "k1", name: "K", parent: { id: "k0" } },
      });
      expect(res.data[0].createdAt).toBeInstanceOf(Date);
    });

    it("detail strips them too", async () => {
      prisma.collection.findUnique.mockResolvedValue(row());
      const res = await service.findOneBySlug("s");
      expect(hasInternal(res)).toBe(false);
      expect(res.products[0].product.variants[0]).toMatchObject({ id: "v1", sku: "S" });
    });

    it("the admin list keeps the full rows (authorised staff need them)", async () => {
      prisma.collection.findMany.mockResolvedValue([row()]);
      const res = await service.findAll({}, { page: 1, limit: 10 });
      expect(res.data[0].products[0].product).toHaveProperty("createdById", "staff-1");
    });
  });

  it("lists collections with pagination", async () => {
    prisma.collection.findMany.mockResolvedValue([
      { id: "col-1", name: "Summer Collection", slug: "summer-collection" },
    ]);
    prisma.collection.count.mockResolvedValue(1);

    const result = await service.findAll({}, { page: 1, limit: 10 });
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
  });

  it("creates a new collection successfully", async () => {
    prisma.collection.findFirst.mockResolvedValue(null);
    prisma.collection.create.mockResolvedValue({
      id: "col-1",
      name: "Luxury Silk",
      slug: "luxury-silk",
    });

    const result = await service.create({ name: "Luxury Silk", slug: "luxury-silk" }, "admin-1");
    expect(result.id).toBe("col-1");
    expect(auditLogService.record).toHaveBeenCalled();
  });

  it("prevents duplicate collection creation", async () => {
    prisma.collection.findFirst.mockResolvedValue({ id: "existing" });
    await expect(service.create({ name: "Luxury Silk", slug: "luxury-silk" })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
