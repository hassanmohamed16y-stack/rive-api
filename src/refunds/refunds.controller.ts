import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { getAdminThrottleLimit } from "../common/utils/throttling";
import { ListRefundsQueryDto } from "./dto/list-refunds-query.dto";
import { RefundsService } from "./refunds.service";

/**
 * Refund monitoring (read only). Resolving an unconfirmed refund is
 * POST /admin/orders/:id/refunds/:refundId/resolve (permission refunds.resolve).
 */
@ApiTags("admin refunds")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller(["api/admin/refunds", "api/v1/admin/refunds"])
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminRefundsController {
  constructor(private readonly refunds: RefundsService) {}

  @Get()
  @RequirePermission("refunds.view")
  @ApiOperation({ summary: "List refund attempts, filterable by state / needing review (Admin)" })
  @ApiResponse({ status: 200, description: "{ data: AdminRefundView[], meta: { page, limit, total, totalPages } }" })
  list(@Query() query: ListRefundsQueryDto) {
    return this.refunds.list(query);
  }

  @Get("summary")
  @RequirePermission("refunds.view")
  @ApiOperation({ summary: "Refund counts per state and how many need review (Admin)" })
  @ApiResponse({ status: 200, description: "{ counts: Record<RefundStatus, number>, needsReview: number }" })
  summary() {
    return this.refunds.summary();
  }
}
