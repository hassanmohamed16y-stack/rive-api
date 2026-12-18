import { Body, Controller, Get, Param, Post, Req, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiConsumes, ApiHeader, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { OptionalJwtAuthGuard } from "../auth/optional-jwt-auth.guard";
import { AuthenticatedRequest } from "../common/types/authenticated-request";
import { CreateOrderDto } from "./dto/create-order.dto";
import { TrackOrderDto } from "./dto/track-order.dto";
import { OrdersService } from "./orders.service";
import { MAX_IMAGE_BYTES } from "../upload/upload.service";
import { UploadedImageFile } from "../upload/uploaded-image-file.type";
import { isOrderOwnedByActor, orderActorFromUser } from "../common/utils/order-ownership";
import { guestSessionHashFromHeader } from "../guest-sessions/guest-session-id";
import { toCustomerOrderView } from "./order-customer-view";

@ApiTags("orders")
@Controller("api/v1/orders")
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  private getGuestAccessToken(req: AuthenticatedRequest): string | undefined {
    return typeof req.headers?.["x-order-access-token"] === "string" ? req.headers["x-order-access-token"] : undefined;
  }

  private actorOf(req: AuthenticatedRequest) {
    return orderActorFromUser(
      req.user,
      this.getGuestAccessToken(req),
      guestSessionHashFromHeader(req.headers?.["x-guest-session"]),
    );
  }

  /**
   * Ownership is enforced by `OrdersService.findOne` itself (via the shared
   * `isOrderOwnedByActor` helper), which throws a 404 - not a 403 - for any
   * actor that isn't the order's owner/guest-token holder/an admin. This
   * keeps the response indistinguishable from "order does not exist" for
   * both guest and authenticated callers, instead of leaking existence via
   * a 403 vs 404 split.
   */
  private findOrderForActor(orderNumber: string, req: AuthenticatedRequest) {
    return this.ordersService.findOne(orderNumber, this.actorOf(req));
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("track")
  @ApiOperation({
    summary: "Track guest order status by order number and shipping phone",
  })
  @ApiResponse({
    status: 200,
    description: "Order tracking details retrieved successfully",
  })
  @ApiResponse({
    status: 404,
    description: "Order tracking info not found or invalid phone number",
  })
  async track(@Body() dto: TrackOrderDto, @Req() req?: { ip?: string }) {
    return this.ordersService.trackOrder(dto, req?.ip);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post()
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({
    summary: "Create a new order (supports guest and authenticated users)",
  })
  @ApiResponse({ status: 201, description: "Order created successfully" })
  @ApiResponse({
    status: 400,
    description:
      "Invalid order data or insufficient stock; or a card (ONLINE) order while card payment is not available (code CARD_PAYMENT_UNAVAILABLE, nothing is created or reserved).",
  })
  @ApiResponse({
    status: 409,
    description:
      "The idempotencyKey was already used for a DIFFERENT order payload (code IDEMPOTENCY_KEY_CONFLICT): nothing is created and the original order is not revealed. The same key with the same payload (ignoring case and surrounding whitespace) returns the original order.",
  })
  async create(@Body() dto: CreateOrderDto, @Req() req: AuthenticatedRequest) {
    const userId = req.user?.userId;
    const order = await this.ordersService.create(dto, userId);
    // The guest access token is returned here, to the buyer, and nowhere else (P2b-S1-009).
    return toCustomerOrderView(order, { includeGuestToken: order.guestAccessToken });
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Get(":orderNumber")
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBearerAuth()
  @ApiHeader({
    name: "X-Order-Access-Token",
    required: false,
    description: "Required to access a guest order.",
  })
  @ApiHeader({
    name: "X-Guest-Session",
    required: false,
    description:
      "Opaque guest browser session id (sent by the storefront server) as an alternative to the access token.",
  })
  @ApiOperation({
    summary: "Retrieve an order as its authenticated owner, an admin, or its guest access-token holder",
  })
  @ApiResponse({
    status: 200,
    description: "Order details retrieved successfully",
  })
  @ApiResponse({
    status: 404,
    description: "Order not found, or the requester is not its owner/admin/guest-token holder",
  })
  async findOne(@Param("orderNumber") orderNumber: string, @Req() req: AuthenticatedRequest) {
    // Allow-listed view, never the raw row and never the guest token, also for staff (P2b-S1-004, P2b-S1-009).
    return toCustomerOrderView(await this.findOrderForActor(orderNumber, req));
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post(":orderNumber/cancel")
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBearerAuth()
  @ApiHeader({
    name: "X-Order-Access-Token",
    required: false,
    description: "Required to cancel a guest order.",
  })
  @ApiHeader({
    name: "X-Guest-Session",
    required: false,
    description:
      "Opaque guest browser session id (sent by the storefront server) as an alternative to the access token.",
  })
  @ApiOperation({
    summary: "Cancel a pending order as its authenticated owner, an admin, or its guest access-token holder",
  })
  @ApiResponse({ status: 200, description: "Order cancelled successfully" })
  @ApiResponse({
    status: 404,
    description: "Order not found, or the requester is not its owner/admin/guest-token holder",
  })
  @ApiResponse({
    status: 409,
    description: "Only pending orders can be cancelled",
  })
  async cancel(@Param("orderNumber") orderNumber: string, @Req() req: AuthenticatedRequest) {
    // P2b-S1-001: staff who are not the owner need `orders.update_status` (`orders.view` alone is read-only).
    const actor = this.actorOf(req);
    const order = await this.ordersService.findOne(orderNumber, actor, "orders.update_status");
    const owned = isOrderOwnedByActor(
      order,
      actor.guestSessionHash ? await this.ordersService.withGuestSessionGrant(actor, order.id) : actor,
    );
    const kind = !owned ? "staff" : order.userId ? "owner" : "guest";
    return toCustomerOrderView(
      await this.ordersService.cancelByOrderNumber(order.orderNumber, { kind, userId: req.user?.userId }),
    );
  }

  /** Screenshot of an InstaPay / Vodafone Cash transfer (JPEG, PNG or WEBP, 4MB max). */
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post(":orderNumber/payment-proof")
  @UseGuards(OptionalJwtAuthGuard)
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_IMAGE_BYTES } }))
  @ApiConsumes("multipart/form-data")
  @ApiBearerAuth()
  @ApiHeader({
    name: "X-Order-Access-Token",
    required: false,
    description: "Required for a guest order.",
  })
  @ApiHeader({
    name: "X-Guest-Session",
    required: false,
    description:
      "Opaque guest browser session id (sent by the storefront server) as an alternative to the access token.",
  })
  @ApiOperation({ summary: "Upload the transfer screenshot for an InstaPay / Vodafone Cash order" })
  @ApiResponse({ status: 201, description: "Screenshot saved; the owner will review it." })
  @ApiResponse({ status: 400, description: "Not a transfer order, not waiting for payment, or bad image." })
  @ApiResponse({ status: 404, description: "Order not found or not yours." })
  async uploadPaymentProof(
    @Param("orderNumber") orderNumber: string,
    @UploadedFile() file: UploadedImageFile | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ordersService.uploadPaymentProof(orderNumber, file, this.actorOf(req));
  }
}
