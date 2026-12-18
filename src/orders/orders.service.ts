import * as crypto from "crypto";
import { restockUnshippedOrderInTransaction } from "./restock";
import { isLiveProductStatus } from "../products/product-visibility";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ThrottlerException } from "@nestjs/throttler";
import { buildOrderSearchWhere } from "./order-search";
import { OrderStatus, PaymentMethod, PaymentStatus, Prisma } from "../generated/prisma/client";
import { evaluateFraud, fraudConfigFromEnv, fraudNoteText } from "./fraud-rules";
import { Decimal } from "@prisma/client/runtime/client";
import { CreateManualOrderDto } from "./dto/create-manual-order.dto";
import { AuditLogService } from "../audit-log/audit-log.service";
import { assertCustomerMayPlaceOrder } from "../customers/customer-deletion-policy";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationOutboxService } from "../notifications/outbox/notification-outbox.service";
import { netRevenue } from "../common/utils/revenue-query";
import { stripGuestCredentials } from "../common/utils/strip-guest-credentials";
import {
  guestTokenExpiryFrom,
  hashGuestToken,
  isOrderOwnedByActor,
  mayAccessAnyOrder,
  type OrderActor,
} from "../common/utils/order-ownership";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { computeCouponDiscount } from "../common/utils/coupon-discount";
import { emailUsageKey } from "../common/utils/email-key";
import { maskPhoneLast3, normalizeEgyptianPhone } from "../common/utils/phone-normalization";
import { buildPaginationMeta, PaginationInput, resolvePagination } from "../common/utils/pagination";
import { PrismaService } from "../prisma/prisma.service";
import { AgentEventsService } from "../agent-events/agent-events.service";
import { UploadService } from "../upload/upload.service";
import { UploadedImageFile } from "../upload/uploaded-image-file.type";
import { PushService } from "../push/push.service";
import {
  toAddress,
  toContractStatus,
  toOrderLines,
  toOrderRef,
  toPiasters,
  toStockChanged,
} from "../agent-events/agent-events.mapper";
import {
  CARD_PAYMENT_UNAVAILABLE,
  isCardPaymentAvailable,
  isCardPaymentsGateOpen,
} from "../payment/card-payments-gate";
import { CreateOrderDto } from "./dto/create-order.dto";
import { IDEMPOTENCY_KEY_CONFLICT, StoredOrderForIdempotency, idempotencyPayloadMatches } from "./idempotency-payload";
import { TrackOrderDto } from "./dto/track-order.dto";
import { UpdateOrderShippingDto } from "./dto/update-order-shipping.dto";
import { getGuestCodReservationMinutes } from "../common/utils/throttling";

const RESERVATION_DURATION_MS = 30 * 60 * 1000;
/** P2-A-002: unconfirmed guest COD orders one phone number may keep open at the same time. */
const MAX_OPEN_GUEST_COD_ORDERS_PER_PHONE = 3;
/** InstaPay / Vodafone Cash: the customer has a day to send the money and the screenshot. */
const TRANSFER_HOLD_MS = 24 * 60 * 60 * 1000;
/** After a transfer screenshot is uploaded the hold is extended once, for the owner to review it. */
const PROOF_REVIEW_HOLD_MS = 72 * 60 * 60 * 1000;
/** RIV-REV-044: one expiry call handles at most this many lapsed orders, within this time budget. */
export const EXPIRE_BATCH_SIZE = 100;
export const EXPIRE_BATCH_SIZE_MAX = 500;
export const EXPIRE_TIME_BUDGET_MS = 20_000;
export const TRANSFER_METHODS: readonly PaymentMethod[] = [PaymentMethod.INSTAPAY, PaymentMethod.VODAFONE_CASH];
export const isTransferMethod = (method: PaymentMethod | string | null | undefined) =>
  TRANSFER_METHODS.includes(method as PaymentMethod);

/** Trims a UTM value, drops control characters, returns null when empty. */
function cleanUtm(value: string | undefined, max: number): string | null {
  const cleaned = (value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

const allowedTransitions: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [OrderStatus.CONFIRMED, OrderStatus.PAID, OrderStatus.CANCELLED, OrderStatus.EXPIRED],
  CONFIRMED: [OrderStatus.PROCESSING, OrderStatus.PAID, OrderStatus.CANCELLED],
  PROCESSING: [OrderStatus.SHIPPED, OrderStatus.PAID, OrderStatus.CANCELLED],
  PAID: [OrderStatus.CONFIRMED, OrderStatus.PROCESSING, OrderStatus.SHIPPED, OrderStatus.REFUNDED],
  SHIPPED: [OrderStatus.DELIVERED, OrderStatus.REFUNDED],
  DELIVERED: [OrderStatus.REFUNDED],
  CANCELLED: [],
  REFUNDED: [],
  EXPIRED: [],
};

const orderInclude = {
  items: {
    include: {
      productVariant: {
        include: {
          product: true,
        },
      },
    },
  },
} satisfies Prisma.OrderInclude;

/** Statuses in which the order's items are still deducted from stock and not shipped. */
const ORDER_STATUSES_HOLDING_STOCK: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.PAID,
];

