import * as ExcelJS from "exceljs";
import { Readable } from "stream";

/**
 * Guards the zip layer under exceljs (archiver -> glob for writing, unzipper for the streaming reader).
 * package.json "overrides" pin patched versions of unzipper and of archiver-utils' glob (npm audit, Phase 0);
 * these tests fail if a later dependency change breaks writing, loading or stream-reading an .xlsx.
 */
describe("exceljs zip layer (xlsx write / load / stream-read)", () => {
  async function buildXlsx(): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Orders");
    sheet.addRow(["Order", "Total", "Name"]);
    sheet.addRow(["RV-1001", 450.5, "منى أحمد"]);
    sheet.addRow(["RV-1002", 99, "Sara"]);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  it("writeBuffer produces a real zip (PK header) with the expected parts", async () => {
    const buffer = await buildXlsx();
    expect(buffer.subarray(0, 2).toString("latin1")).toBe("PK");
    expect(buffer.includes(Buffer.from("xl/workbook.xml"))).toBe(true);
    expect(buffer.includes(Buffer.from("[Content_Types].xml"))).toBe(true);
  });

  it("round-trips through workbook.xlsx.load (the import path)", async () => {
    const buffer = await buildXlsx();
    const reloaded = new ExcelJS.Workbook();
    await reloaded.xlsx.load(buffer as any);
    const sheet = reloaded.getWorksheet("Orders");
    expect(sheet).toBeDefined();
    expect(sheet!.getRow(2).getCell(1).value).toBe("RV-1001");
    expect(sheet!.getRow(2).getCell(2).value).toBe(450.5);
    expect(sheet!.getRow(2).getCell(3).value).toBe("منى أحمد");
    expect(sheet!.rowCount).toBe(3);
  });

  it("reads the same file with the streaming reader (the code path that uses unzipper)", async () => {
    const buffer = await buildXlsx();
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([buffer]), {
      worksheets: "emit",
      sharedStrings: "cache",
    });
    const rows: unknown[][] = [];
    for await (const worksheet of reader) {
      for await (const row of worksheet) {
        rows.push((row.values as unknown[]).slice(1));
      }
    }
    expect(rows).toEqual([
      ["Order", "Total", "Name"],
      ["RV-1001", 450.5, "منى أحمد"],
      ["RV-1002", 99, "Sara"],
    ]);
  });
});
