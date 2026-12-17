import { BadRequestException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { GoogleSheetsService } from "./google-sheets.service";

describe("GoogleSheetsService", () => {
  let service: GoogleSheetsService;
  const originalEnv = process.env;

  beforeEach(async () => {
    process.env = { ...originalEnv };
    delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    delete process.env.GOOGLE_SERVICE_ACCOUNT;
    delete process.env.GOOGLE_SHEET_ID;

    const module: TestingModule = await Test.createTestingModule({
      providers: [GoogleSheetsService, { provide: PrismaService, useValue: {} }],
    }).compile();

    service = module.get<GoogleSheetsService>(GoogleSheetsService);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("throws BadRequestException on append row when credentials are missing", async () => {
    await expect(service.appendRow(["test1", "test2"])).rejects.toThrow(BadRequestException);
  });

  it("throws BadRequestException on test row when credentials are missing", async () => {
    await expect(service.sendTestRow(["test1"])).rejects.toThrow(BadRequestException);
  });

  it("exports channel, customer and money columns for orders", async () => {
    const prisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderNumber: "RIV-1",
            status: "CONFIRMED",
            paymentStatus: "PENDING",
            totalAmount: { toString: () => "550" },
            customerEmail: null,
            createdAt: new Date("2026-10-27T00:00:00Z"),
            channel: "WHATSAPP",
            customerName: "منى",
            shippingPhone: "+201012345678",
            shippingCity: "القاهرة",
            paymentMethod: "COD",
            subtotal: { toString: () => "600" },
            discount: { toString: () => "100" },
            shippingFee: { toString: () => "50" },
          },
        ]),
      },
    };
    const svc = new GoogleSheetsService(prisma as any);
    const append = jest.spyOn(svc, "appendRows").mockResolvedValue({ success: true, rowsExported: 1 });
    await svc.exportOrders();
    const [tab, rows] = append.mock.calls[0];
    expect(tab).toBe("Orders");
    expect(rows[0]).toContain("Channel");
    expect(rows[1].slice(6)).toEqual(["WHATSAPP", "منى", "+201012345678", "القاهرة", "COD", "600", "100", "50"]);
  });
});

// RIV-REV-053
import { toSheetCell } from "./google-sheets.service";

describe("toSheetCell (formula injection)", () => {
  it.each([
    ['=HYPERLINK("http://evil","x")', '\'=HYPERLINK("http://evil","x")'],
    ["+cmd|' /C calc'!A0", "'+cmd|' /C calc'!A0"],
    ["-2+3", "'-2+3"],
    ["@SUM(1+1)", "'@SUM(1+1)"],
    ["\t=1+1", "'\t=1+1"],
    ["\r=1+1", "'\r=1+1"],
    ["  =1+1", "'  =1+1"],
    ["-abc", "'-abc"],
  ])("neutralises %j", (input, expected) => {
    expect(toSheetCell(input)).toBe(expected);
  });
  it("keeps real numbers as numbers (including negative amounts) and leading-zero / phone-like text as text", () => {
    expect(toSheetCell("550")).toBe(550);
    expect(toSheetCell("-12.50")).toBe(-12.5);
    expect(toSheetCell("0.5")).toBe(0.5);
    expect(toSheetCell(7)).toBe(7);
    expect(toSheetCell("01012345678")).toBe("01012345678");
    expect(toSheetCell("+201012345678")).toBe("+201012345678"); // digits only: stays as exact text
    expect(toSheetCell("+20101234567+1")).toBe("'+20101234567+1");
  });
  it("leaves ordinary text, Arabic names, ISO dates and empty values alone", () => {
    expect(toSheetCell("منى")).toBe("منى");
    expect(toSheetCell("2026-10-27T00:00:00.000Z")).toBe("2026-10-27T00:00:00.000Z");
    expect(toSheetCell("a=b")).toBe("a=b");
    expect(toSheetCell("")).toBe("");
    expect(toSheetCell(null)).toBe("");
  });
});

describe("GoogleSheetsService.appendRows sends RAW, sanitised cells", () => {
  it("calls the Sheets API with valueInputOption RAW and no live formulas", async () => {
    jest.resetModules();
    const append = jest.fn().mockResolvedValue({});
    jest.doMock("googleapis", () => ({
      google: { auth: { GoogleAuth: jest.fn() }, sheets: () => ({ spreadsheets: { values: { append } } }) },
    }));
    process.env.GOOGLE_SHEET_ID = "sheet";
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "a@b", private_key: "k" });
    const { GoogleSheetsService: Fresh } = await import("./google-sheets.service");
    await new Fresh({} as never).appendRows("Orders", [["=1+1", "550", "منى"]]);
    const call = append.mock.calls[0][0];
    expect(call.valueInputOption).toBe("RAW");
    expect(call.requestBody.values).toEqual([["'=1+1", 550, "منى"]]);
    delete process.env.GOOGLE_SHEET_ID;
    delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    jest.dontMock("googleapis");
  });
});