/** The order-track limiter sweeps expired entries once it remembers more order numbers than this. */
export const TRACK_RATE_MAP_SWEEP_AT = 2000;

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);
  private readonly orderTrackRateMap = new Map<string, number[]>();
  private readonly orderTrackByOrderMap = new Map<string, number[]>();
  private trackMissCount = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly agentEvents?: AgentEventsService,
    @Optional() private readonly uploadService?: UploadService,
    @Optional() private readonly push?: PushService,
    @Optional() private readonly notificationOutbox?: NotificationOutboxService,
  ) {}

  // ---------------------------------------------------------------------------
  // AI agent events (EVENTS_CONTRACT.md). All of these run inside the business
  // transaction, write to the outbox only, and can never fail the order.
  // ---------------------------------------------------------------------------

  private async emitStockChanges(
    tx: Prisma.TransactionClient,
    items: { productVariantId: string; quantity: number }[],
    sign: 1 | -1,
    reason: "sale" | "cancel",
    orderNumber: string,
  ) {
    if (!this.agentEvents || items.length === 0) return;
    const deltas = new Map<string, number>();
    for (const item of items) {
      deltas.set(item.productVariantId, (deltas.get(item.productVariantId) ?? 0) + sign * item.quantity);
    }
    const variants = await tx.productVariant.findMany({
      where: { id: { in: [...deltas.keys()] } },
      select: { id: true, sku: true, stock: true, productId: true },
    });
    for (const variant of variants) {
      await this.agentEvents.enqueueInTx(
        tx,
        "stock.changed",
        toStockChanged(variant, deltas.get(variant.id) ?? 0, reason, orderNumber),
      );
    }
  }

  private async emitStatusChanged(
    tx: Prisma.TransactionClient,
    orderId: string,
    from: OrderStatus,
    actor: "customer" | "admin" | "system",
    reason?: string,
  ) {
    if (!this.agentEvents) return;
    const order = await this.findOrderDetailsById(tx, orderId);
    if (order.status === from) return;
    const ref = toOrderRef(order);
    await this.agentEvents.enqueueInTx(tx, "order.status_changed", {
      order: ref,
      from: toContractStatus(from, order.paymentMethod),
      to: ref.status,
      backend_from: from,
      backend_to: order.status,
      actor,
      ...(reason ? { reason } : {}),
    });

    if (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.EXPIRED) {
      await this.agentEvents.enqueueInTx(tx, "order.cancelled", {
        order: ref,
        reason_code: reason ?? (order.status === OrderStatus.EXPIRED ? "reservation_expired" : `${actor}_cancelled`),
        actor,
        was_paid: order.paymentStatus === PaymentStatus.PAID,
      });
      await this.emitStockChanges(tx, order.items, 1, "cancel", order.orderNumber);
    }
  }

  private async emitOrderCreated(
    tx: Prisma.TransactionClient,
    order: Prisma.OrderGetPayload<{ include: typeof orderInclude }>,
  ) {
    if (!this.agentEvents) return;
    await this.agentEvents.enqueueInTx(tx, "order.created", {
      order: toOrderRef(order),
      lines: toOrderLines(order.items),
      address: toAddress(order),
      customer_name: order.customerName ?? null,
      subtotal_piasters: toPiasters(order.subtotal),
      discount_piasters: toPiasters(order.discount),
      shipping_piasters: toPiasters(order.shippingFee),
      cod_fee_piasters: toPiasters(order.codFee),
      coupon_code: order.couponCode ?? null,
      is_gift: false,
      utm:
        order.utmSource || order.utmMedium || order.utmCampaign
          ? {
              source: order.utmSource ?? null,
              medium: order.utmMedium ?? null,
              campaign: order.utmCampaign ?? null,
              content: order.utmContent ?? null,
            }
          : null,
      customer_note: order.notes ?? null,
    });
    await this.emitStockChanges(tx, order.items, -1, "sale", order.orderNumber);
  }

  /** Best-effort immediate send after commit (no-op when the agent link is off). */
  private async kickAgent() {
    await this.agentEvents?.kick();
  }

  /**
   * P2-A-007: 3 lookups a minute per (order number, caller address), so a stranger hammering one order
   * number from his own address cannot lock the real customer out. Because the address is not enough to
   * bound phone-number guessing (rotating addresses), every order number also has a higher ceiling
   * (30 a minute) over all addresses together.
   */
  private checkOrderTrackRateLimit(orderNumber: string, ip?: string): void {
    const now = Date.now();
    const windowMs = 60_000;
    const recent = (map: Map<string, number[]>, key: string) =>
      (map.get(key) || []).filter((ts) => now - ts < windowMs);

    const pairKey = `${ip ?? "unknown"}|${orderNumber}`;
    const pair = recent(this.orderTrackRateMap, pairKey);
    const all = recent(this.orderTrackByOrderMap, orderNumber);
    if (pair.length >= 3 || all.length >= 30) {
      throw new ThrottlerException("Too Many Requests");
    }
    pair.push(now);
    all.push(now);
    this.orderTrackRateMap.set(pairKey, pair);
    this.orderTrackByOrderMap.set(orderNumber, all);

    // Without eviction every order number ever asked about stayed in memory for good (slow memory
    // growth an attacker could drive with random numbers, ORD-01). Sweep expired entries once the map is big.
    for (const map of [this.orderTrackRateMap, this.orderTrackByOrderMap]) {
      if (map.size > TRACK_RATE_MAP_SWEEP_AT) {
        for (const [key, times] of map) {
          if (times.every((ts) => now - ts >= windowMs)) map.delete(key);
        }
      }
    }
  }

  /** Test hook: how many order numbers the track limiter currently remembers. */
  trackRateMapSize(): number {
    return this.orderTrackRateMap.size;
  }

  async onModuleInit() {
    // Expire any reservations that lapsed while the process was offline. Ongoing expiry is
    // driven externally by POST /api/v1/internal/expire-reservations, invoked by an external cron/scheduler,
    // instead of an in-process setInterval — this avoids redundant work across instances.
    await this.expirePendingReservations().catch((error: unknown) => {
      this.logger.error(
        "Unable to expire pending order reservations",
        error instanceof Error ? error.stack : undefined,
      );
    });
  }

  private async findOrderDetailsById(client: PrismaService | Prisma.TransactionClient, orderId: string) {
    return client.order.findUniqueOrThrow({
      where: { id: orderId },
      include: orderInclude,
    });
  }

  private generateOrderNumber(): string {
    const timestamp = Date.now().toString().slice(-8);
    const random = crypto.randomBytes(4).toString("hex").toUpperCase();
    return `RIV-${timestamp}-${random}`;
  }

  private generateGuestAccessToken(): string {
    return crypto.randomBytes(32).toString("hex");
  }

  private assertTransition(currentStatus: OrderStatus, nextStatus: OrderStatus) {
    if (currentStatus !== nextStatus && !allowedTransitions[currentStatus].includes(nextStatus)) {
      throw new ConflictException(`Cannot transition order from ${currentStatus} to ${nextStatus}`);
    }
  }

  /**
   * A repeated idempotency key returns the original order only to the same buyer (the same logged-in
   * user, or a guest again, with the same phone) AND only for the same order: same basket, quantities,
   * delivery details, coupon and payment method (B2, see idempotency-payload.ts). Otherwise the key
   * alone would hand out someone else's order (with its guest access token), or silently return an
   * old order for a changed basket. Any difference is the same 409; it never says which part differed.
   */
  private async replayIdempotentOrder<
    T extends {
      id: string;
      userId: string | null;
      shippingPhone: string | null;
      guestAccessTokenHash: string | null;
    } & StoredOrderForIdempotency,
  >(existing: T, userId: string | undefined, phone: string | null, dto: CreateOrderDto) {
    const sameBuyer = (existing.userId ?? null) === (userId ?? null);
    const samePhone = phone !== null && existing.shippingPhone === phone;
    if (!sameBuyer || !samePhone || !idempotencyPayloadMatches(existing, dto)) {
      throw new ConflictException({
        message: "This idempotency key was already used for a different order",
        code: IDEMPOTENCY_KEY_CONFLICT,
      });
    }
    if (existing.userId !== null || !existing.guestAccessTokenHash) return { ...existing, guestAccessToken: undefined };
    // Only a hash of the guest token is stored, so the original token cannot be handed out again. A replay (for example after a lost
    // response) therefore gets a fresh token, returned once, and the stored hash is replaced; the expiry date is unchanged.
    const guestAccessToken = this.generateGuestAccessToken();
    const guestAccessTokenHash = hashGuestToken(guestAccessToken);
    await this.prisma.order.update({ where: { id: existing.id }, data: { guestAccessTokenHash } });
    return { ...existing, guestAccessTokenHash, guestAccessToken };
  }

  private cardPaymentUnavailable() {
    return new BadRequestException({
      message: "Card payment is not available right now",
      code: CARD_PAYMENT_UNAVAILABLE,
    });
  }

  async create(dto: CreateOrderDto, userId?: string) {
    if (dto.idempotencyKey) {
      const existing = await this.prisma.order.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        include: orderInclude,
      });
      if (existing) {
        return this.replayIdempotentOrder(existing, userId, normalizeEgyptianPhone(dto.shippingPhone), dto);
      }
    }

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException("Order must include at least one item");
    }

    const variantIds = new Set<string>();
    for (const item of dto.items) {
      if (variantIds.has(item.productVariantId)) {
        throw new BadRequestException("Duplicate product variant in order");
      }
      variantIds.add(item.productVariantId);
    }

    const paymentMethod = dto.paymentMethod ?? PaymentMethod.ONLINE;
    const isCod = paymentMethod === PaymentMethod.COD;
    const isTransfer = isTransferMethod(paymentMethod);

    // A card (ONLINE) order is refused while card payment is not available, before anything is
    // written or reserved: first the server gate (no database needed), then the business switch
    // at the top of the transaction below. It is never turned into another payment method.
    if (paymentMethod === PaymentMethod.ONLINE && !isCardPaymentsGateOpen()) {
      throw this.cardPaymentUnavailable();
    }

    if (!dto.shippingPhone || !dto.shippingPhone.trim()) {
      throw new BadRequestException("Shipping phone is required");
    }
    const sanitizedPhone = normalizeEgyptianPhone(dto.shippingPhone);
    if (!sanitizedPhone) {
      throw new BadRequestException("Invalid Egyptian phone number");
    }

    // RIV-REV-076: every product is physical, so every payment method (card included) needs a delivery
    // address. It is checked here, before any stock is reserved or any coupon is used.
    if (!dto.shippingAddress || !dto.shippingAddress.trim()) {
      throw new BadRequestException(
        isCod ? "Shipping address is required for COD orders" : "Shipping address is required",
      );
    }

    const guestAccessToken = userId ? undefined : this.generateGuestAccessToken();
    const guestAccessTokenExpiresAt = guestAccessToken ? guestTokenExpiryFrom() : undefined;
    // P2-A-002: a guest COD order is not verified by anything yet, so it holds its stock only for a short
    // window (GUEST_COD_RESERVATION_MINUTES); staff confirming it stops the clock. A signed-in customer's
    // COD order keeps no expiry, as before.
    const reservationExpiresAt = isCod
      ? userId
        ? null
        : new Date(Date.now() + getGuestCodReservationMinutes() * 60_000)
      : new Date(Date.now() + (isTransfer ? TRANSFER_HOLD_MS : RESERVATION_DURATION_MS));

    const order = await this.prisma
      .$transaction(async (tx) => {
        // RIV-REV-082: lock the customer row (shared) and re-check the account in THIS transaction, so an order can never
        // be inserted after a customer-erasure approval has passed its active-order check. Lock order: User -> the rest.
        if (userId) await assertCustomerMayPlaceOrder(tx, userId);
        const siteSettings = await tx.siteSettings?.findUnique({
          where: { id: "default" },
        });

        if (paymentMethod === PaymentMethod.ONLINE && !isCardPaymentAvailable(siteSettings)) {
          throw this.cardPaymentUnavailable();
        }
        if (isCod && siteSettings && siteSettings.codEnabled === false) {
          throw new BadRequestException("Cash on Delivery (COD) is currently disabled");
        }
        if (
          paymentMethod === PaymentMethod.INSTAPAY &&
          !(siteSettings?.instapayEnabled && siteSettings.instapayAddress)
        ) {
          throw new BadRequestException("InstaPay is not available right now");
        }
        if (
          paymentMethod === PaymentMethod.VODAFONE_CASH &&
          !(siteSettings?.vodafoneCashEnabled && siteSettings.vodafoneCashNumber)
        ) {
          throw new BadRequestException("Vodafone Cash is not available right now");
        }
        const variants = await tx.productVariant.findMany({
          where: { id: { in: [...variantIds] } },
          include: { product: true },
        });
        const variantsById = new Map(variants.map((variant) => [variant.id, variant]));
        const orderItemsData = dto.items.map((item) => {
          const variant = variantsById.get(item.productVariantId);
          if (!variant) {
            throw new NotFoundException(`Product variant ${item.productVariantId} was not found`);
          }
          if (
            !variant.isAvailable ||
            Boolean(variant.product.deletedAt) ||
            !isLiveProductStatus(variant.product.status)
          ) {
            throw new BadRequestException(`Product variant ${item.productVariantId} is unavailable`);
          }
          const unitPrice = new Decimal(variant.price);
          return {
            productVariantId: variant.id,
            quantity: item.quantity,
            unitPrice: unitPrice.toString(),
            totalPrice: unitPrice.times(item.quantity).toString(),
          };
        });

        // P2-A-002: one phone number keeps at most MAX_OPEN_GUEST_COD_ORDERS_PER_PHONE unconfirmed guest COD
        // orders open. Serialised per phone so parallel requests cannot all pass the count.
        if (isCod && !userId) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`guestcod:${sanitizedPhone}`}, 0))`;
          const open = await tx.order.count({
            where: {
              paymentMethod: PaymentMethod.COD,
              userId: null,
              status: OrderStatus.PENDING,
              shippingPhone: sanitizedPhone,
            },
          });
          // A retry of an order that already exists (same idempotency key) is answered with that order
          // (below), never refused by the cap; only looked up when the cap is reached.
          if (
            open >= MAX_OPEN_GUEST_COD_ORDERS_PER_PHONE &&
            !(
              dto.idempotencyKey &&
              (await tx.order.findUnique({ where: { idempotencyKey: dto.idempotencyKey }, select: { id: true } }))
            )
          ) {
            throw new BadRequestException(
              "This phone number already has orders waiting for confirmation. Please wait for them to be confirmed or cancelled.",
            );
          }
        }

        // Atomic stock decrement within transaction: condition `stock >= item.quantity` prevents
        // race conditions and overselling when multiple concurrent orders target the same variant.
        for (const item of orderItemsData) {
          const updated = await tx.productVariant.updateMany({
            where: {
              id: item.productVariantId,
              isAvailable: true,
              stock: { gte: item.quantity },
            },
            data: { stock: { decrement: item.quantity } },
          });
          if (updated.count !== 1) {
            throw new BadRequestException(`Insufficient stock for variant ${item.productVariantId}`);
          }
        }

        const subtotal = orderItemsData.reduce((sum, item) => sum.plus(new Decimal(item.totalPrice)), new Decimal(0));

        if (siteSettings?.minimumOrderAmount && new Decimal(siteSettings.minimumOrderAmount).greaterThan(0)) {
          const minAmount = new Decimal(siteSettings.minimumOrderAmount);
          if (subtotal.lessThan(minAmount)) {
            throw new BadRequestException(`Minimum order amount is ${minAmount.toString()}`);
          }
        }

        let discount = new Decimal(0);
        let couponId: string | undefined;
        let couponCode: string | undefined;

        if (dto.couponCode) {
          const normalizedCode = dto.couponCode.trim().toUpperCase();
          const coupon = await tx.coupon.findUnique({
            where: { code: normalizedCode },
          });

          if (!coupon || !coupon.isActive) {
            throw new BadRequestException("Coupon is invalid or inactive");
          }

          if (coupon.expiresAt && coupon.expiresAt < new Date()) {
            throw new BadRequestException("Coupon has expired");
          }

          if (coupon.minOrderAmount && subtotal.lessThan(new Decimal(coupon.minOrderAmount))) {
            throw new BadRequestException(
              `Minimum order amount for this coupon is ${coupon.minOrderAmount.toString()}`,
            );
          }

          if (coupon.usagePerCustomer !== null && coupon.usagePerCustomer !== undefined) {
            // Guests are counted by phone, so a "once per customer" coupon can't be reused by
            // simply checking out without an account.
            // Serialize concurrent checkouts of the same customer on this coupon (COUP-01). The count below
            // and the order insert are separate statements, so without this lock parallel requests (each on a
            // different product, so no stock row serializes them) all counted 0 and all got the discount.
            // The lock is released at commit/rollback; the keys are sorted so two requests never deadlock.
            // The same person with another phone number is still stopped by the e-mail: the check matches the
            // phone, the account AND the hashed, normalised e-mail (older orders without a key: the plain address).
            const emailKey = emailUsageKey(dto.customerEmail);
            const lockKeys = [
              `coupon:${coupon.id}:phone:${sanitizedPhone}`,
              ...(userId ? [`coupon:${coupon.id}:user:${userId}`] : []),
              ...(emailKey ? [`coupon:${coupon.id}:email:${emailKey}`] : []),
            ].sort();
            for (const key of lockKeys) {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
            }
            const userUsageCount = await tx.order.count({
              where: {
                OR: [
                  ...(userId ? [{ userId }] : []),
                  { shippingPhone: sanitizedPhone },
                  ...(emailKey
                    ? [
                        { customerEmailKey: emailKey },
                        { customerEmail: { equals: dto.customerEmail!.trim(), mode: "insensitive" as const } },
                      ]
                    : []),
                ],
                couponId: coupon.id,
                status: { notIn: [OrderStatus.CANCELLED, OrderStatus.EXPIRED] },
              },
            });
            if (userUsageCount >= coupon.usagePerCustomer) {
              throw new BadRequestException("Coupon customer usage limit reached");
            }
          }

          const whereClause: Prisma.CouponWhereInput = {
            id: coupon.id,
            isActive: true,
          };
          if (coupon.usageLimit !== null && coupon.usageLimit !== undefined) {
            whereClause.usageCount = { lt: coupon.usageLimit };
          }

          const updatedCoupon = await tx.coupon.updateMany({
            where: whereClause,
            data: { usageCount: { increment: 1 } },
          });

          if (updatedCoupon.count !== 1) {
            throw new BadRequestException("Coupon usage limit reached");
          }

          couponId = coupon.id;
          couponCode = coupon.code;

          const couponVal =
            typeof coupon.value === "object" && coupon.value !== null && "toNumber" in (coupon.value as any)
              ? (coupon.value as any).toNumber()
              : Number(coupon.value);

          // Never more than the goods total, even for an old >100% coupon; rounded to the piaster before the total is built.
          discount = computeCouponDiscount(subtotal, coupon.type, couponVal);
        }

        if (!dto.shippingCity || !dto.shippingCity.trim()) {
          throw new BadRequestException("Shipping city is required");
        }

        const shippingCityTrimmed = dto.shippingCity.trim();
        const activeZones = await tx.shippingZone.findMany({
          where: { isActive: true },
        });

        const matchingZone = activeZones.find(
          (zone) => zone.cityLabel.trim().toLowerCase() === shippingCityTrimmed.toLowerCase(),
        );

        if (!matchingZone) {
          throw new BadRequestException(`No active shipping zone found for city "${dto.shippingCity}"`);
        }

        let shippingFee = new Decimal(matchingZone.price);

        if (siteSettings?.freeShippingThreshold && new Decimal(siteSettings.freeShippingThreshold).greaterThan(0)) {
          const threshold = new Decimal(siteSettings.freeShippingThreshold);
          const subtotalAfterDiscount = subtotal.minus(discount);
          if (subtotalAfterDiscount.greaterThanOrEqualTo(threshold)) {
            shippingFee = new Decimal(0);
          }
        }

        const totalBeforeCodFee = Decimal.max(subtotal.minus(discount).plus(shippingFee), new Decimal(0));

        let codFee = new Decimal(0);
        if (isCod) {
          if (siteSettings?.codMaxAmount && new Decimal(siteSettings.codMaxAmount).greaterThan(0)) {
            const maxAmount = new Decimal(siteSettings.codMaxAmount);
            if (totalBeforeCodFee.greaterThan(maxAmount)) {
              throw new BadRequestException(
                `Order total exceeds maximum allowed amount for COD (${maxAmount.toString()} EGP)`,
              );
            }
          }

          if (siteSettings?.codFee) {
            codFee = new Decimal(siteSettings.codFee);
          }
        }

        const totalAmount = totalBeforeCodFee.plus(codFee);

        const created = await tx.order.create({
          data: {
            orderNumber: this.generateOrderNumber(),
            idempotencyKey: dto.idempotencyKey || null,
            userId,
            guestAccessTokenHash: guestAccessToken ? hashGuestToken(guestAccessToken) : undefined,
            guestAccessTokenExpiresAt,
            status: OrderStatus.PENDING,
            paymentStatus: PaymentStatus.PENDING,
            paymentMethod,
            codFee: codFee.toString(),
            subtotal: subtotal.toString(),
            discount: discount.toString(),
            shippingFee: shippingFee.toString(),
            totalAmount: totalAmount.toString(),
            customerName: dto.customerName,
            customerEmail: dto.customerEmail,
            customerEmailKey: emailUsageKey(dto.customerEmail),
            shippingAddress: dto.shippingAddress,
            shippingCity: dto.shippingCity,
            shippingCountry: dto.shippingCountry,
            shippingPhone: sanitizedPhone,
            shippingZipCode: dto.shippingZipCode,
            notes: dto.notes,
            marketingOptIn: dto.marketingOptIn === true,
            adsConsent: dto.adsConsent === true,
            utmSource: cleanUtm(dto.utmSource, 100),
            utmMedium: cleanUtm(dto.utmMedium, 100),
            utmCampaign: cleanUtm(dto.utmCampaign, 150),
            utmContent: cleanUtm(dto.utmContent, 150),
            reservationExpiresAt,
            couponId,
            couponCode,
            items: { create: orderItemsData },
          },
          include: orderInclude,
        });
        await this.emitOrderCreated(tx, created);
        // Customer confirmations (WhatsApp + e-mail) are written with the order and sent by the outbox worker
        // (timeouts, backoff, dead-letter, one row per order+type). Card orders are confirmed when paid.
        // P2b-S1-007: a guest COD order is not verified, so no message goes to its phone / e-mail until
        // staff confirm it (see transitionStatus). A signed-in customer's order is confirmed at once.
        if (created.paymentMethod !== PaymentMethod.ONLINE && this.notificationOutbox && !(isCod && !userId)) {
          await NotificationOutboxService.enqueueOrderCreatedInTx(tx as never, created);
        }
        return created;
      })
      .catch(async (error) => {
        if (isPrismaErrorCode(error, "P2002") && dto.idempotencyKey) {
          const existing = await this.prisma.order.findUnique({
            where: { idempotencyKey: dto.idempotencyKey },
            include: orderInclude,
          });
          if (existing) {
            return this.replayIdempotentOrder(existing, userId, sanitizedPhone, dto);
          }
        }
        throw error;
      });

    await this.kickAgent();

    // Best-effort immediate send; if it fails or times out the cron/outbox worker retries (the row is already durable).
    if (order.paymentMethod !== PaymentMethod.ONLINE && this.notificationOutbox && !(isCod && !userId)) {
      void this.notificationOutbox
        .dispatchDue(5)
        .catch((error: unknown) =>
          this.logger.warn(
            `Immediate notification dispatch failed for ${order.orderNumber}: ${error instanceof Error ? error.name : "error"}`,
          ),
        );
    }

    return {
      ...order,
      // The plain token exists only here (a new order) or in a replay result; it is never read back from the database.
      guestAccessToken: (order as { guestAccessToken?: string }).guestAccessToken ?? guestAccessToken,
    };
  }

  /**
   * Order typed in by staff for a sale made outside the website. Same stock rules as the
   * public checkout (atomic decrement), but the shipping fee and discount are set by staff.
   */
  async createManual(dto: CreateManualOrderDto, actorUserId: string) {
    const ids = new Set<string>();
    for (const item of dto.items) {
      if (ids.has(item.productVariantId)) {
        throw new BadRequestException("Duplicate product variant in order");
      }
      ids.add(item.productVariantId);
    }
    const phone = normalizeEgyptianPhone(dto.shippingPhone);
    if (!phone) throw new BadRequestException("Invalid Egyptian phone number");

    // Manual orders are always handled as COD orders (status stays CONFIRMED until shipped), so
    // they can be cancelled and their stock returned like any other COD order.
    const paymentMethod = PaymentMethod.COD;
    const paid = dto.paid === true;

    const order = await this.prisma.$transaction(async (tx) => {
      const variants = await tx.productVariant.findMany({
        where: { id: { in: [...ids] } },
        include: { product: true },
      });
      const byId = new Map(variants.map((v) => [v.id, v]));
      const itemsData = dto.items.map((item) => {
        const variant = byId.get(item.productVariantId);
        if (!variant) {
          throw new NotFoundException(`Product variant ${item.productVariantId} was not found`);
        }
        if (
          !variant.isAvailable ||
          Boolean(variant.product.deletedAt) ||
          !isLiveProductStatus(variant.product.status)
        ) {
          throw new BadRequestException(`Product variant ${item.productVariantId} is unavailable`);
        }
        const unitPrice = new Decimal(variant.price);
        return {
          productVariantId: variant.id,
          quantity: item.quantity,
          unitPrice: unitPrice.toString(),
          totalPrice: unitPrice.times(item.quantity).toString(),
        };
      });

      for (const item of itemsData) {
        const updated = await tx.productVariant.updateMany({
          where: {
            id: item.productVariantId,
            isAvailable: true,
            stock: { gte: item.quantity },
          },
          data: { stock: { decrement: item.quantity } },
        });
        if (updated.count !== 1) {
          throw new BadRequestException(`Insufficient stock for variant ${item.productVariantId}`);
        }
      }

      const subtotal = itemsData.reduce((sum, item) => sum.plus(new Decimal(item.totalPrice)), new Decimal(0));
      const discount = Decimal.min(new Decimal(dto.discount ?? 0), subtotal);
      const shippingFee = new Decimal(dto.shippingFee ?? 0);
      const total = subtotal.minus(discount).plus(shippingFee);

      const created = await tx.order.create({
        data: {
          orderNumber: this.generateOrderNumber(),
          status: OrderStatus.CONFIRMED,
          paymentStatus: paid ? PaymentStatus.PAID : PaymentStatus.PENDING,
          paymentMethod,
          channel: dto.channel,
          codFee: "0",
          subtotal: subtotal.toString(),
          discount: discount.toString(),
          shippingFee: shippingFee.toString(),
          totalAmount: total.toString(),
          customerName: dto.customerName.trim(),
          customerEmail: dto.customerEmail || null,
          shippingAddress: dto.shippingAddress,
          shippingCity: dto.shippingCity,
          shippingCountry: "Egypt",
          shippingPhone: phone,
          notes: dto.notes,
          updatedById: actorUserId,
          reservationExpiresAt: null,
          items: { create: itemsData },
        },
        include: orderInclude,
      });
      await this.emitOrderCreated(tx, created);
      // RIV-REV-028: the audit entry says WHAT was created (lines, amounts, payment) and is written in the same transaction,
      // so a manual order (which moves stock and can be recorded as paid) never exists without a complete trail.
      await this.auditLogService.recordStrict(
        {
          userId: actorUserId,
          action: "order.create_manual",
          entityType: "Order",
          entityId: created.id,
          changes: {
            orderNumber: created.orderNumber,
            channel: dto.channel,
            status: created.status,
            paymentMethod,
            paymentStatus: created.paymentStatus,
            recordedAsPaid: paid,
            items: itemsData.map((i) => ({
              productVariantId: i.productVariantId,
              quantity: i.quantity,
              unitPrice: i.unitPrice,
              totalPrice: i.totalPrice,
            })),
            subtotal: subtotal.toString(),
            discount: discount.toString(),
            shippingFee: shippingFee.toString(),
            totalAmount: total.toString(),
            stockDecremented: itemsData.map((i) => ({ productVariantId: i.productVariantId, quantity: i.quantity })),
            customer: {
              name: dto.customerName.trim(),
              phoneLast4: phone.slice(-4),
              hasEmail: Boolean(dto.customerEmail),
            },
            shippingCity: dto.shippingCity,
          },
        },
        tx,
      );
      return created;
    });

    await this.kickAgent();
    await this.flagIfSuspicious(order);
    return order;
  }

  /**
   * T11: optional anti-fraud flagging (FRAUD_RULES_MODE=flag, default off = no query, no note). Runs after the order exists and can
   * never fail or change it: at most one internal note for staff.
   */
  private async flagIfSuspicious(order: {
    id: string;
    shippingPhone: string | null;
    customerName: string | null;
    paymentMethod: PaymentMethod;
    totalAmount: Prisma.Decimal | number | string;
  }) {
    const cfg = fraudConfigFromEnv({
      FRAUD_RULES_MODE: process.env.FRAUD_RULES_MODE,
      FRAUD_MIN_SCORE: process.env.FRAUD_MIN_SCORE,
      FRAUD_HIGH_COD_EGP: process.env.FRAUD_HIGH_COD_EGP,
      FRAUD_BLOCKED_PHONES: process.env.FRAUD_BLOCKED_PHONES,
    });
    if (cfg.mode !== "flag") return;
    try {
      const phone = order.shippingPhone ?? "";
      const now = Date.now();
      const [otherOrdersLast24h, cancelledLast30d, deliveredEver] = await Promise.all([
        this.prisma.order.count({
          where: { shippingPhone: phone, id: { not: order.id }, createdAt: { gte: new Date(now - 86_400_000) } },
        }),
        this.prisma.order.count({
          where: {
            shippingPhone: phone,
            status: { in: [OrderStatus.CANCELLED, OrderStatus.EXPIRED] },
            createdAt: { gte: new Date(now - 30 * 86_400_000) },
          },
        }),
        this.prisma.order.count({ where: { shippingPhone: phone, status: OrderStatus.DELIVERED } }),
      ]);
      const verdict = evaluateFraud(
        {
          phone,
          customerName: order.customerName ?? "",
          isCod: order.paymentMethod === PaymentMethod.COD,
          total: Number(order.totalAmount),
          otherOrdersLast24h,
          cancelledLast30d,
          deliveredEver,
        },
        cfg,
      );
      if (!verdict.flagged) return;
      await this.prisma.internalNote.create({
        data: { content: fraudNoteText(verdict), entityType: "Order", entityId: order.id },
      });
    } catch (error) {
      this.logger.warn(
        `Fraud check skipped for order ${order.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async markPaid(orderId: string, updatedById?: string) {
    return this.prisma.$transaction((tx) => this.markPaidInTransaction(tx, orderId, updatedById));
  }

  async markPaidInTransaction(tx: Prisma.TransactionClient, orderId: string, updatedById?: string) {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException("Order not found");
    if (order.status === OrderStatus.PAID) return this.findOrderDetailsById(tx, orderId);
    this.assertTransition(order.status, OrderStatus.PAID);
    // `status: order.status` makes this a compare-and-set: if the order was cancelled or expired
    // (stock already returned) after we read it, nothing is updated and the caller gets a conflict
    // instead of a paid order whose pieces are back on sale.
    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        status: order.status,
        paymentStatus: { not: PaymentStatus.PAID },
      },
      data: {
        status: OrderStatus.PAID,
        paymentStatus: PaymentStatus.PAID,
        reservationExpiresAt: null,
        ...(updatedById ? { updatedById } : {}),
      },
    });
    if (updated.count !== 1) throw new ConflictException("Order reservation has expired");
    await this.emitStatusChanged(tx, orderId, order.status, updatedById ? "admin" : "system");
    return this.findOrderDetailsById(tx, orderId);
  }

  /**
   * The customer's screenshot of an InstaPay / Vodafone Cash transfer. Allowed for the
   * order's owner (or guest token holder) while the order still waits for the money;
   * a new screenshot replaces the old one. The first screenshot extends the hold to 72h
   * (the owner has to review it) and notifies the dashboard; it never removes the expiry.
   */
  async uploadPaymentProof(orderNumber: string, file: UploadedImageFile | undefined, actor: OrderActor) {
    if (!file) throw new BadRequestException("Choose the screenshot of the transfer");
    const order = await this.findOne(orderNumber, actor, "orders.update_status");
    if (!isTransferMethod(order.paymentMethod)) {
      throw new BadRequestException("This order is not paid by transfer");
    }
    if (order.status !== OrderStatus.PENDING || order.paymentStatus !== PaymentStatus.PENDING) {
      throw new BadRequestException("This order is not waiting for a transfer");
    }
    if (!this.uploadService) throw new ServiceUnavailableException("Uploads are not available right now");

    // P2-C-001: claim the order BEFORE the file leaves for the storage provider. The claim is a
    // compare-and-set on what was read (still waiting for a transfer, still the same proof), so an
    // order that was paid / expired / given another proof meanwhile never gets an upload, and no
    // orphan file is created for it.
    const stillTheSame = {
      id: order.id,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      paymentProofUrl: order.paymentProofUrl ?? null,
    };
    const claimed = await this.prisma.order.updateMany({ where: stillTheSame, data: { updatedAt: new Date() } });
    if (claimed.count !== 1) {
      throw new BadRequestException("This order is not waiting for a transfer");
    }

    const { ref: url } = await this.uploadService.uploadPrivateImage(file, "rive-payment-proofs");
    const now = new Date();
    const updated = await this.prisma.order.updateMany({
      where: stillTheSame,
      data: {
        paymentProofUrl: url,
        paymentProofAt: now,
        // Extend the hold once (first screenshot only). It used to be cleared, so any image
        // could keep the stock reserved forever.
        ...(order.paymentProofAt ? {} : { reservationExpiresAt: new Date(now.getTime() + PROOF_REVIEW_HOLD_MS) }),
      },
    });
    if (updated.count !== 1) {
      this.logger.warn(
        `Payment proof ${url} for order ${order.id} was not stored: the order changed during the upload`,
      );
      // The file is referenced by nothing now; remove it (best effort, never changes the answer).
      const removed = await this.uploadService.deletePrivateImage(url).catch(() => false);
      if (!removed) this.logger.warn(`Orphan payment proof ${url} could not be removed; clean it up by hand`);
      throw new BadRequestException("This order is not waiting for a transfer");
    }

    const methodLabel = order.paymentMethod === PaymentMethod.INSTAPAY ? "إنستا باي" : "فودافون كاش";
    if (this.push) {
      await this.push.notify(
        `transfer-proof:${order.id}:${now.getTime()}`,
        this.push.draft(
          "payment.transfer_proof",
          `صورة تحويل محتاجة مراجعة — ${order.orderNumber}`,
          `${methodLabel} • ${Number(order.totalAmount)} ج.م • ${order.customerName ?? ""}`.trim(),
          `/dashboard/orders/${order.id}`,
        ),
      );
    }
    await this.auditLogService.record({
      userId: actor.userId,
      action: "order.payment-proof-uploaded",
      entityType: "Order",
      entityId: order.id,
      changes: { method: order.paymentMethod },
    });
    return { orderNumber: order.orderNumber, paymentProofUrl: url, paymentProofAt: now };
  }

  /** The owner checked the transfer arrived: the order becomes paid. */
  async confirmTransferPayment(orderId: string, actorUserId?: string) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException("Order not found");
    if (!isTransferMethod(order.paymentMethod)) {
      throw new BadRequestException("This order is not paid by transfer");
    }
    if (order.paymentStatus === PaymentStatus.PAID) {
      return this.findByIdForAdmin(orderId);
    }
    if (order.status !== OrderStatus.PENDING) {
      throw new ConflictException("Only an order still waiting for its transfer can be confirmed");
    }
    return this.transitionStatus(orderId, OrderStatus.PAID, actorUserId);
  }

  async markCodCollected(orderId: string, actorUserId?: string) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id: orderId } });
      if (!order) {
        throw new NotFoundException("Order not found");
      }

      if (order.paymentMethod !== PaymentMethod.COD) {
        throw new BadRequestException("Order is not a COD order");
      }

      if (order.status !== OrderStatus.SHIPPED && order.status !== OrderStatus.DELIVERED) {
        throw new BadRequestException(
          `COD collection can only be performed for orders in SHIPPED or DELIVERED status (current: ${order.status})`,
        );
      }

      if (order.paymentStatus === PaymentStatus.PAID) {
        return this.findOrderDetailsById(tx, orderId);
      }

      // Compare-and-set on the state that was validated above: two concurrent "collected" clicks
      // (double submit / two staff) must record the payment once and emit ONE payment.succeeded.
      const collected = await tx.order.updateMany({
        where: {
          id: orderId,
          paymentMethod: PaymentMethod.COD,
          status: { in: [OrderStatus.SHIPPED, OrderStatus.DELIVERED] },
          paymentStatus: { not: PaymentStatus.PAID },
        },
        data: {
          paymentStatus: PaymentStatus.PAID,
          ...(actorUserId ? { updatedById: actorUserId } : {}),
        },
      });
      if (collected.count !== 1) {
        // Lost the race: whoever won already recorded it (or the order moved on). Report the current state.
        return this.findOrderDetailsById(tx, orderId);
      }

      await this.auditLogService.recordStrict(
        {
          userId: actorUserId,
          action: "order.cod_collected",
          entityType: "Order",
          entityId: orderId,
          changes: { paymentStatus: { from: order.paymentStatus, to: PaymentStatus.PAID } },
        },
        tx,
      );

      const details = await this.findOrderDetailsById(tx, orderId);
      await this.agentEvents?.enqueueInTx(tx, "payment.succeeded", {
        order: toOrderRef(details),
        payment_id: `cod_${details.id}`,
        provider: "cod",
        provider_txn_id: null,
        amount_piasters: toPiasters(details.totalAmount),
        paid_at: new Date().toISOString(),
        collected_by: actorUserId ?? null,
      });
      return details;
    });
  }

  async transitionStatus(orderId: string, nextStatus: OrderStatus, actorUserId?: string) {
    let confirmedGuestCod = false;
    const result = await this.prisma.$transaction(async (tx) => {
      const before = await tx.order.findUnique({ where: { id: orderId } });
      if (!before) {
        throw new NotFoundException("Order not found");
      }

      if (before.status === nextStatus) {
        return { before, after: await this.findOrderDetailsById(tx, orderId) };
      }

      this.assertTransition(before.status, nextStatus);

      let after;
      if (nextStatus === OrderStatus.REFUNDED) {
        // BL-01. A status change never moves money. Card payments (Paymob) are refunded only
        // through the refund action (PaymobService.refundTransaction), which returns the money
        // and sets status + paymentStatus together.
        if (before.paymentMethod === PaymentMethod.ONLINE) {
          throw new ConflictException({
            message:
              "Card payments are refunded with the Refund action, which returns the money through Paymob. The order status cannot be set to REFUNDED directly.",
            code: "REFUND_REQUIRES_REFUND_ACTION",
          });
        }
        // Cash on delivery and transfers are paid back outside the system; this records it.
        // Only a payment that was received can be refunded, and both fields change together.
        const recorded = await tx.order.updateMany({
          where: { id: orderId, status: before.status, paymentStatus: PaymentStatus.PAID },
          data: {
            status: OrderStatus.REFUNDED,
            paymentStatus: PaymentStatus.REFUNDED,
            ...(actorUserId ? { updatedById: actorUserId } : {}),
          },
        });
        if (recorded.count !== 1) {
          throw new ConflictException({
            message:
              before.paymentStatus !== PaymentStatus.PAID
                ? "Only an order whose payment was received can be marked refunded"
                : "Order status changed meanwhile; reload and try again",
            code: "REFUND_NOT_ALLOWED",
          });
        }
        // P2-A-004: the order never shipped, so its pieces are still ours: put them back (once per line).
        if (before.status !== OrderStatus.SHIPPED && before.status !== OrderStatus.DELIVERED) {
          await restockUnshippedOrderInTransaction(tx, orderId);
        }
        after = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
        await this.emitStatusChanged(tx, orderId, before.status, actorUserId ? "admin" : "system");
      } else if (nextStatus === OrderStatus.CANCELLED || nextStatus === OrderStatus.EXPIRED) {
        if (before.paymentMethod === PaymentMethod.COD) {
          const cancelled = await this.cancelCodOrderInTransaction(
            tx,
            orderId,
            nextStatus,
            actorUserId,
            actorUserId ? "admin" : "system",
          );
          if (!cancelled) {
            throw new ConflictException("Order cannot be cancelled");
          }
        } else {
          // Cancelling and expiring a PENDING order follow the same reservation-release logic.
          const released = await this.cancelPendingOrderInTransaction(
            tx,
            orderId,
            nextStatus,
            undefined,
            actorUserId,
            actorUserId ? "admin" : "system",
          );
          if (!released) {
            throw new ConflictException("Order is no longer pending");
          }
        }
        after = await this.findOrderDetailsById(tx, orderId);
      } else if (nextStatus === OrderStatus.PAID) {
        // RIV-REV-026: an online (card) order becomes PAID only through the payment provider's own confirmation
        // (the Paymob webhook / reconciliation call markPaidInTransaction directly). A staff status change must
        // never create "paid" money that the provider did not confirm. COD and transfers (InstaPay, Vodafone
        // Cash) have their own confirm paths and are not affected.
        if (before.paymentMethod === PaymentMethod.ONLINE) {
          throw new ConflictException({
            message:
              "A card order is marked paid only when the payment provider confirms the payment. It cannot be set to PAID by a status change.",
            code: "ONLINE_PAYMENT_REQUIRES_PROVIDER_CONFIRMATION",
          });
        }
        after = await this.markPaidInTransaction(tx, orderId, actorUserId);
      } else {
        // Compare-and-set on the status we validated, so a concurrent cancel is never overwritten.
        const moved = await tx.order.updateMany({
          where: { id: orderId, status: before.status },
          data: {
            status: nextStatus,
            ...(actorUserId ? { updatedById: actorUserId } : {}),
          },
        });
        if (moved.count !== 1) {
          throw new ConflictException("Order status changed meanwhile; reload and try again");
        }
        after = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
        await this.emitStatusChanged(tx, orderId, before.status, actorUserId ? "admin" : "system");
        // P2b-S1-007: staff confirming a guest COD order is the first contact with that phone / e-mail:
        // the confirmation messages held back at creation are written now (one row per order + type).
        if (
          nextStatus === OrderStatus.CONFIRMED &&
          before.status === OrderStatus.PENDING &&
          before.paymentMethod === PaymentMethod.COD &&
          !before.userId &&
          this.notificationOutbox
        ) {
          await NotificationOutboxService.enqueueOrderCreatedInTx(tx as never, after);
          confirmedGuestCod = true;
        }
      }

      if (actorUserId && before.status !== after.status) {
        await this.auditLogService.recordStrict(
          {
            userId: actorUserId,
            action: "order.status-transition",
            entityType: "Order",
            entityId: after.id,
            changes: { from: before.status, to: after.status },
          },
          tx,
        );
      }

      return { before, after };
    });

    await this.kickAgent();

    if (confirmedGuestCod && this.notificationOutbox) {
      void this.notificationOutbox
        .dispatchDue(5)
        .catch((error: unknown) =>
          this.logger.warn(
            `Immediate notification dispatch failed for ${result.after.orderNumber}: ${error instanceof Error ? error.name : "error"}`,
          ),
        );
    }

    if (actorUserId && result.before.status !== result.after.status) {
      if (result.after.status === OrderStatus.REFUNDED) {
        await this.auditLogService.record({
          userId: actorUserId,
          action: "order.manual-refund-recorded",
          entityType: "Order",
          entityId: result.after.id,
          changes: {
            paymentMethod: result.before.paymentMethod,
            paymentStatus: { from: result.before.paymentStatus, to: PaymentStatus.REFUNDED },
            note: "Money returned outside the system; no payment provider was called",
          },
        });
      }
    }

    return result.after;
  }

  async cancelPendingOrder(orderId: string, status: "CANCELLED" | "EXPIRED", updatedById?: string) {
    return this.prisma.$transaction((tx) =>
      this.cancelPendingOrderInTransaction(tx, orderId, status, undefined, updatedById),
    );
  }

  /**
   * Cancellation through the PUBLIC route (P2b-S1-001). `by.kind` says who asked: the logged-in owner, the guest
   * token holder, or staff (who must hold `orders.update_status`, checked by the controller). Every cancellation is
   * audited in the same transaction, so a cancel can never leave without a trace.
   */
  async cancelByOrderNumber(
    orderNumber: string,
    by: { kind: "owner" | "guest" | "staff"; userId?: string } = { kind: "owner" },
  ) {
    const staffId = by.kind === "staff" ? by.userId : undefined;
    const eventActor = by.kind === "staff" ? "admin" : "customer";
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { orderNumber } });
      if (!order) {
        throw new NotFoundException(`Order ${orderNumber} was not found`);
      }
      let cancelled = false;
      if (order.paymentMethod === PaymentMethod.COD) {
        const cancellableStatuses: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING];
        if (!cancellableStatuses.includes(order.status)) {
          throw new ConflictException("Order cannot be cancelled in current status");
        }
        cancelled = await this.cancelCodOrderInTransaction(tx, order.id, OrderStatus.CANCELLED, staffId, eventActor);
      } else {
        if (order.status !== OrderStatus.PENDING) {
          throw new ConflictException("Only pending orders can be cancelled");
        }
        cancelled = await this.cancelPendingOrderInTransaction(
          tx,
          order.id,
          OrderStatus.CANCELLED,
          undefined,
          staffId,
          eventActor,
        );
      }
      if (!cancelled) {
        throw new ConflictException("Order cannot be cancelled");
      }
      await this.auditLogService.recordStrict(
        {
          userId: by.userId,
          action: "order.cancelled",
          entityType: "Order",
          entityId: order.id,
          changes: { from: order.status, to: OrderStatus.CANCELLED, by: by.kind, route: "public" },
        },
        tx,
      );
      return this.findOrderDetailsById(tx, order.id);
    });
    await this.kickAgent();
    return result;
  }

  async expireOrder(orderId: string, now = new Date()) {
    return this.prisma.$transaction((tx) =>
      this.cancelPendingOrderInTransaction(tx, orderId, OrderStatus.EXPIRED, now),
    );
  }

  /**
   * RIV-REV-044: expiry works in bounded batches (oldest lapsed first) with a time budget, so a backlog can never
   * make one cron call run for minutes or load every lapsed order into memory. `hasMore` tells the caller to run it
   * again. Every order is released by its own compare-and-set transaction (`cancelPendingOrderInTransaction`), so two
   * overlapping runs never restock or release a coupon twice, and one failing order does not stop the rest.
   */
  async expirePendingReservationsBatch(now = new Date(), options: { batchSize?: number; timeBudgetMs?: number } = {}) {
    const batchSize = Math.min(Math.max(Math.trunc(options.batchSize ?? EXPIRE_BATCH_SIZE), 1), EXPIRE_BATCH_SIZE_MAX);
    const timeBudgetMs = options.timeBudgetMs ?? EXPIRE_TIME_BUDGET_MS;
    const startedAt = Date.now();
    // One extra row tells us whether more remain without a second count query.
    const lapsed = await this.prisma.order.findMany({
      where: { status: OrderStatus.PENDING, reservationExpiresAt: { lte: now } },
      orderBy: [{ reservationExpiresAt: "asc" }, { id: "asc" }],
      take: batchSize + 1,
      select: { id: true },
    });
    const batch = lapsed.slice(0, batchSize);
    let hasMore = lapsed.length > batchSize;
    let expiredCount = 0;
    let processed = 0;
    let failed = 0;
    let timedOut = false;
    for (const order of batch) {
      if (Date.now() - startedAt >= timeBudgetMs) {
        timedOut = true;
        hasMore = true;
        break;
      }
      processed += 1;
      try {
        if (await this.expireOrder(order.id, now)) expiredCount += 1;
      } catch (error) {
        failed += 1;
        this.logger.error(`Could not expire order ${order.id}`, error instanceof Error ? error.stack : undefined);
      }
    }
    if (expiredCount > 0) await this.kickAgent();
    return { expiredCount, processed, failed, hasMore, timedOut };
  }

  /** Back-compat wrapper: the number of reservations expired in one bounded batch. */
  async expirePendingReservations(now = new Date()) {
    return (await this.expirePendingReservationsBatch(now)).expiredCount;
  }

  /**
   * RIV-REV-021: payment totals computed by the database over ALL orders (the Payments screen used to total the first 100).
   * Amounts are strings with two decimals (no float drift); `paidWithoutTransactionId` feeds the reconciliation tab.
   */
  async paymentsSummary() {
    const [groups, paidWithTxn, revenue] = await Promise.all([
      this.prisma.order.groupBy({ by: ["paymentStatus"], _count: { _all: true }, _sum: { totalAmount: true } }),
      this.prisma.order.count({ where: { paymentStatus: PaymentStatus.PAID, NOT: { paymobTransactionId: null } } }),
      netRevenue(this.prisma),
    ]);
    const byStatus = Object.fromEntries(
      Object.values(PaymentStatus).map((st) => [st, { count: 0, totalAmount: "0.00" }]),
    ) as Record<PaymentStatus, { count: number; totalAmount: string }>;
    for (const g of groups) {
      byStatus[g.paymentStatus] = {
        count: g._count._all,
        totalAmount: (g._sum.totalAmount ?? new Prisma.Decimal(0)).toFixed(2),
      };
    }
    return {
      byStatus,
      // P4-NEW-2: `paid.totalAmount` is the revenue (the ONE definition: paid, active, minus confirmed refunds). `byStatus` stays a plain
      // breakdown of ALL orders by payment status (it still lists a cancelled order settled by hand under PAID, for the reconciliation tab).
      paid: {
        ...byStatus[PaymentStatus.PAID],
        totalAmount: revenue.revenue.toFixed(2),
        withTransactionId: paidWithTxn,
        withoutTransactionId: byStatus[PaymentStatus.PAID].count - paidWithTxn,
      },
      generatedAt: new Date().toISOString(),
    };
  }

  async findAll(
    filters: {
      status?: OrderStatus;
      paymentStatus?: PaymentStatus;
      search?: string;
      startDate?: string;
      endDate?: string;
    },
    pagination: PaginationInput,
  ) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const where: Prisma.OrderWhereInput = {};

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.paymentStatus) {
      where.paymentStatus = filters.paymentStatus;
    }

    const searchWhere = buildOrderSearchWhere(filters.search);
    if (searchWhere) where.OR = searchWhere;

    if (filters.startDate || filters.endDate) {
      const createdAtWhere: Prisma.DateTimeFilter = {};
      if (filters.startDate) {
        const start = new Date(filters.startDate);
        if (isNaN(start.getTime())) {
          throw new BadRequestException("Invalid startDate parameter");
        }
        createdAtWhere.gte = start;
      }

      if (filters.endDate) {
        const end = new Date(filters.endDate);
        if (isNaN(end.getTime())) {
          throw new BadRequestException("Invalid endDate parameter");
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(filters.endDate.trim())) {
          end.setUTCHours(23, 59, 59, 999);
        }
        createdAtWhere.lte = end;
      }

      if (createdAtWhere.gte && createdAtWhere.lte && createdAtWhere.gte > createdAtWhere.lte) {
        throw new BadRequestException("startDate must not be later than endDate");
      }

      where.createdAt = createdAtWhere;
    }

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: orderInclude,
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.order.count({ where }),
    ]);
    return { data: stripGuestCredentials(data), meta: buildPaginationMeta(page, limit, total) };
  }

  async findByIdForAdmin(id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: orderInclude,
    });

    if (!order) {
      throw new NotFoundException(`Order ${id} was not found`);
    }

    // Transfer screenshots are private: the dashboard gets a one-hour link.
    if (order.paymentProofUrl && this.uploadService) {
      return stripGuestCredentials({
        ...order,
        paymentProofUrl: this.uploadService.privateImageUrl(order.paymentProofUrl),
      });
    }
    return stripGuestCredentials(order);
  }

  async updateShipping(
    id: string,
    dto: UpdateOrderShippingDto,
    actorUserId?: string,
    options: { mayEditLockedAddress?: boolean } = {},
  ) {
    const existing = await this.prisma.order.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`Order ${id} was not found`);
    }

    // P2-A-010: once the order is paid, shipped or delivered the address is what the parcel (and the
    // payment) was committed against. Changing it then needs the explicit permission and is audited
    // with the old and the new value; tracking details stay editable.
    const addressChanged = dto.shippingAddress !== undefined && dto.shippingAddress !== existing.shippingAddress;
    const addressLocked =
      existing.status === OrderStatus.SHIPPED ||
      existing.status === OrderStatus.DELIVERED ||
      existing.status === OrderStatus.PAID ||
      existing.paymentStatus === PaymentStatus.PAID;
    if (addressChanged && addressLocked && !options.mayEditLockedAddress) {
      throw new ForbiddenException({
        message: "The shipping address of a paid or shipped order can only be changed with explicit permission",
        code: "ORDER_ADDRESS_LOCKED",
      });
    }

    const updatedOrder = await this.prisma.order.update({
      where: { id },
      data: {
        ...(dto.carrier !== undefined ? { carrier: dto.carrier } : {}),
        ...(dto.trackingNumber !== undefined ? { trackingNumber: dto.trackingNumber } : {}),
        ...(dto.trackingUrl !== undefined ? { trackingUrl: dto.trackingUrl } : {}),
        ...(dto.shippingAddress !== undefined ? { shippingAddress: dto.shippingAddress } : {}),
        ...(actorUserId ? { updatedBy: { connect: { id: actorUserId } } } : {}),
      },
      include: orderInclude,
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "order.shipping.update",
      entityType: "Order",
      entityId: id,
      changes: dto,
    });
    if (addressChanged && addressLocked) {
      await this.auditLogService.record({
        userId: actorUserId,
        action: "order.shipping-address-changed-after-lock",
        entityType: "Order",
        entityId: id,
        changes: {
          shippingAddress: { from: existing.shippingAddress, to: dto.shippingAddress },
          orderStatus: existing.status,
          paymentStatus: existing.paymentStatus,
        },
      });
    }

    return updatedOrder;
  }

  /**
   * Permanently deletes an order (e.g. a test order). Stock the order still
   * holds (not cancelled/expired and not yet shipped) is returned first, and a
   * coupon use is released. Items and status history are removed by cascade.
   * Raw SQL is used because the soft-delete middleware would otherwise turn
   * the delete into an update and keep the rows.
   */
  async deleteOrderPermanently(id: string, actorUserId?: string) {
    const order = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.order.findFirst({
        where: { id },
        select: {
          id: true,
          orderNumber: true,
          status: true,
          couponId: true,
          totalAmount: true,
          paymentStatus: true,
          paymobTransactionId: true,
          paymobIntentionId: true,
          paymentSessionId: true,
        },
      });
      if (!existing) {
        throw new NotFoundException(`Order ${id} was not found`);
      }

      // RIV-REV-025: a paid order is a financial record. Deleting it would return its pieces to stock and release
      // the coupon with no refund and no cash-return trail, and would erase the payment/reconciliation evidence.
      // Only orders that never received money may be deleted. A paid order is cancelled/refunded through the
      // documented refund path (which keeps the record).
      const everPaid =
        existing.paymentStatus === PaymentStatus.PAID ||
        existing.paymentStatus === PaymentStatus.REFUNDED ||
        existing.status === OrderStatus.PAID ||
        existing.status === OrderStatus.REFUNDED ||
        !!existing.paymobTransactionId;
      if (everPaid) {
        throw new ConflictException(
          "A paid or refunded order cannot be deleted. Cancel or refund it instead so the payment record is kept.",
        );
      }
      const refunds = await tx.refund.count({ where: { orderId: id } });
      if (refunds > 0) {
        throw new ConflictException("An order with refund records cannot be deleted.");
      }

      if (ORDER_STATUSES_HOLDING_STOCK.includes(existing.status)) {
        const items = await tx.orderItem.findMany({ where: { orderId: id } });
        for (const item of items) {
          await tx.productVariant.updateMany({
            where: { id: item.productVariantId },
            data: { stock: { increment: item.quantity } },
          });
        }
        if (existing.couponId) {
          await tx.coupon.updateMany({
            where: { id: existing.couponId, usageCount: { gt: 0 } },
            data: { usageCount: { decrement: 1 } },
          });
        }
      }

      await tx.$executeRaw`DELETE FROM "Order" WHERE "id" = ${id}`;
      // RIV-REV-040: same transaction; if the audit row cannot be written, the delete (and the stock restore) roll back.
      await this.auditLogService.recordStrict(
        {
          userId: actorUserId,
          action: "order.delete",
          entityType: "Order",
          entityId: existing.id,
          changes: {
            deleted: true,
            orderNumber: existing.orderNumber,
            status: existing.status,
            totalAmount: existing.totalAmount?.toString(),
            stockReturned: ORDER_STATUSES_HOLDING_STOCK.includes(existing.status),
          },
        },
        tx,
      );
      return existing;
    });

    return { id: order.id, deleted: true };
  }

  /**
   * Releases an unfulfilled PENDING order reservation, transitioning status to CANCELLED or EXPIRED
   * and returning reserved item quantities back to available inventory.
   *
   * WHY: Using updateMany with status: PENDING ensures idempotent release — if concurrent requests
   * attempt cancellation, only the first call matches updated.count === 1 and restores inventory.
   */
  async cancelCodOrderInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
    status: OrderStatus,
    updatedById?: string,
    actor: "customer" | "admin" | "system" = updatedById ? "admin" : "system",
  ) {
    const previous = this.agentEvents
      ? await tx.order.findUnique({
          where: { id: orderId },
          select: { status: true },
        })
      : null;
    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        paymentMethod: PaymentMethod.COD,
        status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING] },
        // RIV-REV-029: cancelling an order is not a refund. A PAID order is never cancelled here, and its payment
        // status is never rewritten to REFUNDED as a side effect: the money was received, and that it was paid
        // back is a separate, explicit fact (the refund record), not something cancellation may assume.
        paymentStatus: { not: PaymentStatus.PAID },
      },
      data: {
        status,
        reservationExpiresAt: null,
        ...(updatedById ? { updatedById } : {}),
      },
    });
    if (updated.count === 0) {
      const current = await tx.order.findUnique({
        where: { id: orderId },
        select: { paymentStatus: true, status: true },
      });
      if (
        current?.paymentStatus === PaymentStatus.PAID &&
        ([OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING] as OrderStatus[]).includes(current.status)
      ) {
        throw new ConflictException({
          message:
            "This order's payment was already received. Cancelling it would not return the money: record the cash return (refund) first.",
          code: "PAID_ORDER_CANCEL_REQUIRES_REFUND_RECORD",
        });
      }
      return false;
    }

    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { couponId: true },
    });

    if (order?.couponId) {
      await tx.coupon.updateMany({
        where: {
          id: order.couponId,
          usageCount: { gt: 0 },
        },
        data: {
          usageCount: { decrement: 1 },
        },
      });
    }

    const items = await tx.orderItem.findMany({ where: { orderId } });
    await Promise.all(
      items.map((item) =>
        tx.productVariant.update({
          where: { id: item.productVariantId },
          data: { stock: { increment: item.quantity } },
        }),
      ),
    );
    if (previous) {
      await this.emitStatusChanged(tx, orderId, previous.status, actor);
    }
    return true;
  }

  async cancelPendingOrderInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
    status: "CANCELLED" | "EXPIRED",
    now?: Date,
    updatedById?: string,
    actor: "customer" | "admin" | "system" = updatedById ? "admin" : "system",
  ) {
    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        status: OrderStatus.PENDING,
        ...(now ? { reservationExpiresAt: { lte: now } } : {}),
      },
      data: {
        status,
        reservationExpiresAt: null,
        ...(updatedById ? { updatedById } : {}),
      },
    });
    if (updated.count === 0) return false;

    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { couponId: true },
    });

    if (order?.couponId) {
      await tx.coupon.updateMany({
        where: {
          id: order.couponId,
          usageCount: { gt: 0 },
        },
        data: {
          usageCount: { decrement: 1 },
        },
      });
    }

    const items = await tx.orderItem.findMany({ where: { orderId } });
    // Restore variant stock concurrently within the transaction.
    await Promise.all(
      items.map((item) =>
        tx.productVariant.update({
          where: { id: item.productVariantId },
          data: { stock: { increment: item.quantity } },
        }),
      ),
    );
    await this.emitStatusChanged(tx, orderId, OrderStatus.PENDING, actor);
    return true;
  }

  /**
   * Retrieves an order by its order number, enforcing ownership via the shared
   * `isOrderOwnedByActor` check (same helper used by OrdersController and
   * PaymentService). ADMIN callers bypass the ownership check.
   *
   * Any access-denial path (order genuinely missing, guest access token
   * mismatch, or an authenticated user requesting someone else's order)
   * throws the same `NotFoundException` with the same message, so a caller
   * cannot distinguish "order does not exist" from "order exists but you
   * don't own it" — preventing order-existence enumeration.
   */
  async trackOrder(dto: TrackOrderDto, ip?: string) {
    this.checkOrderTrackRateLimit(dto.orderNumber, ip);

    const normalizedInputPhone = normalizeEgyptianPhone(dto.phone);

    const order = await this.prisma.order.findUnique({
      where: { orderNumber: dto.orderNumber },
      include: orderInclude,
    });

    const normalizedOrderPhone = order?.shippingPhone ? normalizeEgyptianPhone(order.shippingPhone) : null;

    // Dummy compare target ensures timingSafeStringEqual is executed unconditionally
    // even if order is missing or has no shippingPhone, preventing timing side-channel leakage.
    const compareTargetPhone = normalizedOrderPhone ?? "+201000000000";
    const phoneMatches =
      normalizedInputPhone !== null && timingSafeStringEqual(normalizedInputPhone, compareTargetPhone);

    const isMatch = Boolean(order && normalizedOrderPhone && phoneMatches);

    if (!order || !isMatch) {
      // P2-A-007: a miss is NOT written to the audit table (an attacker could fill it with random order
      // numbers); it is only logged, and sampled (the first miss, then every 20th).
      if (this.trackMissCount++ % 20 === 0) {
        this.logger.warn(
          `Failed order tracking attempt (sampled 1 in 20; ${this.trackMissCount} since start), phone ending with: ${maskPhoneLast3(dto.phone)}`,
        );
      }

      throw new NotFoundException("Order not found");
    }

    return {
      orderNumber: order.orderNumber,
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      createdAt: order.createdAt,
      totalAmount: order.totalAmount,
      shippingFee: order.shippingFee,
      codFee: order.codFee,
      carrier: order.carrier,
      trackingNumber: order.trackingNumber,
      trackingUrl: order.trackingUrl,
      shippingCity: order.shippingCity,
      items: order.items.map((item) => ({
        productName: item.productVariant?.product?.name ?? "",
        size: item.productVariant?.size ?? null,
        quantity: item.quantity,
        price: item.unitPrice,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
      })),
    };
  }

  async findOne(orderNumber: string, actor?: OrderActor, staffPermission = "orders.view") {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: orderInclude,
    });

    if (!order) {
      throw new NotFoundException(`Order ${orderNumber} was not found`);
    }

    if (
      !mayAccessAnyOrder(actor, staffPermission) &&
      !isOrderOwnedByActor(order, await this.withGuestSessionGrant(actor, order.id))
    ) {
      throw new NotFoundException(`Order ${orderNumber} was not found`);
    }

    return order;
  }

  /**
   * A guest browser session (X-Guest-Session, sent by the storefront's own server) may open the orders it holds without presenting
   * their tokens: only a hash of each token is stored, so the token cannot be handed back. Returns the actor with that one order
   * added, or the actor unchanged when there is no session or no live entry for this order.
   */
  async withGuestSessionGrant(actor: OrderActor | undefined, orderId: string, now: Date = new Date()) {
    if (!actor?.guestSessionHash) return actor;
    const entry = await this.prisma.guestSessionEntry.findFirst({
      where: { sessionHash: actor.guestSessionHash, orderId, expiresAt: { gt: now } },
      select: { id: true },
    });
    return entry ? { ...actor, guestSessionOrderIds: new Set([orderId]) } : actor;
  }
}
