import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { WishlistService } from "./wishlist.service";

describe("WishlistService", () => {
  let service: WishlistService;

  const mockPrismaService = {
    product: {
      findFirst: jest.fn(),
    },
    wishlistItem: {
      findMany: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
      delete: jest.fn(),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [WishlistService, { provide: PrismaService, useValue: mockPrismaService }],
    }).compile();

    service = module.get<WishlistService>(WishlistService);
    jest.clearAllMocks();
  });

  it("should add a product to user wishlist", async () => {
    mockPrismaService.product.findFirst.mockResolvedValue({ id: "p1" });
    mockPrismaService.wishlistItem.create.mockResolvedValue({
      id: "w1",
      customerId: "u1",
      productId: "p1",
    });

    const res = await service.addToWishlist("u1", "p1");
    expect(res.productId).toBe("p1");
  });

  // RIV-REV-051
  it("refuses to add a deleted / unpublished product (looked up with the shared public rule)", async () => {
    mockPrismaService.product.findFirst.mockResolvedValue(null);
    await expect(service.addToWishlist("u1", "p-draft")).rejects.toThrow("was not found");
    expect(mockPrismaService.product.findFirst).toHaveBeenCalledWith({
      where: { id: "p-draft", deletedAt: null, status: { in: ["ACTIVE", "PUBLISHED"] } },
    });
    expect(mockPrismaService.wishlistItem.create).not.toHaveBeenCalled();
  });

  it("lists only items whose product is public (not deleted, not draft/archived)", async () => {
    mockPrismaService.wishlistItem.findMany.mockResolvedValue([]);
    await service.getWishlist("u1");
    expect(mockPrismaService.wishlistItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customerId: "u1", product: { deletedAt: null, status: { in: ["ACTIVE", "PUBLISHED"] } } },
      }),
    );
  });
});
