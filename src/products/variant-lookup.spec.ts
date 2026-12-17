import { ProductsService } from "./products.service";

describe("ProductsService.lookupVariants", () => {
  const variant = (id: string, sku: string) => ({
    id,
    sku,
    size: "M",
    colorHex: "#000000",
    stock: 3,
    price: "450.00",
    isAvailable: true,
    productId: "p1",
    product: { name: "Satin Robe", status: "ACTIVE" },
  });

  function make(exact: any[], more: any[]) {
    const prisma: any = {
      productVariant: { findMany: jest.fn().mockResolvedValueOnce(exact).mockResolvedValueOnce(more) },
    };
    const service = new (ProductsService as any)(prisma, {}, {}, {});
    return { prisma, service: service as ProductsService };
  }

  it("puts the exact SKU (barcode) first, then partial matches", async () => {
    const { prisma, service } = make([variant("v1", "RIV-ROBE-M")], [variant("v2", "RIV-ROBE-L")]);
    const result = await service.lookupVariants(" RIV-ROBE-M ");
    expect(result.map((r) => r.variantId)).toEqual(["v1", "v2"]);
    expect(result[0]).toMatchObject({ productName: "Satin Robe", stock: 3, sku: "RIV-ROBE-M" });
    expect(prisma.productVariant.findMany.mock.calls[0][0].where).toEqual({
      sku: { equals: "RIV-ROBE-M", mode: "insensitive" },
    });
    expect(prisma.productVariant.findMany.mock.calls[1][0].where.id).toEqual({ notIn: ["v1"] });
  });

  it("returns nothing for an empty query", async () => {
    const { prisma, service } = make([], []);
    expect(await service.lookupVariants("   ")).toEqual([]);
    expect(prisma.productVariant.findMany).not.toHaveBeenCalled();
  });
});
