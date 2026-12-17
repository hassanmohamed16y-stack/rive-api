import { getAdminThrottleLimit } from "../common/utils/throttling";
import { Throttle } from "@nestjs/throttler";
import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { AdminDashboardService } from "./admin-dashboard.service";
import { DashboardKpisQueryDto } from "./dto/dashboard-kpis-query.dto";
import { DashboardLimitQueryDto } from "./dto/dashboard-limit-query.dto";

@ApiTags("admin dashboard")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller("api/v1/admin/dashboard")
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminDashboardController {
  constructor(private readonly dashboardService: AdminDashboardService) {}

  @Get("overview")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get top-level dashboard metrics (Admin)" })
  async getOverview() {
    return this.dashboardService.getOverviewStats();
  }

  @Get("kpis")
  @RequirePermission("stats.view")
  @ApiOperation({
    summary:
      "Cards: value, previous-period value, percent change and a daily series per metric (period today|7d|30d|90d|custom) (Admin)",
  })
  async getKpis(@Query() query: DashboardKpisQueryDto) {
    return this.dashboardService.getKpis(query.period, { from: query.from, to: query.to });
  }

  @Get("visits")
  @RequirePermission("stats.view")
  @ApiOperation({
    summary:
      "Visitors, page views and conversion rate (consenting visitors only) with previous-period comparison and daily series (Admin)",
  })
  async getVisits(@Query() query: DashboardKpisQueryDto) {
    return this.dashboardService.getVisitStats(query.period, { from: query.from, to: query.to });
  }

  @Get("breakdowns")
  @RequirePermission("stats.view")
  @ApiOperation({
    summary:
      "Top products, top cities and payment-method split with previous-period comparison, plus today at a glance (Admin)",
  })
  async getBreakdowns(@Query() query: DashboardKpisQueryDto) {
    return this.dashboardService.getBreakdowns(query.period, { from: query.from, to: query.to });
  }

  @Get("attention")
  @RequirePermission("stats.view")
  @ApiOperation({
    summary:
      "Counts of what needs a person now (orders to confirm, returns, refunds, low stock, failed messages) (Admin)",
  })
  async getAttention(@Req() req: { user?: { roleName?: string; permissions?: string[] } }) {
    return this.dashboardService.getAttention(req.user);
  }

  @Get("cod-summary")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Cash on delivery: to be collected and collected in the last 30 days" })
  getCodSummary() {
    return this.dashboardService.getCodSummary();
  }

  @Get("recent-orders")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get recent orders for dashboard" })
  async getRecentOrders(@Query() query: DashboardLimitQueryDto) {
    return this.dashboardService.getRecentOrders(query.limit);
  }

  @Get("recent-customers")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get recent registered customers" })
  async getRecentCustomers(@Query() query: DashboardLimitQueryDto) {
    return this.dashboardService.getRecentCustomers(query.limit);
  }

  @Get("low-stock")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get low stock variants" })
  async getLowStock(@Query("threshold") threshold?: number) {
    return this.dashboardService.getLowStockProducts(threshold ? Number(threshold) : 5);
  }

  @Get("order-status-stats")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get order status distribution" })
  async getOrderStatusStats() {
    return this.dashboardService.getOrderStatusStatistics();
  }

  @Get("payment-status-stats")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get payment status distribution" })
  async getPaymentStatusStats() {
    return this.dashboardService.getPaymentStatusStatistics();
  }

  @Get("top-products")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get top selling products" })
  async getTopProducts(@Query("limit") limit?: number) {
    return this.dashboardService.getTopProducts(limit ? Number(limit) : 5);
  }

  @Get("sales-report")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get consolidated sales report with a daily chart over N days (default 30)" })
  async getSalesReport(@Query("days") days?: number) {
    return this.dashboardService.getSalesReport(days ? Number(days) : undefined);
  }

  @Get("sales-by-category")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get sales breakdown by product category over N days (Admin)" })
  async getSalesByCategory(@Query("days") days?: number) {
    return this.dashboardService.getSalesByCategory(days ? Number(days) : undefined);
  }

  @Get("sales-by-region")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Get sales breakdown by region/governorate/city over N days (Admin)" })
  async getSalesByRegion(@Query("days") days?: number) {
    return this.dashboardService.getSalesByRegion(days ? Number(days) : undefined);
  }
}
