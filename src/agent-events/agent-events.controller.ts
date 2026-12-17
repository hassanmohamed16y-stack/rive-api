import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { getAdminThrottleLimit } from "../common/utils/throttling";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { TelegramService } from "../telegram/telegram.service";
import { PushService } from "../push/push.service";
import { AgentEventsService } from "./agent-events.service";

const STATUSES = new Set(["pending", "sending", "delivered", "failed"]);

/**
 * Worker trigger for the agent outbox. Called every minute by the server cron
 * (private hosting) or by Vercel Cron. Same shared secret as the other
 * internal jobs (INTERNAL_CRON_SECRET), sent either as
 * `x-internal-cron-secret` or as `Authorization: Bearer <secret>` (Vercel Cron).
 */
@ApiTags("internal")
@Controller("api/v1/internal/agent-events")
export class InternalAgentEventsController {
  private readonly logger = new Logger(InternalAgentEventsController.name);

  constructor(
    private readonly agentEvents: AgentEventsService,
    @Optional() private readonly telegram?: TelegramService,
    @Optional() private readonly push?: PushService,
  ) {}

  private assertSecret(headerSecret?: string, authorization?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) {
      throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    }
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
    if (!timingSafeStringEqual(headerSecret, expected) && !timingSafeStringEqual(bearer, expected)) {
      throw new UnauthorizedException("Invalid internal cron secret");
    }
  }

  /** Public https address of this backend, as reached by the cron call. */
  private baseUrl(req?: { headers?: Record<string, unknown> }): string | undefined {
    if (process.env.TELEGRAM_WEBHOOK_BASE_URL) return process.env.TELEGRAM_WEBHOOK_BASE_URL;
    const h = req?.headers ?? {};
    const host = String(h["x-forwarded-host"] ?? h["host"] ?? "")
      .split(",")[0]
      .trim();
    if (!host || host.startsWith("localhost") || host.startsWith("127.")) return undefined;
    return `https://${host}`;
  }

  private async run(req?: { headers?: Record<string, unknown> }) {
    const summary = await this.agentEvents.dispatchDue(50);
    const telegram = await this.telegram?.dispatchPending(30);
    const inbox = await this.telegram?.processInbox(20).catch(() => null);
    await this.telegram?.cleanupInbox().catch(() => 0);
    const push = await this.push?.dispatchPending(30);
    const webhook = await this.telegram?.ensureWebhook(this.baseUrl(req));
    const cleaned = (await this.agentEvents.cleanup()) + ((await this.push?.cleanup()) ?? 0);
    if (summary.claimed > 0 || cleaned > 0) {
      this.logger.log(
        `Agent events: claimed ${summary.claimed}, delivered ${summary.delivered}, retried ${summary.retried}, failed ${summary.failed}, cleaned ${cleaned}`,
      );
    }
    return {
      ...summary,
      cleaned,
      telegram: telegram ?? null,
      telegram_inbox: inbox ?? null,
      telegram_webhook: webhook ?? null,
      push: push ?? null,
    };
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("dispatch")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Deliver pending agent events (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: false })
  async dispatch(
    @Headers("x-internal-cron-secret") headerSecret?: string,
    @Headers("authorization") authorization?: string,
    @Req() req?: { headers?: Record<string, unknown> },
  ) {
    this.assertSecret(headerSecret, authorization);
    return this.run(req);
  }

  /** Vercel Cron only issues GET requests. */
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Get("dispatch")
  @ApiOperation({ summary: "Deliver pending agent events (Vercel Cron)" })
  async dispatchGet(
    @Headers("x-internal-cron-secret") headerSecret?: string,
    @Headers("authorization") authorization?: string,
    @Req() req?: { headers?: Record<string, unknown> },
  ) {
    this.assertSecret(headerSecret, authorization);
    return this.run(req);
  }
}

/** P2b-S2-11: a missing, non-numeric or < 1 value gives the default; a huge one is capped. */
const clampInt = (raw: string | undefined, dflt: number, min: number, max: number): number => {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= min ? Math.min(max, n) : dflt;
};

@ApiTags("automation")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller(["api/v1/admin/agent-events"])
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminAgentEventsController {
  constructor(private readonly agentEvents: AgentEventsService) {}

  @RequirePermission("automation.view")
  @Get("stats")
  @ApiOperation({ summary: "Agent connection status and outbox counts" })
  stats() {
    return this.agentEvents.stats();
  }

  @RequirePermission("automation.view")
  @Get()
  @ApiOperation({ summary: "List outbox events (newest first)" })
  list(@Query("status") status?: string, @Query("page") page?: string, @Query("limit") limit?: string) {
    return this.agentEvents.list({
      status: status && STATUSES.has(status) ? status : undefined,
      page: clampInt(page, 1, 1, 10_000),
      limit: clampInt(limit, 20, 1, 100),
    });
  }

  @RequirePermission("automation.edit")
  @Post(":id/resend")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Re-queue a failed event (same event_id)" })
  async resend(@Param("id") id: string) {
    const ok = await this.agentEvents.resend(id);
    if (!ok) throw new NotFoundException("No failed event with this id");
    return { requeued: true, id };
  }
}
