import { generateCsvReport } from "./csv-generator.util";

const cols = [
  { header: "Name", key: "name" },
  { header: "Total", key: "total" },
];

async function lines(rows: Record<string, unknown>[]) {
  const buf = await generateCsvReport("S", cols, rows);
  return buf.toString("utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
}

describe("generateCsvReport", () => {
  it("writes a header row and one row per record", async () => {
    const out = await lines([
      { name: "Sara", total: 100 },
      { name: "Omar", total: 5 },
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]).toContain("Name");
    expect(out[1]).toContain("Sara");
  });

  it("returns a Buffer even for zero rows (header only)", async () => {
    const buf = await generateCsvReport("S", cols, []);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect((await lines([])).length).toBe(1);
  });

  it("quotes commas, quotes and newlines correctly", async () => {
    const out = (await generateCsvReport("S", cols, [{ name: 'A "B", C\nD', total: 1 }])).toString("utf8");
    expect(out).toContain('"A ""B"", C\nD"');
  });

  it("keeps Arabic text intact", async () => {
    const out = (await generateCsvReport("S", cols, [{ name: "حسن محمد", total: 1 }])).toString("utf8");
    expect(out).toContain("حسن محمد");
  });

  it.each(["=1+1", "+1+1", "-1+1", "@SUM(A1:A2)", "\t=1+1", '=HYPERLINK("http://evil","x")'])(
    "neutralises formula injection from customer-controlled text: %j",
    async (payload) => {
      const out = (await generateCsvReport("S", cols, [{ name: payload, total: 1 }])).toString("utf8");
      const dataRow = out.split(/\r?\n/)[1];
      const firstCell = dataRow.replace(/^"/, "");
      expect(firstCell[0]).not.toMatch(/[=+\-@\t\r]/);
    },
  );

  it("keeps real numbers numeric (negative refunds must stay readable)", async () => {
    const out = (await generateCsvReport("S", cols, [{ name: "refund", total: -50 }])).toString("utf8");
    expect(out).toMatch(/-50/);
  });
});

describe("generateXlsxReport", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExcelJS = require("exceljs");
  const { generateXlsxReport, XLSX_MIME } = jest.requireActual("./csv-generator.util");

  async function read(buf: Buffer) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    return wb.worksheets[0];
  }

  it("produces a real workbook (zip signature) that Excel can open", async () => {
    const buf = await generateXlsxReport("Orders", cols, [{ name: "Sara", total: 100 }]);
    expect(buf.subarray(0, 2).toString("latin1")).toBe("PK");
    const sheet = await read(buf);
    expect(sheet.name).toBe("Orders");
    expect(sheet.getRow(1).getCell(1).value).toBe("Name");
    expect(sheet.getRow(2).getCell(1).value).toBe("Sara");
    expect(sheet.getRow(2).getCell(2).value).toBe(100);
  });

  it("keeps Arabic text and negative numbers", async () => {
    const sheet = await read(await generateXlsxReport("S", cols, [{ name: "حسن محمد", total: -50 }]));
    expect(sheet.getRow(2).getCell(1).value).toBe("حسن محمد");
    expect(sheet.getRow(2).getCell(2).value).toBe(-50);
  });

  it("stores formula-like customer text as plain text, never as a formula", async () => {
    const sheet = await read(await generateXlsxReport("S", cols, [{ name: '=HYPERLINK("http://evil")', total: 1 }]));
    const cell = sheet.getRow(2).getCell(1);
    expect(cell.formula).toBeUndefined();
    expect(String(cell.value)).toBe('\'=HYPERLINK("http://evil")');
  });

  it("exports the xlsx MIME type", () => {
    expect(XLSX_MIME).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });
});
