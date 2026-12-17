import { getAdminThrottleLimit } from "../common/utils/throttling";
import { Throttle } from "@nestjs/throttler";
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  UseInterceptors,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  forwardRef,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { PermissionsGuard } from "../auth/permissions.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { AuthenticatedRequest } from "../common/types/authenticated-request";
import { PaymobService } from "../payment/paymob.service";
import { AdminOrdersQueryDto } from "./dto/admin-orders-query.dto";
import { CreateManualOrderDto } from "./dto/create-manual-order.dto";
import { RefundOrderDto } from "./dto/refund-order.dto";
import { SettleCardPaymentDto } from "./dto/settle-card-payment.dto";
import { RefundResultDto, ResolveRefundResultDto } from "../payment/dto/refund-result.dto";
import { StripGuestCredentialsInterceptor } from "../common/interceptors/strip-guest-credentials.interceptor";
import { ResolveRefundDto } from "./dto/resolve-refund.dto";
import { UpdateOrderShippingDto } from "./dto/update-order-shipping.dto";
import { UpdateOrderStatusDto } from "./dto/update-order-status.dto";
import { OrdersService } from "./orders.service";
import { RefundsService } from "../refunds/refunds.service";
import { ReturnsService } from "../returns/returns.service";

/** Same rule as PermissionsGuard: full_admin has every permission, others need the key. */
function canViewRefunds(user?: AuthenticatedRequest["user"]): boolean {
  return hasAnyPermission(user, ["refunds.view"]);
}

function hasAnyPermission(user: AuthenticatedRequest["user"] | undefined, keys: string[]): boolean {
  const u = user as { roleName?: string; permissions?: string[] } | undefined;
  return u?.roleName === "full_admin" || keys.some((k) => (u?.permissions ?? []).includes(k));
}

