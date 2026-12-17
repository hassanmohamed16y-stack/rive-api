import * as ExcelJS from "exceljs";

export interface ColumnDefinition {
  header: string;
  key: string;
  width?: number;
}

/**
 * Spreadsheet apps run a text cell as a formula when it starts with = + - @ (or a tab / CR).
 * Order and customer fields come from shoppers, so such text gets a leading apostrophe.
 * Real numbers are left alone so negative amounts (refunds) stay numeric.
 */
export function neutralizeFormula<T>(value: T): T | string {
  return typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export async function generateCsvReport(
  sheetName: string,
  columns: ColumnDefinition[],
  rows: Record<string, any>[],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = columns;

  for (const row of rows) {
    sheet.addRow(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, neutralizeFormula(value)])));
  }

  const buffer = await workbook.csv.writeBuffer();
  return Buffer.from(buffer);
}

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Same columns and the same formula guard as the CSV report, as a real Excel workbook. */
export async function generateXlsxReport(
  sheetName: string,
  columns: ColumnDefinition[],
  rows: Record<string, any>[],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = columns;
  sheet.getRow(1).font = { bold: true };
  for (const row of rows) {
    sheet.addRow(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, neutralizeFormula(value)])));
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
