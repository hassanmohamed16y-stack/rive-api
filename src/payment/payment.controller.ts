import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { SkipThrottle, Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiResponse, ApiTags, ApiQuery } from "@nestjs/swagger";
import { Request } from "express";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { OptionalJwtAuthGuard } from "../auth/optional-jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { AuthenticatedRequest } from "../common/types/authenticated-request";
import { CreateCheckoutSessionDto } from "./dto/create-checkout-session.dto";
import { RefundPaymentDto } from "./dto/refund-payment.dto";
import { ReconcilePartialErrorDto, ReconcileResponseDto } from "./dto/reconcile-response.dto";
import { RefundResultDto } from "./dto/refund-result.dto";
import { PaymentService } from "./payment.service";
import { PaymobService } from "./paymob.service";
import { getPaymobWebhookThrottleLimit } from "../common/utils/throttling";
import { orderActorFromUser } from "../common/utils/order-ownership";
import { guestSessionHashFromHeader } from "../guest-sessions/guest-session-id";

/** P2b-S1-006: per-IP ceiling for the provider callback route (it used to be unlimited). Default 120, set with PAYMOB_WEBHOOK_THROTTLE_LIMIT. */
export const PAYMOB_WEBHOOK_THROTTLE_LIMIT = getPaymobWebhookThrottleLimit();

@ApiTags("payments")
@Controller("api/v1/payments")
export class PaymentController {
  constructor(
    private readonly paymentService: PaymentService,
    private readonly paymobService: PaymobService,
  ) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBearerAuth()
  @ApiHeader({
    name: "X-Order-Access-Token",
    required: false,
    description: "Required for guest order checkout.",
  })
  @ApiHeader({
    name: "X-Guest-Session",
    required: false,
    description:
      "Opaque guest browser session id (sent by the storefront server) as an alternative to the access token.",
  })
  @Post("create-checkout-session")
  @ApiOperation({
    summary:
      "Create or reuse Paymob Checkout Session for an authenticated order owner, admin, or guest access-token holder",
  })
  @ApiResponse({
    status: 200,
    description: "Checkout session created successfully.",
  })
  @ApiResponse({ status: 403, description: "Unauthorized order access." })
  @ApiResponse({ status: 404, description: "Order not found." })
  @ApiResponse({ status: 400, description: "Order was already processed." })
  @ApiBody({
    schema: {
      type: "object",
      properties: {
        orderId: {
          type: "string",
          example: "cm123abc456def",
        },
      },
      required: ["orderId"],
    },
  })
  async createCheckoutSession(@Body() dto: CreateCheckoutSessionDto, @Req() req: AuthenticatedRequest) {
    return this.paymobService.createCheckoutSession(
      dto.orderId,
      orderActorFromUser(
        req.user,
        typeof req.headers?.["x-order-access-token"] === "string" ? req.headers["x-order-access-token"] : undefined,
        guestSessionHashFromHeader(req.headers?.["x-guest-session"]),
      ),
    );
  }

  // P2b-S1-006: a generous per-IP ceiling instead of no limit at all (Paymob's own retries stay far below it).
  @Throttle({ default: { limit: PAYMOB_WEBHOOK_THROTTLE_LIMIT, ttl: 60000 } })
  @Post("paymob-webhook")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Handle incoming Paymob payment callbacks/webhooks" })
  @ApiQuery({ name: "hmac", required: true, type: String })
  @ApiResponse({ status: 200, description: "Paymob webhook received and processed." })
  @ApiResponse({ status: 400, description: "Invalid webhook payload or signature." })
  async handlePaymobWebhook(@Req() req: Request, @Query("hmac") queryHmac?: unknown) {
    const rawOrBody = req.body;
    // P2b-S1-006: `?hmac=a&hmac=b` (array) or `?hmac[x]=1` (object) is a malformed request: a clean 400, never a TypeError/500.
    if (queryHmac !== undefined && typeof queryHmac !== "string") {
      throw new BadRequestException("Invalid webhook signature parameter");
    }
    const headerCandidate = req.headers["x-paymob-hmac"] ?? req.headers["hmac"];
    if (headerCandidate !== undefined && typeof headerCandidate !== "string") {
      throw new BadRequestException("Invalid webhook signature header");
    }
    return this.paymobService.handleWebhook(rawOrBody, queryHmac || headerCandidate);
  }

