import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { getAdminThrottleLimit } from "../common/utils/throttling";
import { RequireAgentScope } from "../agent-api/agent-principal";
import { AgentServiceTokenGuard } from "../agent-api/agent-service-token.guard";
import { InboxQueryDto } from "./dto/inbox-query.dto";
import { CreatePushSubscriptionDto, PushPreferencesDto } from "./dto/push-subscription.dto";
import { RaiseAlertDto } from "./dto/raise-alert.dto";
import { PushService, kindsForUser } from "./push.service";
import { ReportsService } from "./reports.service";
import { AnyAdmin, RequirePermission } from "../auth/permissions.decorator";

type AdminRequest = {
  user?: { id: string; roleName?: string; permissions?: string[] };
  headers?: Record<string, unknown>;
};

/**
 * The admin app's own notification settings. Every admin manages only the
 * devices they subscribed themselves, so these routes need no extra permission;
 * what each device receives is still filtered by the admin's permissions.
 */
@ApiTags("admin-push")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller("api/v1/admin/push")
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminPushController {
  constructor(private readonly push: PushService) {}

  private userId(req: AdminRequest): string {
    const id = req.user?.id;
    if (!id) throw new NotFoundException("User not found");
    return id;
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Get("config")
  @ApiOperation({ summary: "Web Push public key and whether push works on this server" })
  config() {
    return this.push.config();
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Get("kinds")
  @ApiOperation({ summary: "Notification kinds the current admin may receive" })
  kinds(@Req() req: AdminRequest) {
    return kindsForUser(req.user ?? {}).map(({ kind, label, level }) => ({ kind, label, level }));
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Get("inbox")
  @ApiOperation({ summary: "Notifications the current admin may see (newest first)" })
  inbox(@Req() req: AdminRequest, @Query() query: InboxQueryDto) {
    return this.push.inbox(
      { id: this.userId(req), roleName: req.user?.roleName, permissions: req.user?.permissions },
      { limit: query.limit, before: query.before ? new Date(query.before) : null },
    );
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Post("inbox/read")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Mark every notification as read" })
  markRead(@Req() req: AdminRequest) {
    return this.push.markInboxRead(this.userId(req));
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Post("inbox/:id/read")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Mark ONE notification as read (only one the admin may see)" })
  markOneRead(@Req() req: AdminRequest, @Param("id") id: string) {
    return this.push.markNotificationRead(
      { id: this.userId(req), roleName: req.user?.roleName, permissions: req.user?.permissions },
      id,
    );
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Get("subscriptions")
  @ApiOperation({ summary: "The current admin's devices" })
  list(@Req() req: AdminRequest) {
    return this.push.listDevices(this.userId(req));
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Post("subscriptions")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Register (or refresh) this device for notifications" })
  async subscribe(@Req() req: AdminRequest, @Body() dto: CreatePushSubscriptionDto) {
    const { enabled } = await this.push.config();
    if (!enabled) throw new ServiceUnavailableException("Push notifications are not configured");
    const ua = req.headers?.["user-agent"];
    return this.push.upsertDevice(this.userId(req), {
      endpoint: dto.endpoint,
      p256dh: dto.keys.p256dh,
      auth: dto.keys.auth,
      label: dto.label,
      userAgent: typeof ua === "string" ? ua : null,
      kinds: dto.kinds,
      quietStart: dto.quietStart,
      quietEnd: dto.quietEnd,
    });
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Patch("subscriptions/:id")
  @ApiOperation({ summary: "Change a device's name, kinds or quiet hours" })
  async update(@Req() req: AdminRequest, @Param("id") id: string, @Body() dto: PushPreferencesDto) {
    const ok = await this.push.updateDevice(this.userId(req), id, dto);
    if (!ok) throw new NotFoundException("Device not found");
    return { updated: true };
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Delete("subscriptions/:id")
  @ApiOperation({ summary: "Stop notifications on a device" })
  async remove(@Req() req: AdminRequest, @Param("id") id: string) {
    const ok = await this.push.removeDevice(this.userId(req), id);
    if (!ok) throw new NotFoundException("Device not found");
    return { removed: true };
  }

  @AnyAdmin("Own devices and own inbox only: every query is scoped to req.user.id")
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("subscriptions/:id/test")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Send a test notification to one of my devices" })
  async test(@Req() req: AdminRequest, @Param("id") id: string) {
    const result = await this.push.sendTest(this.userId(req), id);
    if (result === "not_found") throw new NotFoundException("Device not found");
    if (result === "disabled") throw new ServiceUnavailableException("Push notifications are not configured");
    return { sent: result === "sent" };
  }
}

/** n8n raises system alerts here so they reach the admin app too (Telegram stays as is). */
@ApiTags("agent")
@ApiBearerAuth()
@Throttle({ default: { limit: 120, ttl: 60000 } })
@UseGuards(AgentServiceTokenGuard)
@Controller("api/v1/agent/alerts")
export class AgentAlertsController {
  constructor(private readonly push: PushService) {}

  @Post()
  @RequireAgentScope("alerts:write")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Add a system alert to the admin notifications" })
  async raise(@Body() dto: RaiseAlertDto) {
    const result = await this.push.raiseAlert({
      level: dto.level,
      code: dto.code,
      title: dto.title,
      detail: dto.detail,
      dedupeKey: dto.dedupe_key,
    });
    void this.push.kick();
    return result;
  }
}

/** Small numbers for the admin app (today's goal, order profit). */
@ApiTags("admin-reports")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller("api/v1/admin/reports")
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get("today")
  @RequirePermission("stats.view")
  @ApiOperation({ summary: "Today's sales (Cairo), orders and the daily goal" })
  today() {
    return this.reports.today();
  }

  @Get("orders/:id/profit")
  @RequirePermission("products.edit")
  @ApiOperation({ summary: "Order profit after product cost (null when a cost is missing)" })
  async orderProfit(@Param("id") id: string) {
    const result = await this.reports.orderProfit(id);
    if (!result) throw new NotFoundException("Order not found");
    return result;
  }
}
