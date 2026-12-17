import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { google } from "googleapis";
import { PrismaService } from "../prisma/prisma.service";
import { netRevenue } from "../common/utils/revenue-query";

/** A plain decimal number as exported by the service (amounts, counts). Leading zeros are kept as text (phones, codes). */
const PLAIN_NUMBER = /^-?(0|[1-9]\d{0,14})(\.\d+)?$/;
const PLAIN_PHONE = /^\+\d{6,15}$/;
/** Characters that make a spreadsheet read a cell as a formula (also after leading blanks). */
const FORMULA_START = /^[\t\r\n ]*[=+\-@]|^[\t\r]/;

/**
 * RIV-REV-053: customer-controlled text (names, cities, emails, notes, product names) must never become a formula
 * (`=HYPERLINK(...)`, `+cmd|...`, `@SUM(...)`, `-2+3`, leading TAB/CR). Such text is prefixed with an apostrophe.
 * Real numbers are sent as numbers; ISO dates and everything else stay as the exact text.
 */
export function toSheetCell(value: unknown): string | number | boolean {
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = value === null || value === undefined ? "" : String(value);
  if (PLAIN_NUMBER.test(text)) return Number(text);
  if (PLAIN_PHONE.test(text)) return text; // an international phone number is digits only: no formula, no apostrophe noise
  return FORMULA_START.test(text) ? `'${text}` : text;
}

@Injectable()
export class GoogleSheetsService {
  private readonly logger = new Logger(GoogleSheetsService.name);

  constructor(private readonly prisma: PrismaService) {}

  private get credentials() {
    const jsonStr = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || process.env.GOOGLE_SERVICE_ACCOUNT?.trim();
    const sheetId = process.env.GOOGLE_SHEET_ID?.trim();

    if (!jsonStr || !sheetId) {
      return { isConfigured: false, sheetId: undefined, credentials: undefined };
    }

    try {
      const credentials = JSON.parse(jsonStr);
      return { isConfigured: true, sheetId, credentials };
    } catch {
      this.logger.warn("GOOGLE_SERVICE_ACCOUNT is not valid JSON.");
      return { isConfigured: false, sheetId: undefined, credentials: undefined };
    }
  }

  async appendRows(tabName: string, rows: string[][]): Promise<{ success: boolean; rowsExported: number }> {
    const { isConfigured, sheetId, credentials } = this.credentials;

    if (!isConfigured || !sheetId || !credentials) {
      this.logger.warn("Google Sheets API credentials missing.");
      throw new BadRequestException(
        "Google Sheets API credentials are not configured. Please set GOOGLE_SERVICE_ACCOUNT_JSON and GOOGLE_SHEET_ID.",
      );
    }

    try {
      const auth = new google.auth.GoogleAuth({
        credentials,
        scopes: ["https://www.googleapis.com/auth/spreadsheets"],
      });

      const sheets = google.sheets({ version: "v4", auth });

      await sheets.spreadsheets.values.append({
        spreadsheetId: sheetId,
        range: `${tabName}!A1`,
        // RIV-REV-053: RAW = the sheet stores exactly what we send and never evaluates it as a formula;
        // toSheetCell() additionally defuses formula-looking text for anyone who later copies it into Excel.
        valueInputOption: "RAW",
        requestBody: { values: rows.map((row) => row.map(toSheetCell)) },
      });

      return { success: true, rowsExported: rows.length };
    } catch (error) {
      this.logger.error(`Failed to export rows to tab ${tabName}`, error);
      throw new BadRequestException("Google Sheets API export failed");
    }
  }

  async appendRow(values: string[]): Promise<{ success: boolean; updatedRange?: string }> {
    const res = await this.appendRows("Sheet1", [values]);
    return { success: res.success, updatedRange: "Sheet1!A1" };
  }

  async sendTestRow(customRowData?: string[]) {
    const { isConfigured } = this.credentials;

    if (!isConfigured) {
      this.logger.warn("Google Sheets test requested but credentials are not configured.");
      throw new BadRequestException(
        "Google Sheets API credentials are not configured. Please set GOOGLE_SERVICE_ACCOUNT_JSON and GOOGLE_SHEET_ID.",
      );
    }

    const rowValues =
      customRowData && customRowData.length > 0
        ? customRowData
        : [new Date().toISOString(), "Test Integration Entry", "RIVÉ Backend", "STATUS_OK"];

    return this.appendRow(rowValues);
  }

  async exportOrders() {
    const orders = await this.prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    const header = [
      "Order Number",
      "Status",
      "Payment Status",
      "Total Amount",
      "Customer Email",
      "Created At",
      "Channel",
      "Customer Name",
      "Phone",
      "City",
      "Payment Method",
      "Subtotal",
      "Discount",
      "Shipping Fee",
    ];
    const rows = orders.map((o) => [
      o.orderNumber,
      o.status,
      o.paymentStatus,
      o.totalAmount.toString(),
      o.customerEmail ?? "",
      o.createdAt.toISOString(),
      o.channel ?? "WEBSITE",
      o.customerName ?? "",
      o.shippingPhone ?? "",
      o.shippingCity ?? "",
      o.paymentMethod,
      o.subtotal.toString(),
      o.discount.toString(),
      o.shippingFee.toString(),
    ]);
    return this.appendRows("Orders", [header, ...rows]);
  }

  async exportCustomers() {
    const customers = await this.prisma.user.findMany({
      where: { role: "CUSTOMER" },
      orderBy: { createdAt: "desc" },
    });
    const header = ["ID", "Full Name", "Email", "Verified", "Created At"];
    const rows = customers.map((c) => [
      c.id,
      c.fullName,
      c.email,
      c.emailVerifiedAt ? "Yes" : "No",
      c.createdAt.toISOString(),
    ]);
    return this.appendRows("Customers", [header, ...rows]);
  }

  async exportProducts() {
    const products = await this.prisma.product.findMany({
      include: { category: true },
      orderBy: { createdAt: "desc" },
    });
    const header = ["ID", "Name", "Slug", "Category", "Price", "Compare Price", "Status"];
    const rows = products.map((p) => [
      p.id,
      p.name,
      p.slug,
      p.category?.name ?? "",
      p.price.toString(),
      p.compareAtPrice ? p.compareAtPrice.toString() : "",
      p.status,
    ]);
    return this.appendRows("Products", [header, ...rows]);
  }

  async exportInventory() {
    const variants = await this.prisma.productVariant.findMany({
      where: { product: { deletedAt: null } },
      include: { product: true },
      orderBy: { stock: "asc" },
    });
    const header = ["SKU", "Product Name", "Size", "Color", "Stock", "Available"];
    const rows = variants.map((v) => [
      v.sku,
      v.product.name,
      v.size ?? "",
      v.colorHex ?? "",
      v.stock.toString(),
      v.isAvailable ? "Yes" : "No",
    ]);
    return this.appendRows("Inventory", [header, ...rows]);
  }

  async exportSalesReport() {
    const totalOrders = await this.prisma.order.count();
    // P4-NEW-2: the ONE revenue definition (paid, active, minus confirmed refunds); "Paid Orders" counts the orders that count in it.
    const paidOrders = await netRevenue(this.prisma);
    const header = ["Report Date", "Total Orders", "Paid Orders", "Total Revenue (EGP)"];
    const rows = [
      [new Date().toISOString(), totalOrders.toString(), paidOrders.orders.toString(), paidOrders.revenue.toFixed(2)],
    ];
    return this.appendRows("SalesReports", [header, ...rows]);
  }
}