  @SkipThrottle()
  @Post("webhook")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Handle Stripe payment provider webhook events" })
  @ApiResponse({ status: 200, description: "Webhook received and processed." })
  @ApiResponse({ status: 400, description: "Invalid webhook payload or signature." })
  async handleWebhook(@Req() req: Request) {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));
    const signature = req.headers["stripe-signature"] as string | undefined;
    return this.paymentService.handleWebhook(rawBody, signature);
  }

  @SkipThrottle()
  @Post("stripe-webhook")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Handle Stripe payment provider webhook events" })
  @ApiResponse({ status: 200, description: "Webhook received and processed." })
  @ApiResponse({ status: 400, description: "Invalid webhook payload or signature." })
  async handleStripeWebhook(@Req() req: Request) {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));
    const signature = req.headers["stripe-signature"] as string | undefined;
    return this.paymentService.handleWebhook(rawBody, signature);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles("ADMIN")
  @RequirePermission("orders.refund")
  @ApiBearerAuth()
  @Post("refund")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Process a payment refund via Paymob (Admin only)" })
  @ApiResponse({
    status: 200,
    description: "Refund executed successfully (status CONFIRMED), or an earlier identical request replayed.",
    type: RefundResultDto,
  })
  @ApiResponse({
    status: 400,
    description:
      "Order not eligible for refund, or a partial amount was sent (code REFUND_PARTIAL_NOT_SUPPORTED: only the full order amount is accepted for an order that has not shipped; after shipping the amount is the value of the approved return's items, code REFUND_AMOUNT_MISMATCH if another amount is sent), or the Idempotency-Key was a FAILED attempt (REFUND_FAILED).",
  })
  @ApiResponse({
    status: 409,
    description:
      "A refund is already in progress (REFUND_IN_PROGRESS), its outcome is unknown and needs resolving (REFUND_OUTCOME_UNKNOWN), or the Idempotency-Key was used for a different refund (REFUND_KEY_REUSED).",
  })
  @ApiResponse({ status: 403, description: "Forbidden - Admin access required." })
  async refundPayment(
    @Body() dto: RefundPaymentDto,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.paymobService.refundTransaction(dto.orderId, dto.amount, {
      idempotencyKey,
      actorUserId: req?.user?.id,
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles("ADMIN")
  @RequirePermission("orders.refund")
  @ApiBearerAuth()
  @Post("reconcile")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Reconcile database payment records with Paymob API (Admin only)" })
  @ApiQuery({ name: "days", required: false, description: "Look back this many days (1-30, default 30)." })
  @ApiQuery({
    name: "audit",
    required: false,
    description:
      "true / 1 = also re-check orders already PAID or REFUNDED (read-only audit; never moves the saved scan position).",
  })
  @ApiQuery({
    name: "cursor",
    required: false,
    description:
      "Opaque nextCursor of an earlier answer: continue the scan exactly there. Without it a full scan continues where the last one stopped.",
  })
  @ApiResponse({
    status: 200,
    description: "Reconciliation ran. Check `complete` and `scan.hasMore`: a truncated scan is not complete.",
    type: ReconcileResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: "days is not an integer 1-30, or cursor is malformed (code RECONCILE_CURSOR_INVALID).",
  })
  @ApiResponse({
    status: 409,
    description: "Another reconciliation is running (code RECONCILE_ALREADY_RUNNING). Nothing was done; retry later.",
  })
  @ApiResponse({
    status: 502,
    description:
      "Paymob is unusable: its credentials were refused (code PAYMOB_AUTH_FAILED), or a whole batch of lookups failed transiently. The body still reports what the refund recovery did on its own (phases, refundRecovery, unconfirmedRefunds).",
    type: ReconcilePartialErrorDto,
  })
  @ApiResponse({
    status: 503,
    description:
      "Paymob is not configured (phases.paymob = not_configured, same partial body), or the lock is unavailable / lost (code RECONCILE_LOCK_UNAVAILABLE).",
    type: ReconcilePartialErrorDto,
  })
  async reconcilePayments(
    @Query("days") days?: string,
    @Query("audit") audit?: string,
    @Query("cursor") cursor?: string,
  ) {
    let parsedDays = 30;
    if (days !== undefined) {
      const num = Number(days);
      if (!Number.isInteger(num) || num < 1 || num > 30) {
        throw new BadRequestException("days parameter must be an integer between 1 and 30");
      }
      parsedDays = num;
    }

    const isAudit = audit === "true" || audit === "1";

    return this.paymobService.reconcilePayments(parsedDays, isAudit, cursor);
  }
}
