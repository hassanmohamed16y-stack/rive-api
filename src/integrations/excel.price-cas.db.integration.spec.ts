import * as ExcelJS from "exceljs";
import { ConflictException } from "@nestjs/common";
import { ProductStatus, Size } from "../generated/prisma/client";
import { ExcelService } from "./excel.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** A1: the product import compares-and-swaps prices (column J "Expected Price") against real PostgreSQL. */
describeWithDatabase("ExcelService product import: price compare-and-swap (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new ExcelService(prisma as never, audit as never);
  const tag = `pc${Date.now()}`;
  let categoryId = "";
  const productIds: string[] = [];
  const sku = (n: number) => `P${n}-${tag}`;
  const actor = { roleName: "full_admin", permissions: ["products.import", "products.create", "categories.create"] };

  const header = ["name", "slug", "category", "price", "compare", "status", "sku", "size", "stock", "expected"];
  const row = (n: number, price: number, expected?: number | string) => [
    `p${n}`,
    `p${n}-${tag}`,
    `Cat ${tag}`,
    price,
    "",
    "",
    sku(n),
    "M",
    "10",
    expected ?? "",
  ];
  const sheet = async (rows: unknown[][]) => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("x");
    ws.addRow(header);
    rows.forEach((r) => ws.addRow(r));
    return Buffer.from(await wb.xlsx.writeBuffer());
  };
  const priceOf = async (s: string) =>
    Number((await prisma.productVariant.findUniqueOrThrow({ where: { sku: s } })).price);

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `Cat ${tag}`, slug: `cat-${tag}` } })).id;
    for (let n = 1; n <= 2; n++) {
      const p = await prisma.product.create({
        data: {
          name: `p${n}`,
          slug: `p${n}-${tag}`,
          categoryId,
          price: 100,
          status: ProductStatus.ACTIVE,
          variants: { create: [{ sku: sku(n), size: Size.M, price: 100, stock: 10 }] },
        },
      });
      productIds.push(p.id);
    }
  });
  afterAll(async () => {
    await prisma.productVariant.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    audit.record.mockClear();
    await prisma.productVariant.updateMany({ where: { sku: { in: [sku(1), sku(2)] } }, data: { price: 100 } });
  });

  it("applies the new prices when every expected price still matches", async () => {
    const r = await service.importProducts(await sheet([row(1, 120, 100), row(2, 130, 100)]), "u1", actor);
    expect(r.rowsImported).toBe(2);
    expect([await priceOf(sku(1)), await priceOf(sku(2))]).toEqual([120, 130]);
  });

  it("a price changed after the export is NOT overwritten: whole import refused, nothing changes", async () => {
    await prisma.productVariant.update({ where: { sku: sku(2) }, data: { price: 111 } }); // an admin edit after the export
    const err = await service
      .importProducts(await sheet([row(1, 120, 100), row(2, 130, 100)]), "u1", actor)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(String(err.message)).toContain(sku(2));
    expect(String(err.message)).not.toContain(sku(1));
    expect([await priceOf(sku(1)), await priceOf(sku(2))]).toEqual([100, 111]); // all or nothing
  });

  it("an expected price for a SKU that no longer exists is refused", async () => {
    const r = row(1, 120, 100);
    r[6] = `GONE-${tag}`;
    const err = await service.importProducts(await sheet([r]), "u1", actor).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(String(err.message)).toContain("missing");
  });

  it("without the column the price is applied as an absolute value and the previous price goes to the audit entry", async () => {
    await service.importProducts(await sheet([row(1, 150)]), "u1", actor);
    expect(await priceOf(sku(1))).toBe(150);
    const changes = audit.record.mock.calls[0][0].changes;
    expect(changes.priceChanges).toEqual([{ sku: sku(1), from: "100", to: 150 }]);
    expect(changes.priceChangesTotal).toBe(1);
  });

  it("an invalid expected price is rejected before anything is written", async () => {
    await expect(service.importProducts(await sheet([row(1, 120, "12abc")]), "u1", actor)).rejects.toThrow(
      /Expected Price/,
    );
    expect(await priceOf(sku(1))).toBe(100);
  });

  it("concurrent import and price edit: the edit is never lost (import applied then edit, or edit then import refused)", async () => {
    for (let round = 0; round < 12; round++) {
      await prisma.productVariant.update({ where: { sku: sku(1) }, data: { price: 100 } });
      const imp = service.importProducts(await sheet([row(1, 150, 100)]), "u1", actor).then(
        () => "applied",
        (e) => (e instanceof ConflictException ? "refused" : "error"),
      );
      const edit = prisma.productVariant.update({ where: { sku: sku(1) }, data: { price: { increment: 10 } } });
      const [res] = await Promise.all([imp, edit]);
      const final = await priceOf(sku(1));
      // import first -> 150 then +10 = 160 ; edit first -> 110, import refused -> 110. Never 150 (the edit lost).
      expect(res).not.toBe("error");
      expect(res === "applied" ? final === 160 : final === 110).toBe(true);
    }
  });
});
