import { Test, TestingModule } from "@nestjs/testing";
import { AdminIntegrationsController } from "./admin-integrations.controller";
import { AuditLogService } from "../audit-log/audit-log.service";
import { GoogleSheetsService } from "./google-sheets.service";

describe("AdminIntegrationsController", () => {
  let controller: AdminIntegrationsController;
  let googleSheetsService: Record<string, jest.Mock>;
  let audit: { record: jest.Mock };

  beforeEach(async () => {
    googleSheetsService = {
      sendTestRow: jest.fn(),
      exportOrders: jest.fn().mockResolvedValue({ rows: 1 }),
      exportCustomers: jest.fn().mockResolvedValue({ rows: 1 }),
      exportProducts: jest.fn().mockResolvedValue({ rows: 1 }),
      exportInventory: jest.fn().mockResolvedValue({ rows: 1 }),
      exportSalesReport: jest.fn().mockResolvedValue({ rows: 1 }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminIntegrationsController],
      providers: [
        { provide: GoogleSheetsService, useValue: googleSheetsService },
        { provide: AuditLogService, useValue: audit },
      ],
    }).compile();

    controller = module.get<AdminIntegrationsController>(AdminIntegrationsController);
  });

  it("delegates test row appending to GoogleSheetsService", async () => {
    googleSheetsService.sendTestRow.mockResolvedValue({ success: true, updatedRange: "Sheet1!A1:C1" });

    const result = await controller.testGoogleSheets({ rowData: ["Col1", "Col2"] });

    expect(googleSheetsService.sendTestRow).toHaveBeenCalledWith(["Col1", "Col2"]);
    expect(result).toEqual({ success: true, updatedRange: "Sheet1!A1:C1" });
  });

  it("B6: every bulk export writes an audit entry with the acting admin", async () => {
    const req = { user: { id: "admin-1" } } as never;
    await controller.exportOrders(req);
    await controller.exportCustomers(req);
    await controller.exportProducts(req);
    await controller.exportInventory(req);
    await controller.exportSalesReport(req);
    expect(audit.record.mock.calls.map((c) => c[0].action)).toEqual([
      "google-sheets.export-orders",
      "google-sheets.export-customers",
      "google-sheets.export-products",
      "google-sheets.export-inventory",
      "google-sheets.export-sales-report",
    ]);
    expect(audit.record.mock.calls.every((c) => c[0].userId === "admin-1" && c[0].entityId === "bulk")).toBe(true);
  });

  it("B6: a failed export is not recorded as done", async () => {
    googleSheetsService.exportCustomers.mockRejectedValue(new Error("sheets down"));
    await expect(controller.exportCustomers({ user: { id: "a" } } as never)).rejects.toThrow("sheets down");
    expect(audit.record).not.toHaveBeenCalled();
  });
});
