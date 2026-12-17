import { Test, TestingModule } from "@nestjs/testing";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { BundlesService } from "./bundles.service";

describe("BundlesService", () => {
  let service: BundlesService;

  const mockPrismaService = {
    product: { findMany: jest.fn() },
    bundle: {
      findFirst: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };

  const mockAuditLogService = {
    record: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BundlesService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: AuditLogService, useValue: mockAuditLogService },
      ],
    }).compile();

    service = module.get<BundlesService>(BundlesService);
    jest.clearAllMocks();
  });

  it("should create a bundle", async () => {
    const dto = { name: "Silk Bundle", productIds: ["p1", "p2"], bundlePrice: 400 };
    mockPrismaService.bundle.create.mockResolvedValue({ id: "b1", ...dto, isActive: true });

    const result = await service.create(dto, "admin1");
    expect(result.id).toBe("b1");
    expect(mockAuditLogService.record).toHaveBeenCalled();
  });

  // RIV-REV-050: a bundle is public only while active AND every product in it is public.
  describe("public visibility", () => {
    const bundle = (id: string, productIds: string[]) => ({
      id,
      name: id,
      productIds,
      bundlePrice: 100,
      isActive: true,
      createdAt: new Date(),
    });

    it("hides a bundle that contains a deleted / unpublished product, and shows the complete ones", async () => {
      mockPrismaService.bundle.findMany.mockResolvedValue([
        bundle("ok", ["p1", "p2"]),
        bundle("broken", ["p1", "p-deleted"]),
        bundle("empty", []),
      ]);
      mockPrismaService.product.findMany.mockResolvedValue([{ id: "p1" }, { id: "p2" }]);
      const res = await service.findAllPublic({ page: 1, limit: 10 });
      expect(res.data.map((b) => b.id)).toEqual(["ok"]);
      expect(res.meta.total).toBe(1);
      expect(mockPrismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ["p1", "p2", "p-deleted"] }, deletedAt: null, status: { in: ["ACTIVE", "PUBLISHED"] } },
        }),
      );
    });

    it("paginates the visible bundles consistently with the total", async () => {
      const all = ["a", "b", "c"].map((id) => bundle(id, ["p1"]));
      mockPrismaService.bundle.findMany.mockResolvedValue(all);
      mockPrismaService.product.findMany.mockResolvedValue([{ id: "p1" }]);
      const res = await service.findAllPublic({ page: 2, limit: 2 });
      expect(res.data.map((b) => b.id)).toEqual(["c"]);
      expect(res.meta.total).toBe(3);
    });

    it("the single public bundle is 404 when inactive, missing, or holding a hidden product", async () => {
      mockPrismaService.bundle.findFirst.mockResolvedValueOnce(null);
      await expect(service.findOnePublic("x")).rejects.toThrow("was not found");
      mockPrismaService.bundle.findFirst.mockResolvedValueOnce(bundle("b", ["p1", "p-draft"]));
      mockPrismaService.product.findMany.mockResolvedValueOnce([{ id: "p1" }]);
      await expect(service.findOnePublic("b")).rejects.toThrow("was not found");
      mockPrismaService.bundle.findFirst.mockResolvedValueOnce(bundle("b", ["p1"]));
      mockPrismaService.product.findMany.mockResolvedValueOnce([{ id: "p1" }]);
      await expect(service.findOnePublic("b")).resolves.toMatchObject({ id: "b" });
    });

    it("RIV-REV-079: the public lookup filters on isActive in the query itself (id AND isActive:true)", async () => {
      mockPrismaService.bundle.findFirst.mockResolvedValueOnce(null);
      await expect(service.findOnePublic("inactive-id")).rejects.toThrow("was not found");
      expect(mockPrismaService.bundle.findFirst).toHaveBeenLastCalledWith({
        where: { id: "inactive-id", isActive: true },
      });
    });

    it("RIV-REV-079: the admin lookup still returns an inactive bundle (separate method, no isActive filter)", async () => {
      mockPrismaService.bundle.findUnique.mockResolvedValueOnce({ ...bundle("b", ["p1"]), isActive: false });
      await expect(service.findOne("b")).resolves.toMatchObject({ id: "b", isActive: false });
      expect(mockPrismaService.bundle.findUnique).toHaveBeenLastCalledWith({ where: { id: "b" } });
    });

    it("RIV-REV-079: deactivating a bundle (PATCH /bundles/:id) triggers the storefront cache revalidation", () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { STOREFRONT_WRITE_PATH } = require("../common/cache/storefront-revalidate.interceptor");
      expect(STOREFRONT_WRITE_PATH.test("/api/v1/bundles/abc")).toBe(true);
    });
  });
});
