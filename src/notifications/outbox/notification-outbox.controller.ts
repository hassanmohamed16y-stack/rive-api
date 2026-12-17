import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { Type } from "class-transformer";
import { JwtAuthGuard } from "../../auth/jwt-auth.guard";
import { RequirePermission } from "../../auth/permissions.decorator";
import { PermissionsGuard } from "../../auth/permissions.guard";
import { Roles } from "../../auth/roles.decorator";
import { RolesGuard } from "../../auth/roles.guard";
import { getAdminThrottleLimit } from "../../common/utils/throttling";
import { timingSafeStringEqual } from "../../common/utils/timing-safe-compare";
import { NotificationOutboxService } from "./notification-outbox.service";

export class ListOutboxQueryDto {
  @IsOptional() @IsIn(["PENDING", "SENDING", "SENT", "FAILED", "UNKNOWN"]) status?: string;
  @IsOptional() @IsString() @MaxLength(64) orderNumber?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class RequeueOutboxDto {
  @IsString() @IsNotEmpty() @MaxLength(500) note!: string;
  /** Required for an UNKNOWN row: the customer may receive the message twice. */
  @IsOptional() @IsBoolean() acceptPossibleDuplicate?: boolean;
}

export class MarkDeliveredDto {
  @IsString() @IsNotEmpty() @MaxLength(500) note!: string;
  /** Evidence: the WhatsApp message id (wamid...) found in WhatsApp Manager. */
  @IsString() @IsNotEmpty() @MaxLength(300) providerMessageId!: string;
}

/** Customer-notification outbox: what is waiting, what failed, and what nobody can be sure about (Admin). */
@ApiTags("admin notification outbox")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller(["api/admin/notification-outbox", "api/v1/admin/notification-outbox"])
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminNotificationOutboxController {
  constructor(private readonly outbox: NotificationOutboxService) {}

  @Get()
  @RequirePermission("orders.view")
  @ApiOperation({ summary: "List queued customer notifications by state (Admin)" })
  @ApiQuery({ name: "status", required: false, enum: ["PENDING", "SENDING", "SENT", "FAILED", "UNKNOWN"] })
  @ApiQuery({ name: "orderNumber", required: false, description: "Part of an order number." })
  @ApiResponse({ status: 200, description: "{ data: [...], meta: { page, limit, total, totalPages } }" })
  list(@Query() query: ListOutboxQueryDto) {
    return this.outbox.list(query);
  }

  @Get("summary")
  @RequirePermission("orders.view")
  @ApiOperation({ summary: "Notification counts per state and how many need a person (Admin)" })
  @ApiResponse({
    status: 200,
    description: "{ counts: Record<state, number>, needsAttention: number } (FAILED + UNKNOWN)",
  })
  summary() {
    return this.outbox.summary();
  }

  @Post(":id/requeue")
  @RequirePermission("orders.update_status")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Queue a FAILED / UNKNOWN notification again (UNKNOWN needs acceptPossibleDuplicate) (Admin)",
  })
  @ApiResponse({ status: 200, description: "Queued again." })
  @ApiResponse({ status: 400, description: "UNKNOWN without acceptPossibleDuplicate (code OUTBOX_DUPLICATE_RISK)." })
  @ApiResponse({
    status: 409,
    description: "Not FAILED / UNKNOWN, or it changed meanwhile (code OUTBOX_NOT_REQUEUEABLE).",
  })
  requeue(@Param("id") id: string, @Body() dto: RequeueOutboxDto, @Req() req?: { user?: { id?: string } }) {
    return this.outbox.requeue(id, dto, req?.user?.id);
  }

  @Post(":id/mark-delivered")
  @RequirePermission("orders.update_status")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Record, with the WhatsApp message id as evidence, that an UNKNOWN notification was delivered (Admin)",
  })
  @ApiResponse({
    status: 200,
    description: "Marked as sent (sentAs confirmed_by_admin, providerMessageId = the evidence).",
  })
  @ApiResponse({ status: 400, description: "No valid WhatsApp message id given (code OUTBOX_EVIDENCE_REQUIRED)." })
  @ApiResponse({ status: 409, description: "Not UNKNOWN (code OUTBOX_NOT_RESOLVABLE)." })
  markDelivered(@Param("id") id: string, @Body() dto: MarkDeliveredDto, @Req() req?: { user?: { id?: string } }) {
    return this.outbox.markDelivered(id, dto, req?.user?.id);
  }
}

/** Internal job: send what is due. Same secret as the other internal jobs; not reachable from the internet (Caddy answers 404). */
@ApiTags("internal")
@Controller("api/v1/internal/notifications")
export class InternalNotificationOutboxController {
  constructor(private readonly outbox: NotificationOutboxService) {}

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("dispatch")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Send due customer notifications (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  async dispatch(@Headers("x-internal-cron-secret") secret?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(secret, expected)) throw new UnauthorizedException("Invalid internal cron secret");
    return this.outbox.dispatchDue(20);
  }
}
