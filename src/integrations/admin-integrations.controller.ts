import { getAdminThrottleLimit } from "../common/utils/throttling";
import { Throttle } from "@nestjs/throttler";
import { Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuditLogService } from "../audit-log/audit-log.service";
import type { AuthenticatedRequest } from "../common/types/authenticated-request";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { TestGoogleSheetsDto } from "./dto/test-google-sheets.dto";
import { GoogleSheetsService } from "./google-sheets.service";

@ApiTags("admin integrations")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller(["api/admin/integrations", "api/v1/admin/integrations"])
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminIntegrationsController {
  constructor(
    private readonly googleSheetsService: GoogleSheetsService,
    private readonly auditLogService: AuditLogService,
  ) {}

  /** B6: a bulk export of orders/customers/products leaves a trace of who ran it. */
  private async audited<T>(
    req: AuthenticatedRequest,
    what: string,
    entityType: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const result = await run();
    await this.auditLogService.record({
      userId: req.user?.id,
      action: `google-sheets.export-${what}`,
      entityType,
      entityId: "bulk",
    });
    return result;
  }

  @Post("google-sheets/test")
  @RequirePermission("settings.edit")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Send a test row to Google Sheets via Service Account (Admin)" })
  @ApiResponse({ status: 200, description: "Test row appended successfully." })
  @ApiResponse({ status: 400, description: "Credentials missing or Google Sheets API error." })
  async testGoogleSheets(@Body() dto: TestGoogleSheetsDto) {
    return this.googleSheetsService.sendTestRow(dto.rowData);
  }

  @Post("google-sheets/export/orders")
  @RequirePermission("orders.export")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Export orders to Google Sheets" })
  async exportOrders(@Req() req: AuthenticatedRequest) {
    return this.audited(req, "orders", "Order", () => this.googleSheetsService.exportOrders());
  }

  @Post("google-sheets/export/customers")
  @RequirePermission("customers.export")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Export customers to Google Sheets" })
  async exportCustomers(@Req() req: AuthenticatedRequest) {
    return this.audited(req, "customers", "Customer", () => this.googleSheetsService.exportCustomers());
  }

  @Post("google-sheets/export/products")
  @RequirePermission("products.export")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Export products to Google Sheets" })
  async exportProducts(@Req() req: AuthenticatedRequest) {
    return this.audited(req, "products", "Product", () => this.googleSheetsService.exportProducts());
  }

  @Post("google-sheets/export/inventory")
  @RequirePermission("products.export")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Export inventory to Google Sheets" })
  async exportInventory(@Req() req: AuthenticatedRequest) {
    return this.audited(req, "inventory", "Product", () => this.googleSheetsService.exportInventory());
  }

  @Post("google-sheets/export/sales-report")
  @RequirePermission("orders.export")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Export sales report to Google Sheets" })
  async exportSalesReport(@Req() req: AuthenticatedRequest) {
    return this.audited(req, "sales-report", "Order", () => this.googleSheetsService.exportSalesReport());
  }
}
