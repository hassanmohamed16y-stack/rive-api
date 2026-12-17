import * as ExcelJS from "exceljs";
import { ConflictException } from "@nestjs/common";
import { ProductStatus, Size } from "../generated/prisma/client";
import { ExcelService } from "./excel.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-032 / 023: inventory import against real PostgreSQL, including a sale that lands between the count and the import. */
describeWithDatabase("ExcelService inventory/product import (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ExcelService(prisma as never, { record: jest.fn().mockResolvedValue(undefined) } as never);
  const tag = `xi${Date.now()}`;
  let categoryId = "";
  const productIds: string[] = [];
  const sku = (n: number) => `S${n}-${tag}`;

  const sheet = async (header: string[], rows: unknown[][]) => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("x");
    ws.addRow(header);
    rows.forEach((r) => ws.addRow(r));
    return Buffer.from(await wb.xlsx.writeBuffer());
  };
  const stockOf = async (s: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { sku: s } })).stock;

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (
      await prisma.category.create({
        data: { name: `Cat ${tag}`, slug: `cat-${tag}` },
      })
    ).id;
    for (let n = 1; n <= 2; n++) {
      const p = await prisma.product.create({
        data: {
          name: `p${n}`,
          slug: `p${n}-${tag}`,
          categoryId,
          price: 100,
          status: ProductStatus.ACTIVE,
          variants: {
            create: [{ sku: sku(n), size: Size.M, price: 100, stock: 10 }],
          },
        },
      });
      productIds.push(p.id);
    }
  });
  afterAll(async () => {
    await prisma.productVariant.deleteMany({
      where: { productId: { in: productIds } },
    });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.productVariant.updateMany({
      where: { sku: { in: [sku(1), sku(2)] } },
      data: { stock: 10 },
    });
  });

  it("applies counts when the expected stock still matches", async () => {
    const r = await service.importInventory(
      await sheet(
        ["sku", "stock", "expected"],
        [
          [sku(1), 7, 10],
          [sku(2), 4, 10],
        ],
      ),
    );
    expect(r.variantsUpdated).toBe(2);
    expect([await stockOf(sku(1)), await stockOf(sku(2))]).toEqual([7, 4]);
  });

  it("a sale after the count was taken is NOT overwritten: the whole import is rejected and nothing changes", async () => {
    await prisma.productVariant.update({
      where: { sku: sku(2) },
      data: { stock: { decrement: 3 } },
    }); // a concurrent sale: 10 -> 7
    const err = await service
      .importInventory(
        await sheet(
          ["sku", "stock", "expected"],
          [
            [sku(1), 7, 10],
            [sku(2), 4, 10],
          ],
        ),
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(String(err.message)).toContain(sku(2));
    expect([await stockOf(sku(1)), await stockOf(sku(2))]).toEqual([10, 7]); // all-or-nothing
  });

  it("concurrent imports and decrements: the final stock is one of the consistent outcomes, never a lost decrement under CAS", async () => {
    for (let round = 0; round < 10; round++) {
      await prisma.productVariant.update({
        where: { sku: sku(1) },
        data: { stock: 10 },
      });
      const imp = service.importInventory(await sheet(["sku", "stock", "expected"], [[sku(1), 5, 10]])).then(
        () => "applied",
        () => "rejected",
      );
      const sale = prisma.productVariant.update({
        where: { sku: sku(1) },
        data: { stock: { decrement: 2 } },
      });
      const [res] = await Promise.all([imp, sale]);
      const final = await stockOf(sku(1));
      // import first -> 5 then the sale -> 3 ; sale first -> import rejected -> 8. Never 5 (the sale lost).
      expect(res === "applied" ? final === 3 : final === 8).toBe(true);
    }
  });

  it("unknown SKU aborts without changing the others", async () => {
    await expect(
      service.importInventory(
        await sheet(
          ["sku", "stock"],
          [
            [sku(1), 1],
            ["NOPE-" + tag, 1],
          ],
        ),
      ),
    ).rejects.toThrow(/not found/);
    expect(await stockOf(sku(1))).toBe(10);
  });

  it("product import refuses a SKU that belongs to another product (RIV-REV-023) and keeps its price and stock", async () => {
    const buf = await sheet(
      ["name", "slug", "category", "price", "", "", "sku", "size", "stock"],
      [["Other", `other-${tag}`, `Cat ${tag}`, "1", "", "", sku(1), "M", "999"]],
    );
    await expect(service.importProducts(buf, undefined, { roleName: "full_admin" })).rejects.toThrow(
      /different product/,
    );
    expect(await stockOf(sku(1))).toBe(10);
    expect(await prisma.product.findUnique({ where: { slug: `other-${tag}` } })).toBeNull(); // rolled back with the transaction
  });
});
