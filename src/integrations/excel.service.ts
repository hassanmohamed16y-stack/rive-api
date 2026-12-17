import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger } from "@nestjs/common";
import * as ExcelJS from "exceljs";
import { DEFAULT_VARIANT_COLOR_HEX } from "../products/product-variant.constants";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { neutralizeFormula } from "../export/csv-generator.util";
import {
  EXCEL_IMPORT_LIMITS,
  assertSafeXlsxArchive,
  boundedText,
  parseStrictInt,
  parseStrictMoney,
} from "./excel-import.util";
import { Prisma } from "../generated/prisma/client";
import { mayAccessAnyOrder } from "../common/utils/order-ownership";

/** P2b-S2-18: an export reads at most this many rows (one more is read only to detect that the table is larger). */
export const EXPORT_MAX_ROWS = 20_000;
const assertExportFits = (rows: unknown[]): void => {
  if (rows.length > EXPORT_MAX_ROWS) {
    throw new BadRequestException(
      `The export has more than ${EXPORT_MAX_ROWS} rows. Narrow the data before exporting.`,
    );
  }
};

/** Text typed by shoppers / staff must never run as a spreadsheet formula when an admin opens the export. */
const neutralizeRow = <T extends Record<string, unknown>>(row: T): T =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => [key, neutralizeFormula(value)])) as T;

