import { BadRequestException } from "@nestjs/common";
import * as zlib from "zlib";

/** RIV-REV-030: limits for uploaded workbooks. They are checked BEFORE the workbook is parsed (an .xlsx is a zip). */
export const EXCEL_IMPORT_LIMITS = {
  maxFileBytes: 2 * 1024 * 1024,
  maxZipEntries: 200,
  maxUncompressedBytes: 30 * 1024 * 1024,
  maxRows: 5000,
  maxColumns: 30,
  maxCellChars: 500,
} as const;

/**
 * Reads the zip central directory (no decompression) and refuses archives that are not a plausible .xlsx or that would
 * expand to an unreasonable size (zip bomb). Throws BadRequestException.
 */
export function assertSafeXlsxArchive(buf: Buffer): void {
  if (buf.length === 0 || buf.length > EXCEL_IMPORT_LIMITS.maxFileBytes) {
    throw new BadRequestException(
      `The Excel file must be between 1 byte and ${EXCEL_IMPORT_LIMITS.maxFileBytes / (1024 * 1024)} MB`,
    );
  }
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new BadRequestException("Invalid or corrupted Excel file format");
  }
  // End Of Central Directory record: scan backwards (it may be followed by a zip comment of up to 65535 bytes).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new BadRequestException("Invalid or corrupted Excel file format");
  const entries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdOffset === 0xffffffff) {
    throw new BadRequestException("Excel files using the ZIP64 extension are not accepted");
  }
  if (entries === 0 || entries > EXCEL_IMPORT_LIMITS.maxZipEntries) {
    throw new BadRequestException("The Excel file has an unexpected number of parts");
  }
  let pos = cdOffset;
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new BadRequestException("Invalid or corrupted Excel file format");
    }
    const declared = buf.readUInt32LE(pos + 24);
    total += declared;
    if (total > EXCEL_IMPORT_LIMITS.maxUncompressedBytes) {
      throw new BadRequestException("The Excel file expands to more than the allowed size");
    }
    // P2b-S2-7: the header sizes are only claims. Inflate the entry with a hard cap (the declared size, which is
    // already inside the total budget) and require the real size to match, so a lying header cannot reach ExcelJS.
    assertEntryInflatesTo(buf, pos, declared);
    pos += 46 + buf.readUInt16LE(pos + 28) + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
  }
}

/** Inflates one entry (never more than `declared + 1` bytes) and refuses it unless the real size equals the declared one. */
function assertEntryInflatesTo(buf: Buffer, cdPos: number, declared: number): void {
  const corrupted = () => new BadRequestException("Invalid or corrupted Excel file format");
  const method = buf.readUInt16LE(cdPos + 10);
  const compressedSize = buf.readUInt32LE(cdPos + 20);
  const localPos = buf.readUInt32LE(cdPos + 42);
  if (localPos + 30 > buf.length || buf.readUInt32LE(localPos) !== 0x04034b50) throw corrupted();
  const dataStart = localPos + 30 + buf.readUInt16LE(localPos + 26) + buf.readUInt16LE(localPos + 28);
  if (dataStart + compressedSize > buf.length) throw corrupted();
  const data = buf.subarray(dataStart, dataStart + compressedSize);
  if (method === 0) {
    if (data.length !== declared) throw corrupted();
    return;
  }
  if (method !== 8) throw new BadRequestException("The Excel file uses an unsupported compression method");
  let size: number;
  try {
    size = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, declared + 1) }).length;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new BadRequestException("The Excel file expands to more than the allowed size");
    }
    throw corrupted();
  }
  if (size !== declared) throw corrupted();
}

/** RIV-REV-027: a money amount typed as plain digits with at most two decimals ("100", "99.5", "1,200.50" is NOT accepted). */
export function parseStrictMoney(text: string, max = 10_000_000): number | null {
  const t = text.trim();
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n <= max ? n : null;
}

/** A non-negative whole number ("5", not "5abc", "5.5", "1e3", "-1"). */
export function parseStrictInt(text: string, max = 1_000_000): number | null {
  const t = text.trim();
  if (!/^\d{1,9}$/.test(t)) return null;
  const n = Number(t);
  return n <= max ? n : null;
}

/** Cell text with a length cap (so a 1 MB cell cannot reach the database or a log line). */
export function boundedText(text: string | undefined | null, rowNumber: number): string {
  const t = (text ?? "").trim();
  if (t.length > EXCEL_IMPORT_LIMITS.maxCellChars) {
    throw new BadRequestException(
      `Row ${rowNumber} has a cell longer than ${EXCEL_IMPORT_LIMITS.maxCellChars} characters. Import aborted.`,
    );
  }
  return t;
}
