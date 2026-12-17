/** P2b-S2-7: the zip-bomb guard must not trust the sizes declared in the archive header. */
import * as zlib from "zlib";
import { assertSafeXlsxArchive, EXCEL_IMPORT_LIMITS } from "./excel-import.util";

function zip(real: Buffer, declared: number, method = 8): Buffer {
  const comp = method === 8 ? zlib.deflateRawSync(real, { level: 9 }) : real;
  const crc = zlib.crc32(real);
  const name = Buffer.from("xl/workbook.xml");
  const u16 = (n: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n);
    return b;
  };
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
  };
  const local = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(method),
    u16(0),
    u16(0),
    u32(crc),
    u32(comp.length),
    u32(real.length),
    u16(name.length),
    u16(0),
    name,
    comp,
  ]);
  const cd = Buffer.concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(method),
    u16(0),
    u16(0),
    u32(crc),
    u32(comp.length),
    u32(declared),
    u16(name.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    name,
  ]);
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(cd.length),
    u32(local.length),
    u16(0),
  ]);
  return Buffer.concat([local, cd, eocd]);
}

describe("assertSafeXlsxArchive inflates with a hard cap", () => {
  it("refuses an archive that really inflates past the limit although its header says 10 bytes", () => {
    const bomb = zip(Buffer.alloc(EXCEL_IMPORT_LIMITS.maxUncompressedBytes + 5 * 1024 * 1024), 10);
    expect(bomb.length).toBeLessThan(EXCEL_IMPORT_LIMITS.maxFileBytes);
    expect(() => assertSafeXlsxArchive(bomb)).toThrow(/expands|corrupted/i);
  });

  it("refuses an archive whose real size differs from the declared one, even when small", () => {
    expect(() => assertSafeXlsxArchive(zip(Buffer.alloc(5000, 65), 10))).toThrow(/corrupted|expands/i);
  });

  it("refuses an unsupported compression method", () => {
    expect(() => assertSafeXlsxArchive(zip(Buffer.from("hello"), 5, 12))).toThrow();
  });

  it("accepts an honest archive (stored and deflated)", () => {
    const data = Buffer.from("<workbook/>".repeat(50));
    expect(() => assertSafeXlsxArchive(zip(data, data.length, 8))).not.toThrow();
    expect(() => assertSafeXlsxArchive(zip(data, data.length, 0))).not.toThrow();
  });
});