@ApiTags("admin orders")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller(["api/admin/orders", "api/v1/admin/orders"])
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@UseInterceptors(StripGuestCredentialsInterceptor)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminOrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    @Inject(forwardRef(() => PaymobService))
    private readonly paymobService: PaymobService,
    private readonly refunds: RefundsService,
    @Optional() private readonly returns?: ReturnsService,
  ) {}

  @Get()
  @RequirePermission("orders.view")
  @ApiOperation({
    summary: "List all orders with status, payment status, search, date filtering and pagination (Admin)",
  })
  @ApiQuery({ name: "status", required: false, enum: OrderStatus })
  @ApiQuery({ name: "paymentStatus", required: false, enum: PaymentStatus })
  @ApiQuery({ name: "search", required: false, type: String })
  @ApiQuery({ name: "startDate", required: false, type: String })
  @ApiQuery({ name: "endDate", required: false, type: String })
  @ApiResponse({
    status: 200,
    description: "Paginated orders returned.",
    schema: {
      properties: {
        data: { type: "array", items: { type: "object" } },
        meta: { type: "object" },
      },
    },
  })
  async findAll(@Query() query: AdminOrdersQueryDto) {
    return this.ordersService.findAll(query, query);
  }

  @Get("payments-summary")
  @RequirePermission("orders.view")
  @ApiOperation({ summary: "Payment totals per payment status over ALL orders, computed by the database (Admin)" })
  @ApiResponse({
    status: 200,
    description: "{ byStatus, paid: { count, totalAmount, withTransactionId, withoutTransactionId }, generatedAt }",
  })
  async paymentsSummary() {
    return this.ordersService.paymentsSummary();
  }

  @Post("manual")
  @RequirePermission("orders.create")
  @ApiOperation({ summary: "Create an order for a sale made outside the website (Admin)" })
  @ApiResponse({ status: 201, description: "Manual order created." })
  async createManual(@Body() dto: CreateManualOrderDto, @Req() req: AuthenticatedRequest) {
    if (dto.paid === true && !hasAnyPermission(req.user, ["orders.confirm_payment"])) {
      throw new ForbiddenException("Recording an order as already paid requires the orders.confirm_payment permission");
    }
    return this.ordersService.createManual(dto, req.user!.id);
  }

  @Get(":id")
  @RequirePermission("orders.view")
  @ApiOperation({ summary: "Get an order by id with full detail (Admin)" })
  @ApiResponse({ status: 200, description: "Order returned successfully." })
  @ApiResponse({ status: 404, description: "Order not found." })
  async findOne(@Param("id") id: string, @Req() req: AuthenticatedRequest) {
    const order = await this.ordersService.findByIdForAdmin(id);
    // Every refund attempt of the order (any state), so the page can show them and block a new
    // refund while one is still open. Refund attempts are refunds.view data (Phase 4B.1): without
    // it the field is left out; the refund action itself still refuses while one is open.
    // Phase 4C: the order's returns (orders.view, like the returns list) and whether the Refund
    // action can be used now, computed by the backend (for whoever can refund or see refunds).
    const extra = {
      ...(this.returns ? { returns: await this.returns.forOrder(order.id) } : {}),
      ...(hasAnyPermission(req.user, ["orders.refund", "refunds.view"])
        ? { refundEligibility: await this.paymobService.refundEligibility(order.id) }
        : {}),
    };
    if (!canViewRefunds(req.user)) return { ...order, ...extra };
    const refundPage = await this.refunds.forOrderPage(order.id);
    return { ...order, ...extra, refunds: refundPage.items, refundsHasMore: refundPage.hasMore };
  }

  @Patch(":id/status")
  @RequirePermission("orders.update_status")
  @ApiOperation({ summary: "Transition an order to a valid status (Admin)" })
  @ApiResponse({ status: 200, description: "Order status updated." })
  @ApiResponse({ status: 409, description: "Invalid order status transition." })
  async updateStatus(@Param("id") id: string, @Body() dto: UpdateOrderStatusDto, @Req() req: AuthenticatedRequest) {
    // P2b-S1-003: recording a refund changes the books, so it needs the refund permission even when
    // it goes through the status route (the route guard only checks orders.update_status).
    if (dto.status === OrderStatus.REFUNDED && !hasAnyPermission(req.user, ["orders.refund"])) {
      throw new ForbiddenException("Marking an order as refunded requires the orders.refund permission");
    }
    // Setting an order to PAID is confirming a payment: it needs orders.confirm_payment, not only update_status.
    if (dto.status === OrderStatus.PAID && !hasAnyPermission(req.user, ["orders.confirm_payment"])) {
      throw new ForbiddenException("Marking an order as paid requires the orders.confirm_payment permission");
    }
    return this.ordersService.transitionStatus(id, dto.status, req.user!.id);
  }

  @Patch(":id/shipping")
  @RequirePermission("orders.update_status")
  @ApiOperation({ summary: "Update order shipping tracking and address details (Admin)" })
  @ApiResponse({ status: 200, description: "Order shipping details updated successfully." })
  @ApiResponse({ status: 404, description: "Order not found." })
  async updateShipping(@Param("id") id: string, @Body() dto: UpdateOrderShippingDto, @Req() req: AuthenticatedRequest) {
    return this.ordersService.updateShipping(id, dto, req.user!.id, {
      mayEditLockedAddress: hasAnyPermission(req.user, ["orders.edit_shipping_address"]),
    });
  }

  @Patch(":id/confirm-transfer")
  @RequirePermission("orders.confirm_payment")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Confirm an InstaPay / Vodafone Cash transfer arrived; the order becomes paid (Admin)" })
  @ApiResponse({ status: 200, description: "Order marked as paid." })
  @ApiResponse({ status: 400, description: "Order is not paid by transfer." })
  @ApiResponse({ status: 409, description: "Order is no longer waiting for its transfer." })
  async confirmTransfer(@Param("id") id: string, @Req() req: AuthenticatedRequest) {
    return this.ordersService.confirmTransferPayment(id, req.user!.id);
  }

  @Patch(":id/cod-collected")
  @RequirePermission("orders.confirm_payment")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Mark COD order payment as collected (PAID) (Admin)",
  })
  @ApiResponse({ status: 200, description: "COD payment marked as collected." })
  @ApiResponse({ status: 400, description: "Order is not COD or not in SHIPPED/DELIVERED status." })
  @ApiResponse({ status: 404, description: "Order not found." })
  async markCodCollected(@Param("id") id: string, @Req() req: AuthenticatedRequest) {
    return this.ordersService.markCodCollected(id, req.user!.id);
  }

  @Post(":id/refund")
  @RequirePermission("orders.refund")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Process a payment refund for an order via Paymob Refund API (Admin)",
  })
  @ApiResponse({
    status: 200,
    description:
      "Refund executed successfully via Paymob (status CONFIRMED), or an earlier identical request replayed.",
    type: RefundResultDto,
  })
  @ApiResponse({
    status: 400,
    description:
      "Order not eligible for refund, a partial amount was sent (code REFUND_PARTIAL_NOT_SUPPORTED: only the full order amount is accepted for an order that has not shipped; after shipping the amount is the value of the approved return's items, code REFUND_AMOUNT_MISMATCH if another amount is sent), or Paymob refused.",
  })
  @ApiResponse({
    status: 409,
    description:
      "A refund is already in progress (REFUND_IN_PROGRESS), its outcome is unknown and needs resolving (REFUND_OUTCOME_UNKNOWN), or the Idempotency-Key was used for a different refund (REFUND_KEY_REUSED).",
  })
  async refundOrder(
    @Param("id") id: string,
    @Body() dto: RefundOrderDto,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    // Send the same Idempotency-Key when retrying: Paymob is never called twice for one key.
    return this.paymobService.refundTransaction(id, dto?.amount, {
      idempotencyKey,
      actorUserId: req?.user?.id,
    });
  }

  @Post(":id/settle-card-payment")
  @RequirePermission("orders.refund")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Settle a card order whose payment confirmation was lost (Admin)",
    description:
      "Asks Paymob for the transaction and settles the order only if it is a successful payment of exactly this order (same Paymob order id, reference, amount, currency). A pending order becomes paid; an already closed order only gets the transaction recorded so it can be refunded.",
  })
  @ApiResponse({ status: 200, description: "Settled." })
  @ApiResponse({ status: 400, description: "Paymob's answer does not settle this order (code names the reason)." })
  @ApiResponse({ status: 409, description: "The order already has its payment recorded (ALREADY_SETTLED)." })
  async settleCardPayment(
    @Param("id") id: string,
    @Body() dto: SettleCardPaymentDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.paymobService.settleCardPayment(id, {
      actorUserId: req.user!.id,
      paymobTransactionId: dto?.paymobTransactionId,
    });
  }

  @Post(":id/refunds/:refundId/resolve")
  @RequirePermission("refunds.resolve")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Resolve a refund whose Paymob outcome was unknown, after checking the Paymob dashboard (Admin)",
  })
  @ApiResponse({
    status: 200,
    description:
      "Refund resolved (CONFIRMED or FAILED). The same decision repeated returns the stored result with replayed=true.",
    type: ResolveRefundResultDto,
  })
  @ApiResponse({
    status: 400,
    description: "Missing note / Paymob reference / verification (code REFUND_RESOLUTION_*).",
  })
  @ApiResponse({ status: 404, description: "Refund not found for this order (code REFUND_NOT_FOUND)." })
  @ApiResponse({
    status: 409,
    description:
      "Refund is not in the unknown state, or the reference is in use (code REFUND_NOT_RESOLVABLE / REFUND_REFERENCE_IN_USE).",
  })
  async resolveRefund(
    @Param("id") id: string,
    @Param("refundId") refundId: string,
    @Body() dto: ResolveRefundDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.paymobService.resolveUnknownRefund(
      refundId,
      {
        outcome: dto.outcome,
        note: dto.note,
        paymobReference: dto.paymobReference,
        confirmVerified: dto.confirmVerified,
      },
      req?.user?.id,
      id,
    );
  }

  @Delete(":id")
  @RequirePermission("orders.delete")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Permanently delete an order; stock it still holds is returned (Admin)",
  })
  @ApiResponse({ status: 200, description: "Order deleted." })
  @ApiResponse({ status: 404, description: "Order not found." })
  async remove(@Param("id") id: string, @Req() req: AuthenticatedRequest) {
    return this.ordersService.deleteOrderPermanently(id, req.user!.id);
  }
}
