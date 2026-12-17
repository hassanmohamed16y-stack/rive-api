import {
  BadRequestException,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Query,
  UnauthorizedException,
  Headers,
} from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Inject, forwardRef } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { ReconcileResponseDto } from "../payment/dto/reconcile-response.dto";
import { PaymobService } from "../payment/paymob.service";
import { OrdersService } from "./orders.service";

/**
 * Internal-only endpoint invoked by an external scheduler (GitHub Actions scheduled
 * workflow / Cloud Scheduler / system cron) to expire lapsed PENDING order reservations,
 * replacing the previous in-process setInterval in OrdersService.
 *
 * Authenticated via a shared secret (INTERNAL_CRON_SECRET), compared using
 * timingSafeStringEqual to avoid leaking timing information about the secret. This is
 * intentionally NOT a JwtAuthGuard/RolesGuard route: it is meant to be called by
 * infrastructure, not by end users or admins.
 */
@ApiTags("internal")
@Controller("api/v1/internal")
export class InternalOrdersController {
  private readonly logger = new Logger(InternalOrdersController.name);

  constructor(
    private readonly ordersService: OrdersService,
    @Inject(forwardRef(() => PaymobService))
    private readonly paymobService: PaymobService,
  ) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("expire-reservations")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Expire lapsed PENDING order reservations (internal cron only)",
  })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  @ApiResponse({
    status: 200,
    description: "expiredCount, processed, failed, hasMore (call again while true), timedOut.",
  })
  @ApiResponse({
    status: 401,
    description: "Missing or invalid internal cron secret.",
  })
  @ApiResponse({
    status: 403,
    description: "INTERNAL_CRON_SECRET is not configured on this server.",
  })
  async expireReservations(@Headers("x-internal-cron-secret") providedSecret?: string) {
    const expectedSecret = process.env.INTERNAL_CRON_SECRET;

    if (!expectedSecret) {
      this.logger.error("Rejected expire-reservations call: INTERNAL_CRON_SECRET is not configured");
      throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    }

    if (!timingSafeStringEqual(providedSecret, expectedSecret)) {
      this.logger.warn("Rejected expire-reservations call: invalid internal cron secret");
      throw new UnauthorizedException("Invalid internal cron secret");
    }

    const result = await this.ordersService.expirePendingReservationsBatch();
    this.logger.log(
      `Expired ${result.expiredCount} of ${result.processed} processed reservation(s)` +
        `${result.failed ? `, ${result.failed} failed` : ""}${result.hasMore ? "; more remain - call again" : ""}`,
    );
    return result;
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("reconcile-paymob")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Reconcile database payment records with Paymob API (internal cron only)",
  })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  @ApiQuery({ name: "days", required: false, description: "Look back this many days (1-30, default 2)." })
  @ApiQuery({ name: "audit", required: false })
  @ApiQuery({
    name: "cursor",
    required: false,
    description:
      "Opaque scan.nextCursor of an earlier answer; without it a full scan continues where the last one stopped.",
  })
  @ApiResponse({
    status: 200,
    description: "Reconciliation ran. `complete` is false while candidates remain (scan.hasMore).",
    type: ReconcileResponseDto,
  })
  @ApiResponse({ status: 409, description: "Another reconciliation is running (code RECONCILE_ALREADY_RUNNING)." })
  @ApiResponse({
    status: 401,
    description: "Missing or invalid internal cron secret.",
  })
  @ApiResponse({
    status: 403,
    description: "INTERNAL_CRON_SECRET is not configured on this server.",
  })
  async reconcilePaymob(
    @Headers("x-internal-cron-secret") providedSecret?: string,
    @Query("days") days?: string,
    @Query("audit") audit?: string,
    @Query("cursor") cursor?: string,
  ) {
    const expectedSecret = process.env.INTERNAL_CRON_SECRET;

    if (!expectedSecret) {
      this.logger.error("Rejected reconcile-paymob call: INTERNAL_CRON_SECRET is not configured");
      throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    }

    if (!timingSafeStringEqual(providedSecret, expectedSecret)) {
      this.logger.warn("Rejected reconcile-paymob call: invalid internal cron secret");
      throw new UnauthorizedException("Invalid internal cron secret");
    }

    let parsedDays = 2;
    if (days !== undefined) {
      const num = Number(days);
      if (!Number.isInteger(num) || num < 1 || num > 30) {
        throw new BadRequestException("days parameter must be an integer between 1 and 30");
      }
      parsedDays = num;
    }

    const isAudit = audit === "true" || audit === "1";

    const result = await this.paymobService.reconcilePayments(parsedDays, isAudit, cursor);
    this.logger.log(
      `Reconciled Paymob payments: checked ${result.checkedCount}, repaired ${result.repairedCount}, manual review ${result.manualReviewCount}, found ${result.mismatchesCount} mismatch(es)${result.scan.hasMore ? ", more candidates remain (hasMore)" : ""}`,
    );
    return result;
  }
}
