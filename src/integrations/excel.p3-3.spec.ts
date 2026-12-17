/** P2b-S2-18: products.import permission split, no stock overwrite of existing variants, bounded exports. */
import * as ExcelJS from "exceljs";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { ExcelService } from "./excel.service";

const make = async (rows: unknown[][]) => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Products");
  ws.addRow(["name", "slug", "category", "price", "", "", "sku", "size", "stock"]);
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
};
const row = ["Dress", "dress-1", "Dresses", "100", "", "", "SKU-1", "M", "3"];

describe("P2b-S2-18 excel service", () => {
  let prisma: any;
  let service: ExcelService;
  beforeEach(() => {
    prisma = {
      product: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn(), create: jest.fn() },
      order: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      productVariant: { upsert: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
      category: { findFirst: jest.fn(), create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((cb) => cb(prisma)),
    };
    service = new ExcelService(prisma, { record: jest.fn().mockResolvedValue({}) } as any);
  });

  it("a new category needs categories.create (products.import alone is refused, nothing written)", async () => {
    prisma.category.findFirst.mockResolvedValue(null);
    prisma.category.create.mockResolvedValue({ id: "c1" });
    prisma.product.findUnique.mockResolvedValue({ id: "p1" });
    const actor = { roleName: "staff", permissions: ["products.import", "products.create"] };
    await expect(service.importProducts(await make([row]), "u1", actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.category.create).not.toHaveBeenCalled();
    await expect(
      service.importProducts(await make([row]), "u1", {
        ...actor,
        permissions: [...actor.permissions, "categories.create"],
      }),
    ).resolves.toMatchObject({ rowsImported: 1 });
  });

  it("a new product needs products.create", async () => {
    prisma.category.findFirst.mockResolvedValue({ id: "c1" });
    prisma.product.findUnique.mockResolvedValue(null);
    prisma.product.create.mockResolvedValue({ id: "p1" });
    const actor = { roleName: "staff", permissions: ["products.import"] };
    await expect(service.importProducts(await make([row]), "u1", actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.product.create).not.toHaveBeenCalled();
    await expect(
      service.importProducts(await make([row]), "u1", {
        ...actor,
        permissions: ["products.import", "products.create"],
      }),
    ).resolves.toMatchObject({ rowsImported: 1 });
  });

  it("no actor = no right to create (fail closed); full_admin may; updating existing rows needs only products.import", async () => {
    prisma.category.findFirst.mockResolvedValue({ id: "c1" });
    prisma.product.findUnique.mockResolvedValue(null);
    prisma.product.create.mockResolvedValue({ id: "p1" });
    await expect(service.importProducts(await make([row]), "u1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.importProducts(await make([row]), "u1", { roleName: "full_admin" })).resolves.toMatchObject({
      rowsImported: 1,
    });
    prisma.product.findUnique.mockResolvedValue({ id: "p1" });
    await expect(
      service.importProducts(await make([row]), "u1", { roleName: "staff", permissions: ["products.import"] }),
    ).resolves.toMatchObject({ rowsImported: 1 });
  });

  it("an existing variant's stock is never overwritten by this import (inventory import has the compare-and-swap)", async () => {
    prisma.category.findFirst.mockResolvedValue({ id: "c1" });
    prisma.product.findUnique.mockResolvedValue({ id: "p1" });
    prisma.productVariant.findUnique.mockResolvedValue({ productId: "p1" });
    await service.importProducts(await make([row]), "u1", { roleName: "full_admin" });
    const call = prisma.productVariant.upsert.mock.calls[0][0];
    expect(call.update).not.toHaveProperty("stock");
    expect(call.update).toMatchObject({ price: 100 });
    expect(call.create).toMatchObject({ stock: 3 });
  });

  it("exports read at most EXPORT_MAX_ROWS + 1 rows and refuse a larger table instead of loading it all", async () => {
    for (const [fn, model] of [
      ["exportProducts", prisma.product],
      ["exportOrders", prisma.order],
      ["exportCustomers", prisma.user],
    ] as const) {
      await (service as any)[fn]();
      expect(model.findMany.mock.calls.at(-1)[0].take).toBe(20_001);
    }
    prisma.order.findMany.mockResolvedValue(new Array(20_001).fill({}));
    await expect(service.exportOrders()).rejects.toBeInstanceOf(BadRequestException);
  });
});