@Injectable()
export class ExcelService {
  private readonly logger = new Logger(ExcelService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async exportProducts(): Promise<Buffer> {
    const products = await this.prisma.product.findMany({
      include: {
        category: true,
        variants: true,
      },
      orderBy: { createdAt: "desc" },
      take: EXPORT_MAX_ROWS + 1,
    });
    assertExportFits(products);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Products");

    sheet.columns = [
      { header: "Product Name", key: "name", width: 25 },
      { header: "Slug", key: "slug", width: 20 },
      { header: "Category", key: "category", width: 20 },
      { header: "Price", key: "price", width: 12 },
      { header: "Compare Price", key: "compareAtPrice", width: 15 },
      { header: "Status", key: "status", width: 12 },
      { header: "SKU", key: "sku", width: 15 },
      { header: "Size", key: "size", width: 10 },
      { header: "Stock", key: "stock", width: 10 },
      // A1: the variant price at the moment of the export. The import only changes a price whose live value still equals this.
      { header: "Expected Price", key: "expectedPrice", width: 14 },
    ];

    for (const p of products) {
      if (p.variants.length > 0) {
        for (const v of p.variants) {
          sheet.addRow(
            neutralizeRow({
              name: p.name,
              slug: p.slug,
              category: p.category?.name ?? "",
              price: p.price.toString(),
              compareAtPrice: p.compareAtPrice ? p.compareAtPrice.toString() : "",
              status: p.status,
              sku: v.sku,
              size: v.size,
              stock: v.stock,
              expectedPrice: v.price.toString(),
            }),
          );
        }
      } else {
        sheet.addRow(
          neutralizeRow({
            name: p.name,
            slug: p.slug,
            category: p.category?.name ?? "",
            price: p.price.toString(),
            compareAtPrice: p.compareAtPrice ? p.compareAtPrice.toString() : "",
            status: p.status,
            sku: "N/A",
            size: "N/A",
            stock: 0,
            expectedPrice: "",
          }),
        );
      }
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async exportOrders(): Promise<Buffer> {
    const orders = await this.prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: EXPORT_MAX_ROWS + 1,
    });
    assertExportFits(orders);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Orders");

    sheet.columns = [
      { header: "Order Number", key: "orderNumber", width: 20 },
      { header: "Status", key: "status", width: 15 },
      { header: "Payment Status", key: "paymentStatus", width: 15 },
      { header: "Customer Name", key: "customerName", width: 20 },
      { header: "Customer Email", key: "customerEmail", width: 25 },
      { header: "Total Amount", key: "totalAmount", width: 15 },
      { header: "Created At", key: "createdAt", width: 20 },
    ];

    for (const o of orders) {
      sheet.addRow(
        neutralizeRow({
          orderNumber: o.orderNumber,
          status: o.status,
          paymentStatus: o.paymentStatus,
          customerName: o.customerName ?? "",
          customerEmail: o.customerEmail ?? "",
          totalAmount: o.totalAmount.toString(),
          createdAt: o.createdAt.toISOString(),
        }),
      );
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async exportCustomers(): Promise<Buffer> {
    const customers = await this.prisma.user.findMany({
      where: { role: "CUSTOMER" },
      orderBy: { createdAt: "desc" },
      take: EXPORT_MAX_ROWS + 1,
    });
    assertExportFits(customers);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Customers");

    sheet.columns = [
      { header: "ID", key: "id", width: 25 },
      { header: "Full Name", key: "fullName", width: 25 },
      { header: "Email", key: "email", width: 30 },
      { header: "Verified At", key: "verifiedAt", width: 20 },
      { header: "Created At", key: "createdAt", width: 20 },
    ];

    for (const c of customers) {
      sheet.addRow(
        neutralizeRow({
          id: c.id,
          fullName: c.fullName,
          email: c.email,
          verifiedAt: c.emailVerifiedAt ? c.emailVerifiedAt.toISOString() : "Unverified",
          createdAt: c.createdAt.toISOString(),
        }),
      );
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /** Loads the first worksheet after the archive/size/row limits were checked (RIV-REV-030). */
  private async loadFirstSheet(fileBuffer: Buffer): Promise<ExcelJS.Worksheet> {
    assertSafeXlsxArchive(fileBuffer);
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(fileBuffer as any);
    } catch {
      throw new BadRequestException("Invalid or corrupted Excel file format");
    }
    const sheet = workbook.worksheets[0];
    if (!sheet) {
      throw new BadRequestException("Excel file contains no worksheets");
    }
    if (sheet.rowCount > EXCEL_IMPORT_LIMITS.maxRows + 1 || sheet.columnCount > EXCEL_IMPORT_LIMITS.maxColumns) {
      throw new BadRequestException(
        `The worksheet is too large (at most ${EXCEL_IMPORT_LIMITS.maxRows} data rows and ${EXCEL_IMPORT_LIMITS.maxColumns} columns)`,
      );
    }
    return sheet;
  }

  async importProducts(
    fileBuffer: Buffer,
    actorUserId?: string,
    actor?: { roleName?: string; permissions?: readonly string[] },
  ) {
    const sheet = await this.loadFirstSheet(fileBuffer);

    const rowsToImport: Array<{
      row: number;
      name: string;
      slug: string;
      categoryName: string;
      price: number;
      sku: string;
      size: string;
      stock: number;
      /** A1: the variant price the file was based on (column J). null = not given: the price is applied as an absolute value. */
      expectedPrice: number | null;
    }> = [];
    const seenSkus = new Map<string, number>();
    let skippedPlaceholderRows = 0;

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // Header row
      const name = boundedText(row.getCell(1).text, rowNumber);
      const slug = boundedText(row.getCell(2).text, rowNumber).toLowerCase();
      const categoryName = boundedText(row.getCell(3).text, rowNumber);
      const sku = boundedText(row.getCell(7).text, rowNumber);
      const sizeText = boundedText(row.getCell(8).text, rowNumber).toUpperCase();
      const stockText = boundedText(row.getCell(9).text, rowNumber);

      // The product export writes "N/A" for a product that has no variants; such a row carries nothing to import.
      if (sku.toUpperCase() === "N/A") {
        skippedPlaceholderRows++;
        return;
      }

      // RIV-REV-027: strict parsing. parseFloat("12abc") === 12 and parseInt("5.9") === 5 used to be accepted silently.
      const price = parseStrictMoney(row.getCell(4).text ?? "");
      if (!name || !slug || !categoryName || price === null || !sku) {
        throw new BadRequestException(
          `Row ${rowNumber} contains invalid or incomplete data (price must be a plain amount with at most 2 decimals). Import aborted.`,
        );
      }
      const stock = stockText === "" ? 0 : parseStrictInt(stockText);
      if (stock === null) {
        throw new BadRequestException(
          `Row ${rowNumber} has an invalid stock value (a whole number, 0 or more). Import aborted.`,
        );
      }
      if (sizeText !== "" && !["XS", "S", "M", "L", "XL"].includes(sizeText)) {
        throw new BadRequestException(
          `Row ${rowNumber} has an unknown size '${sizeText}' (XS, S, M, L, XL). Import aborted.`,
        );
      }

      const expectedText = boundedText(row.getCell(10).text, rowNumber);
      const expectedPrice = expectedText === "" ? null : parseStrictMoney(expectedText);
      if (expectedText !== "" && expectedPrice === null) {
        throw new BadRequestException(
          `Row ${rowNumber} has an invalid Expected Price (a plain amount with at most 2 decimals, or empty). Import aborted.`,
        );
      }

      // RIV-REV-031: the same SKU twice in one file used to be applied twice, the last row silently winning.
      const key = sku.toLowerCase();
      const first = seenSkus.get(key);
      if (first !== undefined) {
        throw new BadRequestException(`SKU '${sku}' appears in rows ${first} and ${rowNumber}. Import aborted.`);
      }
      seenSkus.set(key, rowNumber);

      rowsToImport.push({
        row: rowNumber,
        name,
        slug,
        categoryName,
        price,
        sku,
        size: sizeText || "M",
        stock,
        expectedPrice,
      });
    });

    if (rowsToImport.length === 0) {
      throw new BadRequestException("Excel file contains no product rows to import");
    }

    let createdCount = 0;
    const priceChanges: Array<{ sku: string; from: string; to: number }> = [];

    await this.prisma.$transaction(async (tx) => {
      // A1: lock the variants this file touches (SKU order, so two imports can never deadlock), then compare-and-swap the prices:
      // a row that carries the price the file was based on only applies if the live price is still that value. A price an admin
      // changed after the export is never silently overwritten; the whole import is refused with the SKUs that moved.
      const orderedSkus = [...new Set(rowsToImport.map((r) => r.sku))].sort();
      const lockedRows = await tx.$queryRaw<Array<{ sku: string; price: Prisma.Decimal }>>(
        Prisma.sql`SELECT "sku", "price" FROM "ProductVariant" WHERE "sku" IN (${Prisma.join(orderedSkus)}) ORDER BY "sku" FOR UPDATE`,
      );
      const livePrice = new Map(lockedRows.map((r) => [r.sku, new Prisma.Decimal(r.price)]));
      const moved = rowsToImport.filter(
        (r) => r.expectedPrice !== null && !(livePrice.get(r.sku)?.equals(r.expectedPrice) ?? false),
      );
      if (moved.length > 0) {
        throw new ConflictException(
          `Price changed since this file was prepared for: ${moved
            .slice(0, 20)
            .map((r) => `${r.sku} (file ${r.expectedPrice}, now ${livePrice.get(r.sku)?.toString() ?? "missing"})`)
            .join(", ")}. Nothing was imported; export the current prices and redo the changes.`,
        );
      }
      for (const r of rowsToImport) {
        const live = livePrice.get(r.sku);
        if (live && !live.equals(r.price)) priceChanges.push({ sku: r.sku, from: live.toString(), to: r.price });
      }
      for (const item of rowsToImport) {
        let category = await tx.category.findFirst({
          where: {
            OR: [{ name: item.categoryName }, { slug: item.categoryName.toLowerCase() }],
          },
        });

        if (!category) {
          // P2b-S2-18: products.import may update existing rows; creating a category needs categories.create.
          if (!mayAccessAnyOrder(actor, "categories.create")) {
            throw new ForbiddenException(
              `Row ${item.row}: category '${item.categoryName}' does not exist and you lack the categories.create permission. Import aborted.`,
            );
          }
          category = await tx.category.create({
            data: {
              name: item.categoryName,
              slug: item.categoryName.toLowerCase().replace(/\s+/g, "-"),
            },
          });
        }

        let product = await tx.product.findUnique({
          where: { slug: item.slug },
        });

        if (!product) {
          if (!mayAccessAnyOrder(actor, "products.create")) {
            throw new ForbiddenException(
              `Row ${item.row}: product '${item.slug}' does not exist and you lack the products.create permission. Import aborted.`,
            );
          }
          product = await tx.product.create({
            data: {
              name: item.name,
              slug: item.slug,
              price: item.price,
              categoryId: category.id,
              status: "ACTIVE",
            },
          });
        }

        // RIV-REV-023: a SKU that already belongs to ANOTHER product must not be re-pointed or have its price/stock
        // overwritten just because the row names a different slug.
        const existing = await tx.productVariant.findUnique({ where: { sku: item.sku }, select: { productId: true } });
        if (existing && existing.productId !== product.id) {
          throw new BadRequestException(
            `Row ${item.row}: SKU '${item.sku}' already belongs to a different product than '${item.slug}'. Import aborted.`,
          );
        }

        await tx.productVariant.upsert({
          where: { sku: item.sku },
          create: {
            productId: product.id,
            sku: item.sku,
            colorHex: DEFAULT_VARIANT_COLOR_HEX,
            size: item.size as any,
            price: item.price,
            stock: item.stock,
          },
          // P2b-S2-18: an existing variant keeps its live stock (a sale after the file was made would be overwritten
          // with no compare-and-swap here); stock changes go through the inventory import, which has one.
          update: {
            price: item.price,
          },
        });

        createdCount++;
      }
    });

    if (actorUserId) {
      await this.auditLogService.record({
        userId: actorUserId,
        action: "excel.import-products",
        entityType: "Product",
        entityId: "bulk",
        changes: {
          rowsImported: createdCount,
          skippedPlaceholderRows,
          // previous prices, so an absolute import can always be reverted by hand (capped to keep the entry small)
          priceChanges: priceChanges.slice(0, 200),
          priceChangesTotal: priceChanges.length,
        },
      });
    }

    return { success: true, rowsImported: createdCount, skippedPlaceholderRows };
  }

  /**
   * Sheet columns: A = SKU, B = new stock, C (optional) = stock the file was based on.
   * RIV-REV-032: the rows are locked (FOR UPDATE, SKU order) for the whole transaction; when column C is given the update
   * only applies if the live stock still equals it, so a sale that happened after the count was taken is never overwritten
   * (the import is rejected with the list of SKUs that moved). Without column C the count is applied as an absolute value
   * and the previous values are written to the audit trail.
   */
  async importInventory(fileBuffer: Buffer, actorUserId?: string) {
    const sheet = await this.loadFirstSheet(fileBuffer);

    const updates: Array<{ row: number; sku: string; stock: number; expected: number | null }> = [];
    const seenSkus = new Map<string, number>();

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const sku = boundedText(row.getCell(1).text, rowNumber);
      const stock = parseStrictInt(row.getCell(2).text ?? "");
      const expectedText = boundedText(row.getCell(3).text, rowNumber);
      const expected = expectedText === "" ? null : parseStrictInt(expectedText);

      if (!sku || stock === null || (expectedText !== "" && expected === null)) {
        throw new BadRequestException(`Row ${rowNumber} contains invalid SKU or stock value. Import aborted.`);
      }
      const key = sku.toLowerCase();
      const first = seenSkus.get(key);
      if (first !== undefined) {
        throw new BadRequestException(`SKU '${sku}' appears in rows ${first} and ${rowNumber}. Import aborted.`);
      }
      seenSkus.set(key, rowNumber);

      updates.push({ row: rowNumber, sku, stock, expected });
    });

    if (updates.length === 0) {
      throw new BadRequestException("No inventory rows found to import");
    }

    let updatedCount = 0;
    const previous: Array<{ sku: string; from: number; to: number }> = [];

    await this.prisma.$transaction(async (tx) => {
      const ordered = [...updates].sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
      const locked = await tx.$queryRaw<Array<{ sku: string; stock: number }>>(
        Prisma.sql`SELECT "sku", "stock" FROM "ProductVariant" WHERE "sku" IN (${Prisma.join(ordered.map((u) => u.sku))}) ORDER BY "sku" FOR UPDATE`,
      );
      const live = new Map(locked.map((r) => [r.sku, Number(r.stock)]));
      const missing = ordered.filter((u) => !live.has(u.sku));
      if (missing.length > 0) {
        throw new BadRequestException(`SKU '${missing[0].sku}' not found in database. Import aborted.`);
      }
      const moved = ordered.filter((u) => u.expected !== null && live.get(u.sku) !== u.expected);
      if (moved.length > 0) {
        throw new ConflictException(
          `Stock changed since this file was prepared for: ${moved
            .slice(0, 20)
            .map((u) => `${u.sku} (file ${u.expected}, now ${live.get(u.sku)})`)
            .join(", ")}. Nothing was imported; export the current stock and redo the count.`,
        );
      }
      for (const item of ordered) {
        const result = await tx.productVariant.updateMany({
          where: { sku: item.sku },
          data: { stock: item.stock },
        });
        updatedCount += result.count;
        previous.push({ sku: item.sku, from: live.get(item.sku) as number, to: item.stock });
      }
    });

    if (actorUserId) {
      await this.auditLogService.record({
        userId: actorUserId,
        action: "excel.import-inventory",
        entityType: "ProductVariant",
        entityId: "bulk",
        changes: { variantsUpdated: updatedCount, changed: previous.filter((p) => p.from !== p.to).slice(0, 200) },
      });
    }

    return { success: true, variantsUpdated: updatedCount };
  }
}
