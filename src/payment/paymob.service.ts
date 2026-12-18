import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  forwardRef,
} from "@nestjs/common";
import { Order, OrderStatus, PaymentMethod, PaymentStatus, Prisma, RefundStatus } from "../generated/prisma/client";
import { Decimal } from "@prisma/client/runtime/client";
import { createHmac, randomUUID } from "crypto";
import { AuditLogService } from "../audit-log/audit-log.service";
import { isOrderOwnedByActor, mayAccessAnyOrder, type OrderActor } from "../common/utils/order-ownership";
import { getFirstOrigin } from "../common/utils/origin";
import { PaymobTransactionFlags, PaymobVerdict, classifyPaymobTransaction, paymobFlag } from "./paymob-classification";
import { attachReconcileDetails } from "../common/filters/reconcile-error-details";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationOutboxService } from "../notifications/outbox/notification-outbox.service";
import { restockUnshippedOrderInTransaction } from "../orders/restock";
import { OrdersService } from "../orders/orders.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  PrismaReconcileLeaseStore,
  RECONCILE_LOCK_ID,
  ReconcileLeaseStore,
  type LeaseHandle,
  type ReconcileCursor,
} from "./reconcile-lease";
import { AgentEventsService } from "../agent-events/agent-events.service";
import { authorizesRefund } from "../returns/returns.service";
import { partialRefundReconcileEnabled, returnAutoCloseOnRefundEnabled } from "./refund-flags";
import { classifyRefundReconciliation } from "./refund-reconcile";
import { toContractStatus, toOrderRef, toPiasters } from "../agent-events/agent-events.mapper";

/** Audit-log actions that journal a refund (no refund-processing state exists in the schema). */
export const REFUND_JOURNAL = {
  claimed: "payment.refund_claimed",
  confirmed: "payment.refund_confirmed",
  released: "payment.refund_released",
  unconfirmed: "payment.refund_unconfirmed",
} as const;

/** Outbox id of payment.refunded for a refund: one event per refund, whichever path confirms it. */
export const paymentRefundedEventId = (refundId: string) => `evt_payment_refunded_${refundId}`;

/** Phase 4C: the order left the warehouse; a card refund then needs an approved return. */
const isAfterShipping = (status: OrderStatus) => status === OrderStatus.SHIPPED || status === OrderStatus.DELIVERED;
/** P3-NEW-8: an order that was closed (cancelled / expired) before its card payment was settled by staff. */
const isClosedOrder = (status: OrderStatus) => status === OrderStatus.CANCELLED || status === OrderStatus.EXPIRED;

const REQUIRES_APPROVED_RETURN = {
  message: "This order was shipped. Record the return (received, inspected, approved) before refunding it.",
  code: "REFUND_REQUIRES_APPROVED_RETURN",
};

/** Whether the Refund action can be used now (admin order detail), with the refusal code. */
export type RefundEligibility = {
  allowed: boolean;
  code:
    | null
    | "REFUND_ALREADY_REFUNDED"
    | "REFUND_IN_PROGRESS"
    | "REFUND_OUTCOME_UNKNOWN"
    | "REFUND_NOT_ALLOWED"
    | "REFUND_REQUIRES_APPROVED_RETURN";
  returnId: string | null;
};

/** What a refund request returns when it replays an existing refund (see refundReplay). */
type RefundReplayResult = {
  success: true;
  orderId: string;
  refundId: string;
  status: RefundStatus;
  refundedAmount: number;
  replayed: true;
};

export const RESOLUTION_NOTE_MIN = 5;
export const RESOLUTION_NOTE_MAX = 500;
/** Paymob refund transaction id as shown in the dashboard. */
export const PAYMOB_REFERENCE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface ResolveRefundInput {
  outcome: "CONFIRMED" | "FAILED";
  note: string;
  paymobReference?: string;
  /** The admin states that the refund was checked in the Paymob dashboard. */
  confirmVerified: boolean;
}

export interface ResolveRefundResult {
  refundId: string;
  orderId: string;
  status: "CONFIRMED" | "FAILED";
  resolvedAt: string | null;
  replayed?: boolean;
}

// The C-01 gate lives in card-payments-gate.ts (also used by order creation and the public settings).
import { PAYMOB_CARD_PAYMENTS_ENV, isCardPaymentsGateOpen } from "./card-payments-gate";
export { PAYMOB_CARD_PAYMENTS_ENV };

/**
 * A Paymob order identifier as stored (Order.paymobOrderId) and as compared with the webhook's
 * signed `obj.order.id`: a positive safe integer, or a short token of [A-Za-z0-9_-] that is not all
 * zeros. Numbers and strings of the same digits normalize to the same text. Anything else (null,
 * empty, boolean, object, array, float, huge number) is unusable and yields null.
 */
export function normalizePaymobOrderId(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === "string") {
    const text = value.trim();
    return /^(?!0+$)[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
  }
  return null;
}

/** Paymob refund call timeout; no answer in time = outcome UNKNOWN. */
export const REFUND_HTTP_TIMEOUT_MS = 30_000;
/** Stable code of the 400 answer for a refund amount below the order total (F-01). */
export const REFUND_PARTIAL_NOT_SUPPORTED = "REFUND_PARTIAL_NOT_SUPPORTED";
/**
 * Reconciliation GET of one Paymob transaction: no answer within this time counts as a failed check
 * (failedChecks), the order is left untouched and the next candidate is checked. Separate from
 * REFUND_HTTP_TIMEOUT_MS on purpose: that one belongs to the refund call, this one to a read-only lookup.
 * The signal also covers reading the response body.
 */
export const PAYMOB_RECONCILE_FETCH_TIMEOUT_MS = 15_000;
/** A PENDING refund older than this was never sent (crash before the call). */
export const REFUND_STALE_PENDING_MS = 5 * 60_000;
/** A PROCESSING refund older than this lost its answer (crash during the call). */
export const REFUND_STALE_PROCESSING_MS = 10 * 60_000;

/**
 * Reconciliation limits (F-03 / F-09, campaign 2). A scan reads RECONCILE_PAGE_SIZE candidates per page by a (createdAt, id) keyset
 * cursor and works through them in batches of RECONCILE_BATCH_SIZE (parallel Paymob lookups, each at most
 * PAYMOB_RECONCILE_FETCH_TIMEOUT_MS). The lease lasts RECONCILE_LOCK_TTL_MS of DATABASE time and is renewed before EVERY batch (and by a
 * heartbeat every RECONCILE_HEARTBEAT_MS while a batch runs), together with the checkpoint. A batch is therefore far shorter than the lease.
 * No new batch starts when fewer than RECONCILE_BATCH_RESERVE_MS of the run budget remain, so a run ends well inside the
 * workflow timeout (10 min) and always on a batch boundary with its checkpoint saved.
 */
export const RECONCILE_LOCK_TTL_MS = 90_000;
export const RECONCILE_HEARTBEAT_MS = 25_000;
export const RECONCILE_PAGE_SIZE = 200;
export const RECONCILE_BATCH_SIZE = 5;
export const RECONCILE_MAX_PAGES = 5;
export const RECONCILE_RUN_BUDGET_MS = 240_000;
export const RECONCILE_BATCH_RESERVE_MS = 30_000;
/** Provider-health policy: this many consecutive lookups that all failed transiently (or this share of a big enough sample) stop the run. */
export const RECONCILE_BREAKER_CONSECUTIVE = 5;
export const RECONCILE_BREAKER_MIN_SAMPLE = 20;
export const RECONCILE_BREAKER_RATIO = 0.5;
export const RECONCILE_ALREADY_RUNNING = "RECONCILE_ALREADY_RUNNING";
export const RECONCILE_LOCK_UNAVAILABLE = "RECONCILE_LOCK_UNAVAILABLE";
export const RECONCILE_CURSOR_INVALID = "RECONCILE_CURSOR_INVALID";
export const PAYMOB_AUTH_FAILED = "PAYMOB_AUTH_FAILED";
export const PAYMOB_UNAVAILABLE = "PAYMOB_UNAVAILABLE";
/** A stored Paymob transaction id that is safe to put in a URL path; anything else is a data problem, never fetched. */
export const RECONCILE_TRANSACTION_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Refunds recovered per query, and how many queries one call may run per kind (so at most 1000 per kind per call). */
export const REFUND_RECOVERY_BATCH = 100;
export const REFUND_RECOVERY_MAX_ROUNDS = 10;

/** The lock was lost while a run was in progress (it expired and may now belong to another run). Never a Paymob failure. */
export class ReconcileLockLostException extends ServiceUnavailableException {
  constructor() {
    super({ message: "The reconciliation lock was lost; the run was stopped", code: RECONCILE_LOCK_UNAVAILABLE });
  }
}

/** Opaque, URL-safe cursor: base64url of "<ISO createdAt>|<order id>". */
export function encodeReconcileCursor(c: ReconcileCursor): string {
  return Buffer.from(`${c.createdAt.toISOString()}|${c.id}`, "utf8").toString("base64url");
}

export function decodeReconcileCursor(raw: string): ReconcileCursor {
  const invalid = () =>
    new BadRequestException({ message: "cursor is not a valid reconciliation cursor", code: RECONCILE_CURSOR_INVALID });
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 200 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const sep = text.indexOf("|");
  if (sep < 1) throw invalid();
  const at = new Date(text.slice(0, sep));
  const id = text.slice(sep + 1);
  if (
    Number.isNaN(at.getTime()) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
    encodeReconcileCursor({ createdAt: at, id }) !== raw
  )
    throw invalid();
  return { createdAt: at, id };
}

export { RECONCILE_LOCK_ID };

/** Classified result of one Paymob transaction lookup (see lookupPaymobTransaction). */
export type PaymobLookup =
  | { kind: "ok"; data: unknown }
  | { kind: "not_found" | "rejected" | "auth" | "rate_limited" | "transient" | "bad_body"; status?: number }
  | { kind: "aborted"; status?: undefined };
export type { ReconcileCursor };

/** What one locked reconciliation run hands to the Paymob scan. */
export interface ReconcileRun {
  startCursor: ReconcileCursor | null;
  resumed: boolean;
  /** Persisted scope of this scan ("scan:<days>"), or null when nothing is stored (audit scan, explicit cursor). */
  scope: string | null;
  /** Extend the lease (database time). Throws ReconcileLockLostException when it was lost: the scan must stop before doing anything else. */
  renew: () => Promise<void>;
  /** Fenced write of how far the scan got (null = the scan reached its end); it also extends the lease. Throws when the lease was lost. */
  checkpoint: (cursor: ReconcileCursor | null) => Promise<void>;
  /** Aborted as soon as the lease is lost, so in-flight Paymob lookups are cut. */
  signal: AbortSignal;
  /** Keeps the lease alive while a batch runs; returns the function that stops it. */
  heartbeat: () => () => void;
}

@Injectable()
export class PaymobService {
  private readonly logger = new Logger(PaymobService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => OrdersService))
    private readonly ordersService: OrdersService,
    @Optional() private readonly auditLogService?: AuditLogService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly agentEvents?: AgentEventsService,
    @Optional() private readonly notificationOutbox?: NotificationOutboxService,
  ) {}

  /** payment.succeeded / payment.failed for the AI agent (outbox only, never throws). */
  private async emitPaymentEvent(
    tx: Prisma.TransactionClient,
    orderId: string,
    type: "payment.succeeded" | "payment.failed",
    transactionId: string,
    paymobObj?: any,
  ) {
    if (!this.agentEvents) return;
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) return;
    const amountCents = Number(paymobObj?.amount_cents);
    const base = {
      order: toOrderRef(order),
      payment_id: `paymob_${transactionId}`,
      provider: "paymob",
      provider_txn_id: transactionId,
    };
    const data =
      type === "payment.succeeded"
        ? {
            ...base,
            amount_piasters: Number.isFinite(amountCents) ? Math.round(amountCents) : toPiasters(order.totalAmount),
            paid_at: new Date().toISOString(),
          }
        : {
            ...base,
            failure_code: String(paymobObj?.data?.txn_response_code ?? paymobObj?.txn_response_code ?? "declined"),
            failure_text: paymobObj?.data?.message != null ? String(paymobObj.data.message).slice(0, 200) : null,
          };
    await this.agentEvents.enqueueInTx(tx, type, data, "paymob");
  }

  private getApiKey(): string {
    return process.env.PAYMOB_API_KEY ?? "";
  }

  private getHmacSecret(): string {
    return process.env.PAYMOB_HMAC_SECRET ?? "";
  }

  /** The card integration id; there is no default (a hardcoded id could be a live one). */
  private getIntegrationId(): number {
    const val = (process.env.PAYMOB_INTEGRATION_ID_CARD ?? "").trim();
    if (!/^\d+$/.test(val)) {
      throw new ServiceUnavailableException("Paymob card integration is not configured");
    }
    return parseInt(val, 10);
  }

  /** True only when PAYMOB_CARD_PAYMENTS_ENABLED is exactly "true" (see PAYMOB_CARD_PAYMENTS_ENV). */
  isCardPaymentsEnabled(): boolean {
    return isCardPaymentsGateOpen();
  }

  private getPublicKey(): string {
    if (process.env.PAYMOB_PUBLIC_KEY) {
      return process.env.PAYMOB_PUBLIC_KEY;
    }
    const apiKey = this.getApiKey();
    try {
      const parts = apiKey.split(".");
      if (parts.length >= 2) {
        const payloadStr = Buffer.from(parts[1], "base64").toString("utf8");
        const payload = JSON.parse(payloadStr);
        if (payload.public_key) {
          return payload.public_key;
        }
      }
    } catch {
      // Ignore JWT parse error and fallback
    }
    // No placeholder key: a checkout link built with a made-up key would be a silent misconfiguration.
    throw new ServiceUnavailableException("Paymob public key is not configured");
  }

  async createCheckoutSession(orderId: string, actor?: OrderActor) {
    const include = {
      items: {
        include: {
          productVariant: {
            include: {
              product: true,
            },
          },
        },
      },
    };
    // P2-A-005: who is asking is decided BEFORE anything is changed. expireOrder cancels an overdue
    // order and releases its stock, so it must never run for a caller who may not use this order.
    const first = await this.prisma.order.findUnique({ where: { id: orderId }, include });
    if (!first) {
      throw new NotFoundException("Order not found");
    }
    if (
      !mayAccessAnyOrder(actor, "orders.update_status") &&
      !isOrderOwnedByActor(
        first,
        actor?.guestSessionHash ? await this.ordersService.withGuestSessionGrant(actor, first.id) : actor,
      )
    ) {
      throw new ForbiddenException("You do not have permission to checkout this order");
    }
    // Only when the order really expired is it read again; otherwise the first read is current.
    const expired = await this.ordersService.expireOrder(orderId);
    const order = expired ? await this.prisma.order.findUnique({ where: { id: orderId }, include }) : first;

    if (!order) {
      throw new NotFoundException("Order not found");
    }

    if (order.paymentMethod === PaymentMethod.COD) {
      throw new BadRequestException("COD orders cannot be processed via Paymob");
    }
    if (order.paymentMethod === PaymentMethod.INSTAPAY || order.paymentMethod === PaymentMethod.VODAFONE_CASH) {
      throw new BadRequestException("Transfer orders cannot be processed via Paymob");
    }

    // C-01 gate: no card session (new or reused) until the secure association is enabled. COD and
    // transfer orders were refused above and are not affected.
    if (!this.isCardPaymentsEnabled()) {
      this.logger.warn(`Card checkout refused for order ${order.id}: ${PAYMOB_CARD_PAYMENTS_ENV} is not "true"`);
      throw new ServiceUnavailableException({
        message: "Card payments are not available right now",
        code: "PAYMOB_CARD_PAYMENTS_DISABLED",
      });
    }

    if (
      order.status !== OrderStatus.PENDING ||
      !order.reservationExpiresAt ||
      order.reservationExpiresAt <= new Date()
    ) {
      throw new BadRequestException("This order is not awaiting payment");
    }

    if (!order.items || order.items.length === 0) {
      throw new BadRequestException("Order must contain at least one item");
    }

    if (order.paymentSessionId || order.paymobIntentionId) {
      // C-01: a session created before the secure association has no stored Paymob order id, so a
      // payment made through it could not be tied to this order. Do not hand it out again.
      if (!order.paymobOrderId) {
        throw new BadRequestException({
          message: "This order's payment session cannot be confirmed automatically. Please place a new order.",
          code: "PAYMOB_SESSION_NOT_ASSOCIATED",
        });
      }
      const reused = await this.tryReuseExistingCheckoutSession(
        order.id,
        order.orderNumber,
        order.paymentSessionId || order.paymobIntentionId || "",
      );
      if (reused) {
        return reused;
      }
      throw new BadRequestException("This order already has a checkout session");
    }

    const frontendUrl = getFirstOrigin(process.env.FRONTEND_URL, "http://localhost:3001");
    // PAY-N1: Paymob must call the API host, not the store (the store has no
    // route for the webhook). PUBLIC_API_URL is the API's own public origin.
    const apiUrl = getFirstOrigin(process.env.PUBLIC_API_URL, frontendUrl);
    const amountInPiasters = Math.round(new Decimal(order.totalAmount ?? 0).toNumber() * 100);

    const customerName = order.customerName?.trim() || "Customer";
    const nameParts = customerName.split(" ");
    const firstName = nameParts[0] || "Customer";
    const lastName = nameParts.slice(1).join(" ") || "RIVE";

    // P2-A-006: Paymob requires the item lines to add up to the amount. Shipping and the COD fee are
    // lines of their own. A discount cannot be a negative line, so with a discount (or any rounding
    // difference) the order is sent as one line for the whole amount instead of lines that do not
    // add up. The check below makes a mismatch impossible to send.
    const piastersOf = (value: unknown) => Math.round(new Decimal(value as Decimal.Value).toNumber() * 100);
    const itemLines = order.items.map((item) => ({
      name: item.productVariant.product.name,
      amount: piastersOf(item.unitPrice),
      description: `${item.productVariant.product.name} - Size: ${item.productVariant.size}`,
      quantity: item.quantity,
    }));
    const extraLines = [
      { name: "Shipping", fee: piastersOf(order.shippingFee ?? 0) },
      { name: "Cash on delivery fee", fee: piastersOf(order.codFee ?? 0) },
    ]
      .filter((l) => l.fee > 0)
      .map((l) => ({ name: l.name, amount: l.fee, description: l.name, quantity: 1 }));
    const sumOf = (lines: Array<{ amount: number; quantity: number }>) =>
      lines.reduce((total, l) => total + l.amount * l.quantity, 0);
    let lineItems = [...itemLines, ...extraLines];
    if (sumOf(lineItems) !== amountInPiasters) {
      lineItems = [
        {
          name: `Order ${order.orderNumber}`,
          amount: amountInPiasters,
          description: `Order ${order.orderNumber}`,
          quantity: 1,
        },
      ];
    }
    if (sumOf(lineItems) !== amountInPiasters) {
      throw new BadRequestException("The order total could not be expressed as payment lines");
    }

    // Configuration is read before Paymob is called, so a missing value never leaves an
    // orphan intention behind.
    const integrationId = this.getIntegrationId();
    const publicKey = this.getPublicKey();

    const payload = {
      amount: amountInPiasters,
      currency: "EGP",
      payment_methods: [integrationId],
      items: lineItems,
      billing_data: {
        first_name: firstName,
        last_name: lastName,
        email: order.customerEmail || "customer@example.com",
        // The customer's own data; "NA" is Paymob's documented value for a field we do not have.
        phone_number: order.shippingPhone?.trim() || "NA",
        street: order.shippingAddress?.trim() || "NA",
        city: order.shippingCity?.trim() || "NA",
        country: order.shippingCountry?.trim() || "EG",
        state: "NA",
        apartment: "NA",
        floor: "NA",
        building: "NA",
      },
      special_reference: order.id,
      notification_url: `${apiUrl}/api/v1/payments/paymob-webhook`,
      redirection_url: `${frontendUrl}/checkout/success?orderNumber=${order.orderNumber}`,
    };

    try {
      const response = await fetch("https://accept.paymob.com/v1/intention/", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.getApiKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(`Paymob Intention API returned status ${response.status}: ${errorText}`);
        throw new BadRequestException("Failed to create Paymob intention");
      }

      const resData = (await response.json()) as {
        id?: unknown;
        client_secret?: unknown;
        intention_order_id?: unknown;
      } | null;

      const clientSecret =
        typeof resData?.client_secret === "string" && resData.client_secret.trim() ? resData.client_secret : undefined;
      // The generic `id` is NOT the order id (their relationship is unproven); it stays separate.
      const intentionId =
        typeof resData?.id === "string" || typeof resData?.id === "number" ? String(resData.id) : undefined;
      // C-01: the trusted identifier a callback is later matched against. Exactly this field.
      const paymobOrderId = normalizePaymobOrderId(resData?.intention_order_id);

      if (!clientSecret) {
        throw new BadRequestException("Paymob response missing client_secret");
      }
      if (!paymobOrderId) {
        // Nothing is stored and no link is returned: a session without its trusted order id could
        // be paid but never matched to this order.
        this.logger.error(
          `Paymob intention response for order ${order.id} has no usable intention_order_id; checkout refused`,
        );
        throw new BadRequestException({
          message: "Paymob response missing a usable intention_order_id",
          code: "PAYMOB_ORDER_ID_MISSING",
        });
      }

      const checkoutUrl = `https://accept.paymob.com/unifiedcheckout/?publicKey=${publicKey}&clientSecret=${clientSecret}`;

      // One atomic compare-and-set: the session, the intention and the trusted order id are stored
      // together or not at all (and only for a PENDING order with no session yet).
      const updated = await this.prisma.order.updateMany({
        where: {
          id: order.id,
          status: OrderStatus.PENDING,
          paymentSessionId: null,
          paymobOrderId: null,
        },
        data: {
          paymentSessionId: clientSecret,
          paymobIntentionId: intentionId,
          paymobOrderId,
        },
      });

      if (updated.count !== 1) {
        const persistedOrder = await this.prisma.order.findUnique({
          where: { id: order.id },
          select: { paymentSessionId: true },
        });
        if (persistedOrder?.paymentSessionId === clientSecret) {
          return {
            sessionId: clientSecret,
            url: checkoutUrl,
            orderId: order.id,
            orderNumber: order.orderNumber,
            message: "Checkout session already exists.",
          };
        }
        throw new BadRequestException("Order is no longer awaiting payment");
      }

      return {
        sessionId: clientSecret,
        url: checkoutUrl,
        orderId: order.id,
        orderNumber: order.orderNumber,
        message: "Checkout session created successfully.",
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      this.logger.error(
        `Failed to create Paymob intention for order ${order.id}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new BadRequestException("Failed to create Paymob checkout session");
    }
  }

  private async tryReuseExistingCheckoutSession(orderId: string, orderNumber: string, paymentSessionId: string) {
    if (!paymentSessionId) return null;
    const publicKey = this.getPublicKey();
    const checkoutUrl = `https://accept.paymob.com/unifiedcheckout/?publicKey=${publicKey}&clientSecret=${paymentSessionId}`;
    return {
      sessionId: paymentSessionId,
      url: checkoutUrl,
      orderId,
      orderNumber,
      message: "Checkout session already exists.",
    };
  }

  public calculateHmac(payload: any): string {
    const obj = payload?.obj || payload;
    const errorOccured =
      String(obj?.error_occured ?? false) === "true" || obj?.error_occured === true ? "true" : "false";
    const hasParentTransaction =
      String(obj?.has_parent_transaction ?? false) === "true" || obj?.has_parent_transaction === true
        ? "true"
        : "false";
    const is3dSecure = String(obj?.is_3d_secure ?? false) === "true" || obj?.is_3d_secure === true ? "true" : "false";
    const isAuth = String(obj?.is_auth ?? false) === "true" || obj?.is_auth === true ? "true" : "false";
    const isCapture = String(obj?.is_capture ?? false) === "true" || obj?.is_capture === true ? "true" : "false";
    const isRefunded = String(obj?.is_refunded ?? false) === "true" || obj?.is_refunded === true ? "true" : "false";
    const isStandalonePayment =
      String(obj?.is_standalone_payment ?? false) === "true" || obj?.is_standalone_payment === true ? "true" : "false";
    const isVoided = String(obj?.is_voided ?? false) === "true" || obj?.is_voided === true ? "true" : "false";
    const pending = String(obj?.pending ?? false) === "true" || obj?.pending === true ? "true" : "false";
    const success = String(obj?.success ?? false) === "true" || obj?.success === true ? "true" : "false";

    const orderId =
      typeof obj?.order === "object" && obj?.order !== null ? String(obj.order.id ?? "") : String(obj?.order ?? "");

    const owner = String(obj?.owner ?? "");

    const concatenated = [
      String(obj?.amount_cents ?? ""),
      String(obj?.created_at ?? ""),
      String(obj?.currency ?? ""),
      errorOccured,
      hasParentTransaction,
      String(obj?.id ?? ""),
      String(obj?.integration_id ?? ""),
      is3dSecure,
      isAuth,
      isCapture,
      isRefunded,
      isStandalonePayment,
      isVoided,
      orderId,
      owner,
      pending,
      String(obj?.source_data?.pan ?? ""),
      String(obj?.source_data?.sub_type ?? ""),
      String(obj?.source_data?.type ?? ""),
      success,
    ].join("");

    return createHmac("sha512", this.getHmacSecret()).update(concatenated).digest("hex");
  }

  /**
   * The transaction's own verdict, from signed fields only. Voids, refunds and child
   * transactions are never a payment of an order; pending is not a result yet.
   */
  private classifyTransaction(obj: PaymobTransactionFlags | null | undefined): PaymobVerdict {
    return classifyPaymobTransaction(obj);
  }

  /**
   * Null when the signed transaction is a valid card payment attempt for this order: our card
   * integration, EGP, exactly the order total, and an order we opened a Paymob session for.
   * Otherwise the reason it does not belong to the order.
   */
  private associationMismatch(
    order: {
      paymentMethod: PaymentMethod;
      paymentSessionId: string | null;
      totalAmount: Prisma.Decimal | Decimal | string | number;
    },
    obj: any,
  ): string | null {
    if (order.paymentMethod !== PaymentMethod.ONLINE) return "order_not_paid_by_card";
    if (!order.paymentSessionId) return "no_paymob_session_for_order";
    if (Number(obj?.integration_id) !== this.getIntegrationId()) return "integration_mismatch";
    if (
      String(obj?.currency ?? "")
        .trim()
        .toUpperCase() !== "EGP"
    )
      return "currency_mismatch";
    const amount = Number(obj?.amount_cents);
    if (!Number.isInteger(amount) || amount !== toPiasters(order.totalAmount)) return "amount_mismatch";
    return null;
  }

  /** The Paymob order id from the HMAC-verified payload (`order.id`, or `order` when it is a scalar). */
  private signedOrderIdOf(obj: any): string | null {
    const order = obj?.order;
    return normalizePaymobOrderId(typeof order === "object" && order !== null ? order.id : order);
  }

  /** Every unsigned reference the payload carries (diagnostics only; none is trusted). */
  private unsignedReferencesOf(obj: any): string[] {
    const candidates = [obj?.special_reference, obj?.order?.merchant_order_id, obj?.merchant_order_id];
    const out: string[] = [];
    for (const value of candidates) {
      if (typeof value !== "string" && typeof value !== "number") continue;
      const text = String(value).trim();
      if (text && !out.includes(text)) out.push(text);
    }
    return out;
  }

  /** Writes an audit entry unless the same action was already recorded for the entity in 24 hours. */
  private async auditOnce(
    tx: Prisma.TransactionClient,
    entityType: string,
    entityId: string,
    action: string,
    changes: Prisma.InputJsonValue,
  ): Promise<void> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const existing = await tx.auditLog.findFirst({
      where: { entityType, entityId, action, createdAt: { gte: since } },
      select: { id: true },
    });
    if (existing) return;
    await tx.auditLog.create({ data: { action, entityType, entityId, changes } });
  }

  /**
   * A verified callback that no order is tied to (C-01). It is recorded for a person, once per
   * transaction per day, and changes nothing. If its unsigned reference names a card order that
   * has no stored Paymob order id (a legacy session) and the signed amount, currency and
   * integration fit that order, the order is flagged too, so a late genuine payment is found.
   * The reference only points the investigation; it never moves an order.
   */
  private async recordUnassociatedCallback(
    tx: Prisma.TransactionClient,
    input: {
      transactionId: string;
      eventType: string;
      signedOrderId: string | null;
      references: string[];
      outcome: string;
      obj: any;
    },
  ): Promise<void> {
    const { transactionId, eventType, signedOrderId, references, outcome, obj } = input;
    const candidate = references.length
      ? await tx.order.findFirst({
          where: { OR: references.flatMap((ref) => [{ id: ref }, { orderNumber: ref }]) },
          select: {
            id: true,
            orderNumber: true,
            status: true,
            paymentMethod: true,
            totalAmount: true,
            paymentSessionId: true,
            paymobOrderId: true,
          },
        })
      : null;
    const legacyCandidate =
      candidate && candidate.paymentMethod === PaymentMethod.ONLINE && candidate.paymobOrderId === null
        ? candidate
        : null;

    await this.auditOnce(tx, "PaymobTransaction", transactionId, "payment.paymob_callback_unassociated", {
      reason: signedOrderId ? "signed_order_not_associated" : "signed_order_id_invalid",
      transactionId,
      eventType,
      outcome,
      signedOrderId,
      suppliedReferences: references.map((r) => r.slice(0, 64)),
      amount_cents: obj?.amount_cents ?? null,
      currency: obj?.currency ?? null,
      integration_id: obj?.integration_id ?? null,
      legacyCandidate: legacyCandidate
        ? { orderId: legacyCandidate.id, orderNumber: legacyCandidate.orderNumber, status: legacyCandidate.status }
        : null,
    });

    if (legacyCandidate && outcome === "success" && this.associationMismatch(legacyCandidate, obj) === null) {
      await this.auditOnce(tx, "Order", legacyCandidate.id, "payment.paymob_callback_needs_manual_review", {
        reason: "legacy_order_without_paymob_order_id",
        transactionId,
        note: "A signed successful Paymob payment names this order only through an unsigned reference. It was NOT applied. Check the transaction in the Paymob dashboard before marking the order paid or refunding it.",
        amount_cents: obj?.amount_cents ?? null,
      });
    }
  }

  async handleWebhook(payload: any, signatureOrQueryHmac?: string) {
    if (!payload) {
      throw new BadRequestException("Webhook payload missing");
    }

    if (typeof payload === "object" && payload !== null && payload.type === "Buffer" && Array.isArray(payload.data)) {
      payload = Buffer.from(payload.data);
    }

    if (Buffer.isBuffer(payload)) {
      try {
        payload = JSON.parse(payload.toString("utf8"));
      } catch {
        throw new BadRequestException("Invalid JSON payload Buffer");
      }
    }

    const hmacSecret = this.getHmacSecret();
    if (!hmacSecret) {
      throw new BadRequestException("Paymob HMAC secret not configured");
    }

    const receivedHmac =
      signatureOrQueryHmac ||
      (typeof payload === "object" && payload !== null ? payload.hmac || payload.obj?.hmac : "") ||
      "";

    if (!receivedHmac) {
      throw new BadRequestException("HMAC signature missing");
    }

    const calculatedHmac = this.calculateHmac(payload);

    if (!timingSafeStringEqual(calculatedHmac.toLowerCase(), receivedHmac.toLowerCase())) {
      this.logger.warn("Paymob webhook HMAC verification failed");
      throw new BadRequestException("Webhook verification failed");
    }

    const obj = payload.obj || payload;
    const transactionId = String(obj.id ?? "");
    const eventType = payload.type || "TRANSACTION";

    if (!transactionId) {
      throw new BadRequestException("Webhook payload missing transaction ID");
    }

    // C-01 gate: card payment confirmation is off until the secure association is enabled. The
    // signature was valid, but nothing is read or written; a 503 makes Paymob deliver it again later.
    if (!this.isCardPaymentsEnabled()) {
      this.logger.warn(`Paymob webhook ${transactionId} not processed: ${PAYMOB_CARD_PAYMENTS_ENV} is not "true"`);
      throw new ServiceUnavailableException({
        message: "Card payment confirmation is not enabled",
        code: "PAYMOB_CARD_PAYMENTS_DISABLED",
      });
    }

    // C-01. The order is chosen ONLY by the signed `obj.order.id` (inside the HMAC, see
    // calculateHmac) matched to the Order.paymobOrderId stored when the session was created.
    // special_reference / merchant_order_id are NOT signed by Paymob: they are diagnostics that must
    // agree with the order found, never a way to find or redirect to one.
    const signedOrderId = this.signedOrderIdOf(obj);
    const references = this.unsignedReferencesOf(obj);
    const outcome = this.classifyTransaction(obj);

    try {
      return await this.prisma
        .$transaction(async (tx) => {
          const order = signedOrderId
            ? await tx.order.findUnique({
                where: { paymobOrderId: signedOrderId },
                select: {
                  id: true,
                  orderNumber: true,
                  status: true,
                  paymentStatus: true,
                  paymentMethod: true,
                  totalAmount: true,
                  paymentSessionId: true,
                  paymobTransactionId: true,
                },
              })
            : null;

          if (!order) {
            // No order is tied to this signed id (legacy session, unknown, or the id is missing or
            // malformed). Nothing is paid, cancelled or released, and NO processed-event row is
            // written, so the delivery can still be handled once the association is fixed.
            await this.recordUnassociatedCallback(tx, {
              transactionId,
              eventType,
              signedOrderId,
              references,
              outcome,
              obj,
            });
            this.logger.error(
              `Paymob transaction ${transactionId} is not tied to any order (${signedOrderId ? "unknown signed order id" : "signed order id missing or invalid"}); manual review needed`,
            );
            return {
              received: true,
              eventType,
              rejected: signedOrderId ? "signed_order_not_associated" : "signed_order_id_invalid",
              message: "Webhook verified but not associated with an order; nothing changed.",
            };
          }

          // Unsigned references must agree with the securely associated order; if one points
          // elsewhere the payload was tampered with (or is a replay aimed at another order).
          const disagreeing = references.filter((ref) => ref !== order.id && ref !== order.orderNumber);
          if (disagreeing.length > 0) {
            await tx.auditLog.create({
              data: {
                action: "payment.paymob_webhook_rejected",
                entityType: "Order",
                entityId: order.id,
                changes: {
                  reason: "unsigned_reference_mismatch",
                  transactionId,
                  outcome,
                  suppliedReferences: disagreeing.map((r) => r.slice(0, 64)),
                },
              },
            });
            this.logger.error(
              `Paymob transaction ${transactionId} rejected for order ${order.orderNumber}: unsigned reference disagrees with the signed order id`,
            );
            return {
              received: true,
              orderId: order.id,
              rejected: "unsigned_reference_mismatch",
              message: "Webhook verified but rejected; order unchanged.",
            };
          }

          if (order.paymentMethod === PaymentMethod.COD) {
            await tx.processedPaymobEvent.create({
              data: { paymobTransactionId: transactionId, eventType, orderId: order.id },
            });
            this.logger.warn(`Paymob webhook received for COD order ${order.id}. Ignoring webhook.`);
            await tx.auditLog.create({
              data: {
                action: "payment.paymob_webhook_ignored_cod",
                entityType: "Order",
                entityId: order.id,
                changes: { transactionId, eventType },
              },
            });
            return {
              received: true,
              orderId: order.id,
              message: "Paymob webhook ignored for COD order",
            };
          }

          // C-01b: a pending transaction is not a result yet. Nothing changes and NO processed-event
          // row is written, because Paymob reports the final result under the same transaction id.
          if (outcome === "pending") {
            await tx.auditLog.create({
              data: {
                action: "payment.paymob_pending",
                entityType: "Order",
                entityId: order.id,
                changes: { transactionId, orderNumber: order.orderNumber },
              },
            });
            return {
              received: true,
              orderId: order.id,
              status: order.status,
              message: "Payment pending; order unchanged.",
            };
          }

          const rejection =
            outcome === "not_a_payment" ? "voided_refunded_or_child_transaction" : this.associationMismatch(order, obj);
          if (rejection) {
            // Signed by Paymob but not a valid payment for THIS order: change nothing, keep no
            // processed-event row (a forged re-target must not block the genuine delivery).
            await tx.auditLog.create({
              data: {
                action: "payment.paymob_webhook_rejected",
                entityType: "Order",
                entityId: order.id,
                changes: {
                  reason: rejection,
                  transactionId,
                  outcome,
                  amount_cents: obj.amount_cents ?? null,
                  currency: obj.currency ?? null,
                  integration_id: obj.integration_id ?? null,
                  expected_amount_cents: toPiasters(order.totalAmount),
                },
              },
            });
            this.logger.error(
              `Paymob transaction ${transactionId} rejected for order ${order.orderNumber}: ${rejection}`,
            );
            return {
              received: true,
              orderId: order.id,
              rejected: rejection,
              message: "Webhook verified but rejected; order unchanged.",
            };
          }

          await tx.processedPaymobEvent.create({
            data: {
              paymobTransactionId: transactionId,
              eventType,
              orderId: order.id,
            },
          });

          if (outcome === "success") {
            // Money arrived for an order that was already expired/cancelled (customer paid after
            // the reservation window). Marking it paid would fail and Paymob would retry forever,
            // so record it for manual review instead (refund or re-create the order).
            if (order.status === OrderStatus.EXPIRED || order.status === OrderStatus.CANCELLED) {
              await tx.order.update({
                where: { id: order.id },
                data: { paymobTransactionId: transactionId },
              });
              await tx.auditLog.create({
                data: {
                  action: "payment.received_for_closed_order",
                  entityType: "Order",
                  entityId: order.id,
                  changes: {
                    transactionId,
                    orderNumber: order.orderNumber,
                    orderStatus: order.status,
                    note: "Customer paid after the order was closed. Review and refund in Paymob.",
                  },
                },
              });
              this.logger.error(
                `Payment ${transactionId} received for closed order ${order.orderNumber} (${order.status}) - manual review needed`,
              );
              return {
                received: true,
                orderId: order.id,
                message: "Payment received for a closed order; flagged for manual review.",
              };
            }

            // A second, different successful transaction for an order that is already paid: keep
            // the first transaction (refunds target it) and flag a possible double charge.
            if (order.paymentStatus === PaymentStatus.PAID) {
              await tx.auditLog.create({
                data: {
                  action: "payment.additional_success_for_paid_order",
                  entityType: "Order",
                  entityId: order.id,
                  changes: {
                    transactionId,
                    keptTransactionId: order.paymobTransactionId,
                    orderNumber: order.orderNumber,
                    note: "Possible double charge. Review in Paymob.",
                  },
                },
              });
              return {
                received: true,
                orderId: order.id,
                status: order.status,
                message: "Order already paid; flagged for review.",
              };
            }

            const paidOrder = await this.ordersService.markPaidInTransaction(tx, order.id);

            await tx.order.update({
              where: { id: order.id },
              data: { paymobTransactionId: transactionId },
            });

            await this.emitPaymentEvent(tx, order.id, "payment.succeeded", transactionId, obj);

            return {
              received: true,
              orderId: paidOrder.id,
              status: paidOrder.status,
            };
          }

          // Definitive failure of ONE card attempt. P2-A-001: a declined card is not the end of the
          // order; the customer may retry on the same session. The order stays PENDING with its stock
          // and coupon reserved, and the reservation timer (expiry job) is what releases them if no
          // attempt ever succeeds. A late success therefore never lands on a CANCELLED order.
          if (order.status !== OrderStatus.PENDING) {
            return {
              received: true,
              orderId: order.id,
              status: order.status,
              message: "Failed attempt ignored; order is not pending.",
            };
          }
          await tx.auditLog.create({
            data: {
              action: "payment.attempt_failed",
              entityType: "Order",
              entityId: order.id,
              changes: { transactionId, orderNumber: order.orderNumber },
            },
          });
          await this.emitPaymentEvent(tx, order.id, "payment.failed", transactionId, obj);
          return {
            received: true,
            orderId: order.id,
            status: OrderStatus.PENDING,
            message: "Failed attempt recorded; the order stays pending so the customer can retry.",
          };
        })
        .finally(() => this.agentEvents?.kick());
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        return {
          received: true,
          eventId: transactionId,
          message: "Webhook already processed.",
        };
      }
      if (!(error instanceof HttpException)) {
        this.logger.error(
          `Unexpected error while processing Paymob webhook ${transactionId} (signed order ${signedOrderId ?? "none"})`,
          error instanceof Error ? error.stack : String(error),
        );
        throw new InternalServerErrorException("Failed to process Paymob webhook");
      }
      throw error;
    }
  }

  /**
   * F-04 refund lifecycle. Every attempt is a Refund row; the active row is the lock (at most one
   * PENDING / PROCESSING / UNKNOWN / CONFIRMED refund per order, enforced by a partial unique index):
   *   PENDING     row written with the claim journal entry in ONE transaction; Paymob not called
   *   PROCESSING  committed right before the Paymob call
   *   CONFIRMED   Paymob accepted the refund: in the same transaction the order becomes REFUNDED
   *               (status and paymentStatus together). This is the only way a card order is refunded.
   *   FAILED      Paymob refused it (4xx): no money moved; the order stays PAID and can be retried
   *   UNKNOWN     no usable answer (network error, timeout, 5xx, crash during the call): the order
   *               stays PAID but cannot be refunded again (the active row blocks it) until an admin
   *               checks Paymob and resolves it
   * The AuditLog journal (REFUND_JOURNAL) is still written for every step.
   *
   * Idempotency: the same idempotencyKey never calls Paymob twice; it returns the stored outcome.
   */
  async refundTransaction(
    orderId: string,
    amount?: number,
    options: { idempotencyKey?: string; actorUserId?: string } = {},
  ) {
    const idempotencyKey = this.normalizeIdempotencyKey(options.idempotencyKey);
    if (options.idempotencyKey !== undefined) {
      const replay = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
      if (replay) return this.refundReplay(replay, orderId, amount);
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
    });

    if (!order) {
      throw new NotFoundException("Order not found");
    }

    if (order.status === OrderStatus.REFUNDED || order.paymentStatus === PaymentStatus.REFUNDED) {
      // A retry with the same key can arrive after the first request claimed the order.
      if (options.idempotencyKey !== undefined) {
        const existing = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
        if (existing) return this.refundReplay(existing, orderId, amount);
      }
      throw new BadRequestException({ message: "Order has already been refunded", code: "REFUND_ALREADY_REFUNDED" });
    }

    // Phase 4C: a card order that was shipped or delivered is refunded only against an approved
    // return (received, inspected PASSED, approved). Checked here for a clear answer and again
    // inside the claim, under the order lock, which is what counts.
    const afterShipping = isAfterShipping(order.status);
    // P3-NEW-8: a closed order whose payment staff settled (paymentStatus PAID + transaction id) is
    // refunded whole, like a paid order that never shipped.
    const closedPaid =
      isClosedOrder(order.status) &&
      order.paymentMethod === PaymentMethod.ONLINE &&
      order.paymentStatus === PaymentStatus.PAID;
    if (
      order.status !== OrderStatus.PAID &&
      !closedPaid &&
      !(afterShipping && order.paymentMethod === PaymentMethod.ONLINE)
    ) {
      throw new BadRequestException("Only paid orders can be refunded");
    }
    if ((afterShipping || closedPaid) && order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException("Only paid orders can be refunded");
    }

    if (!order.paymobTransactionId) {
      throw new BadRequestException("Order does not have a valid Paymob transaction ID for refund");
    }

    const returnToRefund = afterShipping ? await this.approvedReturnOf(this.prisma, order.id) : null;
    if (afterShipping && !returnToRefund) {
      throw new BadRequestException(REQUIRES_APPROVED_RETURN);
    }

    const totalCents = toPiasters(order.totalAmount);
    // P2-A-003: after shipping, the refund is the value of the items of the approved return (no item
    // list = the whole order), never more. A caller-sent amount may only confirm that value. Before
    // shipping the order is refunded whole (cancelling a paid order), as before.
    let refundAmountCents: number;
    if (returnToRefund) {
      refundAmountCents = await this.returnValueCents(this.prisma, order, returnToRefund);
      if (amount !== undefined && amount !== null && Math.round(Number(amount) * 100) !== refundAmountCents) {
        throw new BadRequestException({
          code: "REFUND_AMOUNT_MISMATCH",
          message: `The refund amount must equal the value of the approved return's items (${refundAmountCents / 100})`,
        });
      }
    } else {
      refundAmountCents = this.refundAmountToCents(amount, totalCents);
    }

    // Claim: the PENDING refund row is the lock. The order itself stays PAID until Paymob confirms
    // (BL-01: a refund that failed or is unknown never shows the order as REFUNDED). Two admins
    // pressing "refund" at once: the partial unique index "Refund_one_active_per_order" lets only
    // one active refund exist per order, so the second claim fails and Paymob is called once.
    // The no-op update checks (and row-locks) that the order is still paid at claim time.
    let refund: Prisma.RefundGetPayload<object> | null;
    try {
      refund = await this.prisma.$transaction(async (tx) => {
        // Locks the order row; the status must still be the one checked above. Return changes take
        // the same lock first, so the approval read below cannot change until this commits.
        const result = await tx.order.updateMany({
          where: {
            id: order.id,
            status: afterShipping || closedPaid ? order.status : OrderStatus.PAID,
            paymentStatus: PaymentStatus.PAID,
          },
          data: { updatedAt: new Date() },
        });
        if (result.count !== 1) return null;
        const approvedReturn = afterShipping ? await this.approvedReturnOf(tx, order.id) : null;
        if (afterShipping && !approvedReturn) throw new BadRequestException(REQUIRES_APPROVED_RETURN);
        // Under the order lock: what was already refunded plus this refund never exceeds the order.
        const alreadyRefunded = await this.confirmedRefundedCents(tx, order.id);
        if (alreadyRefunded + refundAmountCents > totalCents) {
          throw new ConflictException({
            message: "The refunds of this order would exceed its total",
            code: "REFUND_EXCEEDS_ORDER_TOTAL",
          });
        }
        const created = await tx.refund.create({
          data: {
            orderId: order.id,
            amountCents: refundAmountCents,
            paymobTransactionId: order.paymobTransactionId!,
            idempotencyKey,
            requestedById: options.actorUserId,
            returnRequestId: approvedReturn?.id ?? null,
          },
        });
        await tx.auditLog.create({
          data: {
            action: REFUND_JOURNAL.claimed,
            entityType: "Order",
            entityId: order.id,
            userId: options.actorUserId,
            changes: {
              amount_cents: refundAmountCents,
              transactionId: order.paymobTransactionId,
              refundId: created.id,
              ...(approvedReturn ? { returnId: approvedReturn.id } : {}),
            },
          },
        });
        return created;
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        // Same key used concurrently, or another refund of this order is active: never a second
        // Paymob call. Report what that active refund is.
        const existing = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
        if (existing) return this.refundReplay(existing, orderId, amount);
        const active = await this.prisma.refund.findFirst({
          where: {
            orderId: order.id,
            status: {
              in: [RefundStatus.PENDING, RefundStatus.PROCESSING, RefundStatus.UNKNOWN, RefundStatus.CONFIRMED],
            },
          },
          select: { status: true },
        });
        if (active?.status === RefundStatus.CONFIRMED) {
          throw new BadRequestException({
            message: "Order has already been refunded",
            code: "REFUND_ALREADY_REFUNDED",
          });
        }
        if (active?.status === RefundStatus.UNKNOWN) {
          throw new ConflictException({
            message:
              "A previous refund of this order could not be confirmed with Paymob. Check the Paymob dashboard and resolve it before refunding again.",
            code: "REFUND_OUTCOME_UNKNOWN",
          });
        }
        throw new ConflictException({
          message: "A refund for this order is already in progress",
          code: "REFUND_IN_PROGRESS",
        });
      }
      throw error;
    }
    if (!refund) {
      if (options.idempotencyKey !== undefined) {
        const existing = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
        if (existing) return this.refundReplay(existing, orderId, amount);
      }
      // The order changed between the checks above and the claim (refunded, cancelled, shipped...).
      throw new ConflictException({
        message: "Order changed meanwhile; reload it before refunding",
        code: "REFUND_NOT_ALLOWED",
      });
    }

    const journal = this.refundJournal(order.id, refund.id, refundAmountCents, options.actorUserId);

    // PROCESSING is committed before the call: a row still PENDING later proves Paymob was never
    // called (reconcile may release it); a PROCESSING row left behind means "outcome unknown".
    const started = await this.prisma.refund.updateMany({
      where: { id: refund.id, status: RefundStatus.PENDING },
      data: { status: RefundStatus.PROCESSING, processingAt: new Date() },
    });
    if (started.count !== 1) {
      throw new ConflictException({
        message: "Refund state changed before it was sent; check the refunds list",
        code: "REFUND_IN_PROGRESS",
      });
    }

    let response: Response;
    try {
      response = await fetch("https://accept.paymob.com/api/acceptance/void_refund/refund", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.getApiKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          transaction_id: order.paymobTransactionId,
          amount_cents: refundAmountCents,
        }),
        signal: AbortSignal.timeout(REFUND_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return this.markRefundUnknown(
        refund.id,
        order.id,
        journal,
        error instanceof Error ? error.message : String(error),
      );
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      this.logger.error(`Paymob Refund API failed with status ${response.status}: ${errorText}`);
      if (response.status >= 500) {
        // A server error does not prove that no money moved.
        return this.markRefundUnknown(refund.id, order.id, journal, `Paymob HTTP ${response.status}`);
      }
      // Paymob refused it, so no money moved: the attempt is FAILED, the order stays PAID and a
      // new refund can be made.
      await this.prisma.refund.updateMany({
        where: { id: refund!.id, status: RefundStatus.PROCESSING },
        data: { status: RefundStatus.FAILED, failureReason: `Paymob HTTP ${response.status}`, completedAt: new Date() },
      });
      await journal(REFUND_JOURNAL.released, { httpStatus: response.status });
      throw new BadRequestException({ message: "Failed to process refund with Paymob", code: "REFUND_FAILED" });
    }

    const resData = (await response.json().catch(() => ({}))) as { id?: string | number } | null;
    const paymobRefundId = resData?.id !== undefined && resData?.id !== null ? String(resData.id) : null;
    // One transaction: order, refund, journal and both events; if it fails, the attempt is UNKNOWN.
    // A confirmation that lost a race to another confirmation of this refund gets that result.
    const confirmedElsewhere = await this.recordAcceptedRefund({
      order,
      refundId: refund.id,
      paymobRefundId,
      refundAmountCents,
      totalCents,
      actorUserId: options.actorUserId,
      journal,
    });
    if (confirmedElsewhere) return confirmedElsewhere;

    // Best-effort immediate delivery after the commit. A crash here loses nothing: the events are
    // already committed and the dispatcher cron sends them.
    if (this.agentEvents) await this.agentEvents.kick();

    return {
      success: true,
      orderId: order.id,
      refundId: refund.id,
      status: RefundStatus.CONFIRMED,
      refundedAmount: refundAmountCents / 100,
      paymobResponse: resData,
    };
  }

  /** Sum of the CONFIRMED refunds of an order, in piasters. */
  private async confirmedRefundedCents(
    client: Pick<Prisma.TransactionClient, "refund">,
    orderId: string,
    exceptRefundId?: string,
  ): Promise<number> {
    const rows = await client.refund.findMany({
      where: { orderId, status: RefundStatus.CONFIRMED, ...(exceptRefundId ? { id: { not: exceptRefundId } } : {}) },
      select: { amountCents: true },
    });
    return rows.reduce((sum, r) => sum + r.amountCents, 0);
  }

  /**
   * P2-A-003. What an approved return is worth, in piasters: the unit prices of the returned items
   * (the return's [{sku, qty}] list), reduced by the order's discount share. A return with no item
   * list, or one that covers every unit sold, is the whole order (shipping included).
   */
  private async returnValueCents(
    client: Pick<Prisma.TransactionClient, "orderItem">,
    order: Order,
    ret: { items: Prisma.JsonValue | null },
  ): Promise<number> {
    const totalCents = toPiasters(order.totalAmount);
    const requested = Array.isArray(ret.items) ? (ret.items as unknown[]) : [];
    if (requested.length === 0) return totalCents;
    const lines = await client.orderItem.findMany({
      where: { orderId: order.id },
      select: { quantity: true, unitPrice: true, productVariant: { select: { sku: true } } },
    });
    const wanted = new Map<string, number>();
    for (const raw of requested) {
      const r = raw as { sku?: unknown; qty?: unknown };
      const qty = Number(r?.qty);
      if (typeof r?.sku !== "string" || !Number.isInteger(qty) || qty < 1) {
        throw new BadRequestException({
          message: "The approved return has an invalid item line",
          code: "REFUND_RETURN_ITEMS_INVALID",
        });
      }
      wanted.set(r.sku, (wanted.get(r.sku) ?? 0) + qty);
    }
    let itemsCents = 0;
    let allUnits = true;
    const known = new Set<string>();
    for (const line of lines) {
      const sku = line.productVariant.sku;
      known.add(sku);
      const qty = Math.min(wanted.get(sku) ?? 0, line.quantity);
      if (qty < line.quantity) allUnits = false;
      itemsCents += qty * toPiasters(line.unitPrice);
    }
    for (const sku of wanted.keys()) {
      if (!known.has(sku)) {
        throw new BadRequestException({
          message: `The approved return lists an item that is not in this order (${sku})`,
          code: "REFUND_RETURN_ITEMS_INVALID",
        });
      }
    }
    if (allUnits) return totalCents;
    const subtotalCents = toPiasters(order.subtotal ?? 0);
    const discountCents = toPiasters(order.discount ?? 0);
    const value =
      subtotalCents > 0 && discountCents > 0
        ? Math.round((itemsCents * (subtotalCents - discountCents)) / subtotalCents)
        : itemsCents;
    if (value <= 0) {
      throw new BadRequestException({
        message: "The approved return has no value to refund",
        code: "REFUND_RETURN_ITEMS_INVALID",
      });
    }
    return Math.min(value, totalCents);
  }

  /**
   * Applies a CONFIRMED refund to its order, inside the confirming transaction, under the order lock.
   * The order becomes REFUNDED (status and paymentStatus together) only when the confirmed refunds add
   * up to the whole order; a partial refund leaves the order as it is. A whole-order refund of an order
   * that never shipped puts its pieces back on the shelf (P2-A-004). Returns whether the order is now
   * fully refunded.
   */
  private async applyConfirmedRefundToOrder(
    tx: Prisma.TransactionClient,
    order: { id: string; status: OrderStatus; totalAmount: Prisma.Decimal | Decimal | string | number },
    refundId: string,
    refundAmountCents: number,
    actorUserId?: string,
  ): Promise<boolean> {
    const prior = await this.confirmedRefundedCents(tx, order.id, refundId);
    const full = prior + refundAmountCents >= toPiasters(order.totalAmount);
    const updated = await tx.order.updateMany({
      where: { id: order.id, paymentStatus: PaymentStatus.PAID },
      data: {
        ...(full ? { status: OrderStatus.REFUNDED, paymentStatus: PaymentStatus.REFUNDED } : { updatedAt: new Date() }),
        ...(actorUserId ? { updatedById: actorUserId } : {}),
      },
    });
    // A closed order's pieces went back on the shelf when it was closed: never again (P3-NEW-8).
    if (full && updated.count === 1 && !isAfterShipping(order.status) && !isClosedOrder(order.status)) {
      const restored = await restockUnshippedOrderInTransaction(tx, order.id);
      if (restored.length > 0) {
        await tx.auditLog.create({
          data: {
            action: "refund.stock_restored",
            entityType: "Order",
            entityId: order.id,
            userId: actorUserId,
            changes: { refundId, restored } as unknown as Prisma.InputJsonValue,
          },
        });
      }
    }
    return full;
  }

  /** The approved return (received, inspected PASSED, approved) of this order, if any. */
  private async approvedReturnOf(client: Pick<Prisma.TransactionClient, "returnRequest">, orderId: string) {
    const rows = await client.returnRequest.findMany({
      // P2-A-003: a return whose refund is already CONFIRMED is spent; it can never authorize another one.
      where: { orderId, type: "RETURN", status: "APPROVED", refunds: { none: { status: RefundStatus.CONFIRMED } } },
      orderBy: { decidedAt: "desc" },
    });
    return rows.find((r) => authorizesRefund(r)) ?? null;
  }

  /**
   * Whether the Refund action can be used on this card order now, and if not why (the same codes
   * the refund request answers with). Phase 4C: shipped / delivered orders need an approved
   * return. null for orders that are not card payments (they are refunded by a status change).
   * The refund request checks all of this again; this is for the admin page.
   */
  async refundEligibility(orderId: string): Promise<RefundEligibility | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, paymentStatus: true, paymentMethod: true, paymobTransactionId: true },
    });
    if (!order || order.paymentMethod !== PaymentMethod.ONLINE) return null;
    const no = (code: RefundEligibility["code"], returnId: string | null = null): RefundEligibility => ({
      allowed: false,
      code,
      returnId,
    });
    if (order.status === OrderStatus.REFUNDED || order.paymentStatus === PaymentStatus.REFUNDED)
      return no("REFUND_ALREADY_REFUNDED");
    const active = await this.prisma.refund.findFirst({
      where: { orderId, status: { in: [RefundStatus.PENDING, RefundStatus.PROCESSING, RefundStatus.UNKNOWN] } },
      select: { status: true },
    });
    if (active) return no(active.status === RefundStatus.UNKNOWN ? "REFUND_OUTCOME_UNKNOWN" : "REFUND_IN_PROGRESS");
    if (order.paymentStatus !== PaymentStatus.PAID || !order.paymobTransactionId) return no("REFUND_NOT_ALLOWED");
    if (order.status === OrderStatus.PAID || isClosedOrder(order.status)) {
      return { allowed: true, code: null, returnId: null };
    }
    if (!isAfterShipping(order.status)) return no("REFUND_NOT_ALLOWED");
    const approved = await this.approvedReturnOf(this.prisma, orderId);
    return approved ? { allowed: true, code: null, returnId: approved.id } : no("REFUND_REQUIRES_APPROVED_RETURN");
  }

  /** Writes a refund journal entry for this attempt; never throws (a failed write is logged). */
  private refundJournal(orderId: string, refundId: string, amountCents: number, actorUserId?: string) {
    return (action: string, changes: Record<string, unknown> = {}) =>
      this.prisma.auditLog
        .create({
          data: {
            action,
            entityType: "Order",
            entityId: orderId,
            userId: actorUserId,
            changes: { amount_cents: amountCents, refundId, ...changes } as Prisma.InputJsonValue,
          },
        })
        .catch((error: unknown) =>
          this.logger.error(
            `Could not write ${action} for order ${orderId}`,
            error instanceof Error ? error.stack : String(error),
          ),
        );
  }

  /**
   * Records Paymob's acceptance of a refund. Returns null when this call committed the
   * confirmation; the refund's replay when another transaction had already confirmed it with the
   * same Paymob refund id (Phase 4B.2). Otherwise the attempt is left UNKNOWN for a person
   * (markRefundUnknown throws REFUND_OUTCOME_UNKNOWN).
   */
  private async recordAcceptedRefund(input: {
    order: Order;
    refundId: string;
    paymobRefundId: string | null;
    refundAmountCents: number;
    totalCents: number;
    actorUserId?: string;
    journal: (action: string, changes?: Record<string, unknown>) => Promise<unknown>;
  }): Promise<RefundReplayResult | null> {
    const { journal, ...confirmation } = input;
    try {
      await this.commitRefundConfirmation(confirmation);
      return null;
    } catch (error) {
      // Paymob accepted the refund but this transaction could not record it (e.g. a refund id
      // that is already stored for another refund, the outbox write failed, or another
      // confirmation of the same refund committed first). The money has moved: never release the
      // order. markRefundUnknown tells these cases apart from the refund's state.
      return this.markRefundUnknown(
        input.refundId,
        input.order.id,
        journal,
        `Paymob accepted the refund (id ${input.paymobRefundId ?? "none"}) but it could not be recorded: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`,
        { paymobRefundId: input.paymobRefundId },
      );
    }
  }

  /**
   * Records a refund Paymob accepted (Phase 4B.1). Lock order: the Order row first, then the
   * Refund row, as in the claim; the other order would deadlock with a concurrent claim (it holds
   * the order row and waits on the refund unique index) and PostgreSQL would abort one of them.
   * The refund changes only from PROCESSING/UNKNOWN (compare-and-set), so only one confirmation of
   * a refund can commit. order.status_changed and payment.refunded are written to the outbox in
   * the same transaction with `enqueue`, which throws: no confirmation without its events, and no
   * event without the confirmation. payment.refunded has a fixed id per refund, so the outbox
   * primary key refuses a second one, whichever path (automatic or manual) confirms it.
   */
  /**
   * F2 / NEW-6 (flag RETURN_AUTO_CLOSE_ON_REFUND, off by default): the refund made for an approved return is CONFIRMED, so the return is
   * finished: APPROVED -> CLOSED in the SAME transaction, journalled. A compare-and-set on the status makes it safe to repeat (a replay
   * or a second confirmation path finds the return already CLOSED and changes nothing). It never touches stock: the goods went back on the
   * shelf when the return was approved. A refund without a return, and a return in any other state, are left alone.
   */
  private async closeReturnForConfirmedRefund(
    tx: Prisma.TransactionClient,
    refundId: string,
    orderId: string,
    actorUserId?: string,
  ): Promise<void> {
    if (!returnAutoCloseOnRefundEnabled()) return;
    const refund = await tx.refund.findUnique({ where: { id: refundId }, select: { returnRequestId: true } });
    if (!refund?.returnRequestId) return;
    const closed = await tx.returnRequest.updateMany({
      where: { id: refund.returnRequestId, status: "APPROVED" },
      data: { status: "CLOSED" },
    });
    if (closed.count !== 1) return;
    await tx.auditLog.create({
      data: {
        action: "return.auto_closed",
        entityType: "Order",
        entityId: orderId,
        userId: actorUserId,
        changes: { returnId: refund.returnRequestId, refundId, reason: "refund_confirmed" },
      },
    });
  }

  private async commitRefundConfirmation(input: {
    order: Order;
    refundId: string;
    paymobRefundId: string | null;
    refundAmountCents: number;
    totalCents: number;
    actorUserId?: string;
  }): Promise<void> {
    const { order, refundId, paymobRefundId, refundAmountCents, actorUserId } = input;
    await this.prisma.$transaction(async (tx) => {
      // Only now is the order refunded: status and paymentStatus change together, and only when
      // the confirmed refunds cover the whole order (a partial refund leaves it as it is).
      const full = await this.applyConfirmedRefundToOrder(tx, order, refundId, refundAmountCents, actorUserId);
      const confirmed = await tx.refund.updateMany({
        where: { id: refundId, status: { in: [RefundStatus.PROCESSING, RefundStatus.UNKNOWN] } },
        data: { status: RefundStatus.CONFIRMED, paymobRefundId, completedAt: new Date(), failureReason: null },
      });
      if (confirmed.count !== 1) {
        // The row was resolved meanwhile: undo the order change; this attempt needs a person.
        throw new Error(`refund ${refundId} is no longer in progress`);
      }
      await tx.auditLog.create({
        data: {
          action: REFUND_JOURNAL.confirmed,
          entityType: "Order",
          entityId: order.id,
          userId: actorUserId,
          changes: { amount_cents: refundAmountCents, refundId, paymobRefundId },
        },
      });
      await this.closeReturnForConfirmedRefund(tx, refundId, order.id, actorUserId);

      if (!this.agentEvents) return;
      const refunded = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
      const ref = toOrderRef(refunded);
      if (full) {
        await this.agentEvents.enqueue(tx, "order.status_changed", {
          order: ref,
          from: toContractStatus(order.status, order.paymentMethod),
          to: ref.status,
          backend_from: order.status,
          backend_to: refunded.status,
          actor: "admin",
          reason: "refund",
        });
      }
      await this.agentEvents.enqueue(
        tx,
        "payment.refunded",
        {
          order: ref,
          refund_id: `paymob_refund_${String(paymobRefundId ?? order.paymobTransactionId)}`,
          amount_piasters: refundAmountCents,
          partial: !full,
          reason_code: "admin_refund",
          approved_by: "admin",
        },
        "paymob",
        paymentRefundedEventId(refundId),
      );
    });
  }

  private normalizeIdempotencyKey(key?: string): string {
    if (key === undefined) return `auto:${randomUUID()}`;
    const trimmed = String(key).trim();
    if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(trimmed) || trimmed.startsWith("legacy:") || trimmed.startsWith("auto:")) {
      throw new BadRequestException("Idempotency-Key must be 8-128 characters: letters, digits, _ . : -");
    }
    return `client:${trimmed}`;
  }

  /** Amount in piasters; integer piasters only, more than 0, and exactly the order total (F-01: no partial refunds). */
  private refundAmountToCents(amount: number | undefined, totalCents: number): number {
    if (amount === undefined || amount === null) return totalCents;
    if (typeof amount !== "number" || !Number.isFinite(amount)) {
      throw new BadRequestException("Refund amount must be a number");
    }
    const cents = Math.round(amount * 100);
    if (Math.abs(amount * 100 - cents) > 1e-6) {
      throw new BadRequestException("Refund amount can have at most 2 decimal places");
    }
    if (cents <= 0 || cents > totalCents) {
      throw new BadRequestException("Refund amount must be more than 0 and not more than the order total");
    }
    // F-01: partial refunds are not supported yet. The order has one refund (the active-refund unique index)
    // and a confirmed refund marks the whole order REFUNDED, so a partial amount would leave the books wrong
    // (money kept, order shown as fully refunded, no way to refund the rest). Only the full amount is
    // accepted, whether the caller left `amount` out or sent exactly the order total. Decided here, in the
    // one method every refund route uses, before any Refund row is written or Paymob is called.
    if (cents < totalCents) {
      throw new BadRequestException({
        message: "Partial refunds are not supported. Refund the full order amount, or leave the amount out.",
        code: REFUND_PARTIAL_NOT_SUPPORTED,
      });
    }
    return cents;
  }

  /** Result for a repeated request with a key that was already used. Never calls Paymob. */
  private refundReplay(refund: Prisma.RefundGetPayload<object>, orderId: string, amount?: number): RefundReplayResult {
    if (refund.orderId !== orderId || (amount !== undefined && Math.round(amount * 100) !== refund.amountCents)) {
      throw new ConflictException({
        message: "This Idempotency-Key was already used for a different refund",
        code: "REFUND_KEY_REUSED",
      });
    }
    switch (refund.status) {
      case RefundStatus.CONFIRMED:
        return {
          success: true,
          orderId: refund.orderId,
          refundId: refund.id,
          status: refund.status,
          refundedAmount: refund.amountCents / 100,
          replayed: true,
        };
      case RefundStatus.FAILED:
        throw new BadRequestException({
          message: "This refund attempt failed at Paymob; retry with a new Idempotency-Key",
          code: "REFUND_FAILED",
        });
      case RefundStatus.UNKNOWN:
        throw new ConflictException({
          message: "Could not confirm this refund with Paymob. Check the Paymob dashboard and resolve it.",
          code: "REFUND_OUTCOME_UNKNOWN",
        });
      default:
        throw new ConflictException({ message: "This refund is still being processed", code: "REFUND_IN_PROGRESS" });
    }
  }

  /**
   * The outcome of this attempt is not known (no answer, a Paymob server error, or Paymob accepted
   * it but recording failed): PROCESSING becomes UNKNOWN and the journal says why.
   *
   * Phase 4B.2: the state change is a compare-and-set, and its result decides the journal. If the
   * row is no longer PROCESSING because another transaction CONFIRMED it (with the Paymob refund id
   * this attempt received, or before any answer arrived), this attempt lost a race: the refund is
   * done and already journalled, so no "unconfirmed" entry is written and the caller gets the
   * refund's replay. Every other case (the row became UNKNOWN or FAILED, a different Paymob refund
   * id, the state cannot be read) is still journalled and reported as REFUND_OUTCOME_UNKNOWN.
   */
  private async markRefundUnknown(
    refundId: string,
    orderId: string,
    journal: (action: string, changes?: Record<string, unknown>) => Promise<unknown>,
    reason: string,
    accepted?: { paymobRefundId: string | null },
  ): Promise<RefundReplayResult> {
    const marked = await this.prisma.refund
      .updateMany({
        where: { id: refundId, status: RefundStatus.PROCESSING },
        data: { status: RefundStatus.UNKNOWN, failureReason: reason.slice(0, 500) },
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Could not mark refund ${refundId} UNKNOWN (reconcile will)`,
          error instanceof Error ? error.stack : String(error),
        );
        return null;
      });
    if (marked?.count === 0) {
      const current = await this.prisma.refund.findUnique({ where: { id: refundId } }).catch(() => null);
      const sameAnswer =
        !accepted || accepted.paymobRefundId === null || accepted.paymobRefundId === current?.paymobRefundId;
      if (current?.status === RefundStatus.CONFIRMED && sameAnswer) {
        this.logger.warn(
          `Refund ${refundId} of order ${orderId} was already confirmed by another transaction; this attempt changes nothing`,
        );
        return this.refundReplay(current, orderId);
      }
    }
    this.logger.error(
      `Refund outcome unknown for order ${orderId} (refund ${refundId}); the order stays as it is, verify in Paymob: ${reason}`,
    );
    await journal(REFUND_JOURNAL.unconfirmed, { error: reason.slice(0, 500) });
    throw new BadRequestException({
      message: "Could not confirm the refund with Paymob. Check the Paymob dashboard before trying again.",
      code: "REFUND_OUTCOME_UNKNOWN",
    });
  }

  /**
   * Crash recovery, run by reconcile. PENDING rows older than REFUND_STALE_PENDING_MS were never
   * sent to Paymob (PROCESSING is committed before the call), so they are FAILED; the order was
   * never changed and stays PAID. PROCESSING rows older than REFUND_STALE_PROCESSING_MS lost their
   * answer: UNKNOWN (the order stays PAID; an admin checks Paymob and resolves it).
   */
  /**
   * F-10. Crash recovery of refund attempts, in bounded rounds: each round reads up to REFUND_RECOVERY_BATCH stale rows of a
   * kind, and up to REFUND_RECOVERY_MAX_ROUNDS rounds run per call (so a backlog of any size is drained over a few calls and
   * a call never runs unbounded). Every row is moved by a compare-and-set on its current status, so a row that was already
   * handled (by another run, or by Paymob's answer arriving meanwhile) is skipped, never moved twice, and a row that failed to
   * move is not read again in this call. `failed` counts rows that could not be moved (the run continues with the rest);
   * `hasMore` says rows are still waiting after the last round.
   */
  async recoverStaleRefunds(now = new Date()) {
    let released = 0;
    let markedUnknown = 0;
    let failed = 0;
    let hasMore = false;

    const pendingBefore = new Date(now.getTime() - REFUND_STALE_PENDING_MS);
    const failedPending: string[] = [];
    for (let round = 0; round < REFUND_RECOVERY_MAX_ROUNDS; round++) {
      const stalePending = await this.prisma.refund.findMany({
        where: {
          status: RefundStatus.PENDING,
          createdAt: { lt: pendingBefore },
          ...(failedPending.length > 0 ? { id: { notIn: failedPending } } : {}),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: REFUND_RECOVERY_BATCH,
      });
      for (const r of stalePending) {
        try {
          const done = await this.prisma.$transaction(async (tx) => {
            const moved = await tx.refund.updateMany({
              where: { id: r.id, status: RefundStatus.PENDING },
              data: {
                status: RefundStatus.FAILED,
                failureReason: "never sent to Paymob (process stopped)",
                completedAt: now,
              },
            });
            if (moved.count !== 1) return false;
            await tx.auditLog.create({
              data: {
                action: REFUND_JOURNAL.released,
                entityType: "Order",
                entityId: r.orderId,
                changes: { amount_cents: r.amountCents, refundId: r.id, reason: "stale_pending" },
              },
            });
            return true;
          });
          if (done) released++;
        } catch (error: unknown) {
          failed++;
          failedPending.push(r.id);
          this.logger.error(
            `Could not recover stale PENDING refund ${r.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (stalePending.length < REFUND_RECOVERY_BATCH) break;
      if (round === REFUND_RECOVERY_MAX_ROUNDS - 1) hasMore = true;
    }

    const processingBefore = new Date(now.getTime() - REFUND_STALE_PROCESSING_MS);
    const failedProcessing: string[] = [];
    for (let round = 0; round < REFUND_RECOVERY_MAX_ROUNDS; round++) {
      const staleProcessing = await this.prisma.refund.findMany({
        where: {
          status: RefundStatus.PROCESSING,
          processingAt: { lt: processingBefore },
          ...(failedProcessing.length > 0 ? { id: { notIn: failedProcessing } } : {}),
        },
        orderBy: [{ processingAt: "asc" }, { id: "asc" }],
        take: REFUND_RECOVERY_BATCH,
      });
      for (const r of staleProcessing) {
        try {
          // ONE transaction: the compare-and-set of the status and its journal entry commit together or not at all (a status
          // can never change without its record, and a lost race writes nothing). The CAS also pins processingAt, so a recovery
          // that read an older attempt cannot touch a refund that has since been claimed again.
          const didMove = await this.prisma.$transaction(async (tx) => {
            const moved = await tx.refund.updateMany({
              where: { id: r.id, status: RefundStatus.PROCESSING, processingAt: r.processingAt },
              data: {
                status: RefundStatus.UNKNOWN,
                failureReason: "no answer recorded (process stopped during the Paymob call)",
              },
            });
            if (moved.count !== 1) return false;
            await tx.auditLog.create({
              data: {
                action: REFUND_JOURNAL.unconfirmed,
                entityType: "Order",
                entityId: r.orderId,
                changes: { amount_cents: r.amountCents, refundId: r.id, reason: "stale_processing" },
              },
            });
            return true;
          });
          if (didMove) markedUnknown++; // counted only after the commit
        } catch (error: unknown) {
          failed++;
          failedProcessing.push(r.id);
          this.logger.error(
            `Could not recover stale PROCESSING refund ${r.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (staleProcessing.length < REFUND_RECOVERY_BATCH) break;
      if (round === REFUND_RECOVERY_MAX_ROUNDS - 1) hasMore = true;
    }
    return { released, markedUnknown, failed, hasMore };
  }

  /**
   * An admin checked an UNKNOWN refund in the Paymob dashboard and records what it shows.
   *
   * CONFIRMED (money went back): needs the Paymob refund reference, a note and the explicit
   * statement that Paymob was checked. In ONE transaction (Order row locked first, as everywhere):
   * the order becomes REFUNDED (status + paymentStatus), the refund row moves UNKNOWN -> CONFIRMED
   * (compare-and-set), the journal gets the decision, and payment.refunded is written to the
   * outbox with a fixed id per refund. If any write fails, nothing is committed; a second
   * payment.refunded for the same refund is refused by the outbox primary key.
   *
   * FAILED (money did not go back): needs a note and the same statement; a Paymob refund reference
   * is refused (it is evidence that the refund happened). The order stays PAID and can be refunded
   * again (new attempt, new key). Rows backfilled from the Phase 2A journal belong to orders that
   * were set REFUNDED when claimed; FAILED puts those back to PAID.
   *
   * Repeating the same decision returns the stored result (no second write, no second event).
   */
  async resolveUnknownRefund(
    refundId: string,
    input: ResolveRefundInput,
    actorUserId?: string,
    orderId?: string,
  ): Promise<ResolveRefundResult> {
    const { outcome } = input;
    const note = (input.note ?? "").trim();
    const reference = (input.paymobReference ?? "").trim();
    if (input.confirmVerified !== true) {
      throw new BadRequestException({
        message: "Confirm that you checked this refund in the Paymob dashboard",
        code: "REFUND_RESOLUTION_UNVERIFIED",
      });
    }
    if (note.length < RESOLUTION_NOTE_MIN || note.length > RESOLUTION_NOTE_MAX) {
      throw new BadRequestException({
        message: `A note of ${RESOLUTION_NOTE_MIN}-${RESOLUTION_NOTE_MAX} characters is required`,
        code: "REFUND_RESOLUTION_NOTE_REQUIRED",
      });
    }
    if (outcome === "CONFIRMED" && !PAYMOB_REFERENCE_PATTERN.test(reference)) {
      throw new BadRequestException({
        message: "The Paymob refund reference is required to confirm a refund",
        code: "REFUND_RESOLUTION_REFERENCE_REQUIRED",
      });
    }
    if (outcome === "FAILED" && reference) {
      throw new BadRequestException({
        message: "A Paymob refund reference means the refund happened; resolve it as CONFIRMED",
        code: "REFUND_RESOLUTION_REFERENCE_CONFLICT",
      });
    }

    const refund = await this.prisma.refund.findUnique({ where: { id: refundId } });
    if (!refund || (orderId !== undefined && refund.orderId !== orderId)) {
      throw new NotFoundException({ message: "Refund not found", code: "REFUND_NOT_FOUND" });
    }
    const replay = this.resolutionReplay(refund, outcome, reference);
    if (replay) return replay;
    if (refund.status !== RefundStatus.UNKNOWN) {
      throw new ConflictException({
        message: `Only refunds with an unknown outcome can be resolved (this one is ${refund.status})`,
        code: "REFUND_NOT_RESOLVABLE",
      });
    }

    const resolvedAt = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        // Lock order as everywhere else: Order row first, then the Refund row.
        const before = await tx.order.findUniqueOrThrow({ where: { id: refund.orderId } });
        if (outcome === "CONFIRMED") {
          await this.applyConfirmedRefundToOrder(tx, before, refundId, refund.amountCents, actorUserId);
        } else {
          // Only a legacy claim (order set REFUNDED before Paymob answered) needs undoing.
          await tx.order.updateMany({
            where: { id: refund.orderId, status: OrderStatus.REFUNDED, paymentStatus: PaymentStatus.REFUNDED },
            data: { status: OrderStatus.PAID, paymentStatus: PaymentStatus.PAID },
          });
        }
        const moved = await tx.refund.updateMany({
          where: { id: refundId, status: RefundStatus.UNKNOWN },
          data:
            outcome === "CONFIRMED"
              ? {
                  status: RefundStatus.CONFIRMED,
                  paymobRefundId: reference,
                  completedAt: resolvedAt,
                  failureReason: null,
                }
              : {
                  status: RefundStatus.FAILED,
                  completedAt: resolvedAt,
                  failureReason: `Resolved by admin: not refunded. ${note}`.slice(0, 500),
                },
        });
        if (moved.count !== 1) {
          throw new ConflictException({
            message: "This refund was resolved by someone else meanwhile",
            code: "REFUND_NOT_RESOLVABLE",
          });
        }
        await tx.auditLog.create({
          data: {
            action: outcome === "CONFIRMED" ? REFUND_JOURNAL.confirmed : REFUND_JOURNAL.released,
            entityType: "Order",
            entityId: refund.orderId,
            userId: actorUserId,
            changes: {
              amount_cents: refund.amountCents,
              refundId,
              manual: true,
              outcome,
              resolvedBy: actorUserId ?? null,
              resolvedAt: resolvedAt.toISOString(),
              note,
              paymobReference: outcome === "CONFIRMED" ? reference : null,
              verifiedInPaymob: true,
            },
          },
        });
        if (outcome === "CONFIRMED")
          await this.closeReturnForConfirmedRefund(tx, refundId, refund.orderId, actorUserId);
        if (outcome === "CONFIRMED" && this.agentEvents) {
          // Durable and exactly once: written in this transaction (no savepoint that would drop
          // it), with a fixed id. A failure here rolls the confirmation back.
          const after = await tx.order.findUniqueOrThrow({ where: { id: refund.orderId } });
          const ref = toOrderRef(after);
          if (before.status !== after.status) {
            await this.agentEvents.enqueue(tx, "order.status_changed", {
              order: ref,
              from: toContractStatus(before.status, before.paymentMethod),
              to: ref.status,
              backend_from: before.status,
              backend_to: after.status,
              actor: "admin",
              reason: "refund",
            });
          }
          await this.agentEvents.enqueue(
            tx,
            "payment.refunded",
            {
              order: ref,
              refund_id: `paymob_refund_${reference}`,
              amount_piasters: refund.amountCents,
              partial: after.paymentStatus !== PaymentStatus.REFUNDED,
              reason_code: "admin_refund",
              approved_by: "admin",
            },
            "paymob",
            paymentRefundedEventId(refundId),
          );
        }
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        // Unique paymobRefundId (reference already used by another refund) or the outbox id
        // (payment.refunded already recorded): nothing was committed.
        const current = await this.prisma.refund.findUnique({ where: { id: refundId } });
        const again = current ? this.resolutionReplay(current, outcome, reference) : null;
        if (again) return again;
        throw new ConflictException({
          message: "This Paymob reference is already recorded for another refund, or the refund was already confirmed",
          code: "REFUND_REFERENCE_IN_USE",
        });
      }
      throw error;
    }
    if (outcome === "CONFIRMED") await this.agentEvents?.kick();
    return { refundId, orderId: refund.orderId, status: outcome, resolvedAt: resolvedAt.toISOString() };
  }

  /** The same decision sent again (double click, retry): return it, change nothing. */
  private resolutionReplay(
    refund: {
      id: string;
      orderId: string;
      status: RefundStatus;
      paymobRefundId: string | null;
      failureReason: string | null;
      completedAt: Date | null;
    },
    outcome: "CONFIRMED" | "FAILED",
    reference: string,
  ): ResolveRefundResult | null {
    const sameConfirm =
      outcome === "CONFIRMED" && refund.status === RefundStatus.CONFIRMED && refund.paymobRefundId === reference;
    const sameFail =
      outcome === "FAILED" &&
      refund.status === RefundStatus.FAILED &&
      (refund.failureReason ?? "").startsWith("Resolved by admin");
    if (!sameConfirm && !sameFail) return null;
    return {
      refundId: refund.id,
      orderId: refund.orderId,
      status: outcome,
      resolvedAt: refund.completedAt?.toISOString() ?? null,
      replayed: true,
    };
  }

  private async recordAuditWithDeduplication(orderId: string, action: string, changes?: unknown): Promise<void> {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const existing = await this.prisma.auditLog.findFirst({
      where: {
        entityType: "Order",
        entityId: orderId,
        action,
        createdAt: { gte: twentyFourHoursAgo },
      },
    });

    if (!existing) {
      if (this.auditLogService) {
        await this.auditLogService.record({
          action,
          entityType: "Order",
          entityId: orderId,
          changes,
        });
      } else {
        await this.prisma.auditLog.create({
          data: {
            action,
            entityType: "Order",
            entityId: orderId,
            changes: changes ? (JSON.parse(JSON.stringify(changes)) as any) : undefined,
          },
        });
      }
    }
  }

  /**
   * Reconciliation entry point (admin button and the internal job).
   *
   * Two independent phases, each run once per call:
   *  1. refund crash recovery (recoverStaleRefunds): purely local (PENDING > 5 min -> FAILED, PROCESSING > 10 min
   *     -> UNKNOWN), it needs neither the Paymob API key nor a working Paymob;
   *  2. the Paymob check of payments (reconcileWithPaymob).
   * A failure of one phase never stops the other, and is never hidden: a failed Paymob phase is rethrown with
   * the same status code and message as before (503 / 502 / the original error) after recovery ran, and its body
   * carries `phases`, `refundRecovery` and `unconfirmedRefunds`; a failed recovery is reported as
   * `phases.refundRecovery: "failed"` (and `refundRecovery: null`), with `complete: false`.
   */
  async reconcilePayments(daysBack = 2, audit = false, cursor?: string) {
    // The cursor is checked before the lease is taken: a malformed one is the caller's error, not a run.
    const explicitCursor = cursor !== undefined && cursor !== "" ? decodeReconcileCursor(cursor) : null;
    const handle = await this.acquireReconcileLease();
    const lost = new AbortController();
    try {
      // One checkpoint per SCOPE (the look-back window), never shared between windows: a short scan cannot erase the progress of
      // a longer one. An audit scan and a scan with an explicit cursor read and write no checkpoint.
      const scope = explicitCursor || audit ? null : `scan:${daysBack}`;
      const saved = scope ? await this.lease.loadCheckpoint(scope) : null;
      const run: ReconcileRun = {
        startCursor: explicitCursor ?? saved,
        resumed: !explicitCursor && saved !== null,
        scope,
        signal: lost.signal,
        renew: async () => {
          if (lost.signal.aborted || !(await this.lease.renew(handle, RECONCILE_LOCK_TTL_MS))) {
            lost.abort();
            throw new ReconcileLockLostException();
          }
        },
        checkpoint: async (c) => {
          if (!scope) {
            // nothing is stored, but the lease is still extended (and still fenced)
            if (lost.signal.aborted || !(await this.lease.renew(handle, RECONCILE_LOCK_TTL_MS))) {
              lost.abort();
              throw new ReconcileLockLostException();
            }
            return;
          }
          if (lost.signal.aborted || !(await this.lease.saveCheckpoint(handle, scope, c, RECONCILE_LOCK_TTL_MS))) {
            lost.abort();
            throw new ReconcileLockLostException();
          }
        },
        heartbeat: () => {
          const timer = setInterval(() => {
            this.lease.renew(handle, RECONCILE_LOCK_TTL_MS).then(
              (ok) => {
                if (!ok) lost.abort(); // taken over or expired: cut the in-flight lookups; the next fenced write refuses
              },
              () => {
                /* a failed renewal is retried by the next heartbeat or the next fenced write */
              },
            );
          }, RECONCILE_HEARTBEAT_MS);
          timer.unref?.();
          return () => clearInterval(timer);
        },
      };
      return await this.runReconciliation(daysBack, audit, run);
    } finally {
      await this.releaseReconcileLease(handle);
      // Best effort and OUTSIDE the lease: send what this run queued. A failure here loses nothing (the rows stay PENDING / become UNKNOWN).
      void this.notificationOutbox
        ?.dispatchDue()
        .catch((e: unknown) =>
          this.logger.warn(
            `Notification dispatch after reconciliation failed: ${e instanceof Error ? e.name : "error"}`,
          ),
        );
    }
  }

  /** The lease store. `prisma.reconciliationLeaseStore` is a seam for unit tests; production uses the PostgreSQL store (database clock). */
  private _lease?: ReconcileLeaseStore;
  private get lease(): ReconcileLeaseStore {
    const injected = (this.prisma as unknown as { reconciliationLeaseStore?: ReconcileLeaseStore })
      .reconciliationLeaseStore;
    return injected ?? (this._lease ??= new PrismaReconcileLeaseStore(this.prisma));
  }

  /**
   * F-09. One reconciliation at a time, across every caller and instance: a lease row taken with a compare-and-set that uses the
   * DATABASE clock, with a fencing generation (reconcile-lease.ts). A held lease answers 409 RECONCILE_ALREADY_RUNNING without doing
   * anything. The lease expires by itself after RECONCILE_LOCK_TTL_MS, so a crash never leaves it stuck. If the lease store cannot be
   * used the run is refused (503), never started without the lock.
   */
  private async acquireReconcileLease(): Promise<LeaseHandle> {
    let handle: LeaseHandle | null;
    try {
      handle = await this.lease.acquire(randomUUID(), RECONCILE_LOCK_TTL_MS);
    } catch (error: unknown) {
      this.logger.error(`Reconciliation lock unavailable: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException({
        message: "Reconciliation cannot start: its lock could not be taken",
        code: RECONCILE_LOCK_UNAVAILABLE,
      });
    }
    if (!handle) {
      throw new ConflictException({
        message: "A reconciliation is already running. Try again in a minute.",
        code: RECONCILE_ALREADY_RUNNING,
      });
    }
    return handle;
  }

  private async releaseReconcileLease(handle: LeaseHandle): Promise<void> {
    try {
      await this.lease.release(handle); // conditional on (token, generation): never frees a lease another run now holds
    } catch (error: unknown) {
      // Not fatal: the lease expires by itself within RECONCILE_LOCK_TTL_MS.
      this.logger.error(
        `Could not release the reconciliation lock: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async runReconciliation(daysBack: number, audit: boolean, run: ReconcileRun) {
    let refundRecovery: Awaited<ReturnType<PaymobService["recoverStaleRefunds"]>> | null = null;
    let refundRecoveryOk = true;
    try {
      refundRecovery = await this.recoverStaleRefunds();
    } catch (error: unknown) {
      refundRecoveryOk = false;
      this.logger.error("Could not recover stale refunds", error instanceof Error ? error.stack : String(error));
    }

    let paymobResult: Awaited<ReturnType<PaymobService["reconcileWithPaymob"]>> | null = null;
    let paymobFailure: unknown = null;
    try {
      paymobResult = await this.reconcileWithPaymob(daysBack, audit, run);
    } catch (error: unknown) {
      // Losing the lock is not a Paymob outcome: stop here, say exactly that, add no Paymob phase to it.
      if (error instanceof ReconcileLockLostException) throw error;
      paymobFailure = error;
      this.logger.error(
        `Paymob reconciliation failed (refund recovery ${refundRecoveryOk ? "ran" : "also failed"}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // null (not []) when the journal could not be read, so a failure is never read as "none".
    const unconfirmedRefunds = await this.findUnconfirmedRefunds().catch((error: unknown) => {
      this.logger.error("Could not list unconfirmed refunds", error instanceof Error ? error.stack : String(error));
      return null;
    });

    const paymobPhase: "ok" | "failed" | "not_configured" = paymobFailure
      ? paymobFailure instanceof ServiceUnavailableException
        ? "not_configured"
        : "failed"
      : "ok";
    const phases = { paymob: paymobPhase, refundRecovery: refundRecoveryOk ? ("ok" as const) : ("failed" as const) };
    const complete =
      paymobPhase === "ok" &&
      refundRecoveryOk &&
      paymobResult?.scan.hasMore !== true &&
      // lookups that could not be completed, and records whose Paymob transaction id is unusable, are NOT verified: never "complete"
      (paymobResult?.deferredChecks ?? 0) === 0 &&
      (paymobResult?.invalidRecords ?? 0) === 0 &&
      (paymobResult?.localRepairFailures ?? 0) === 0 && // a repair that failed locally leaves the order unfixed
      refundRecovery?.hasMore !== true &&
      (refundRecovery?.failed ?? 0) === 0;

    if (paymobFailure) {
      throw this.withReconcileDetails(paymobFailure, { phases, complete, refundRecovery, unconfirmedRefunds });
    }
    return { ...paymobResult!, refundRecovery, unconfirmedRefunds, phases, complete };
  }

  /** Same exception class, status and message as the Paymob phase threw, with the other phase's result added. */
  private withReconcileDetails(error: unknown, details: Record<string, unknown>): unknown {
    if (!(error instanceof HttpException)) return error;
    const status = error.getStatus();
    const original = error.getResponse();
    const message =
      typeof original === "string" ? original : ((original as { message?: unknown }).message ?? error.message);
    const code =
      typeof original === "object" && original !== null && typeof (original as { code?: unknown }).code === "string"
        ? (original as { code: string }).code
        : undefined;
    if (code) details = { code, ...details };
    // The details also travel on the exception itself (not in its response) so the global HttpExceptionFilter,
    // which never copies a response body, can send the validated fields to the dashboard on 502 / 503.
    if (status === 503) {
      return attachReconcileDetails(
        new ServiceUnavailableException({ statusCode: 503, error: "Service Unavailable", message, ...details }),
        details,
      );
    }
    if (status === 502) {
      return attachReconcileDetails(
        new BadGatewayException({ statusCode: 502, error: "Bad Gateway", message, ...details }),
        details,
      );
    }
    return new HttpException({ statusCode: status, message, ...details }, status);
  }

  /** The Paymob half of reconciliation: read-only GETs, local repairs only when Paymob confirms a payment. */
  private async reconcileWithPaymob(daysBack: number, audit: boolean, run: ReconcileRun) {
    const apiKey = this.getApiKey();
    if (!apiKey || apiKey.trim() === "") {
      throw new ServiceUnavailableException("Paymob API key is not configured");
    }

    const sinceDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

    const where: Prisma.OrderWhereInput = {
      createdAt: { gte: sinceDate },
      paymentMethod: { not: PaymentMethod.COD },
      OR: [{ paymobTransactionId: { not: null } }, { paymobIntentionId: { not: null } }],
    };

    if (!audit) {
      where.status = {
        in: [OrderStatus.PENDING, OrderStatus.CANCELLED, OrderStatus.EXPIRED],
      };
      where.paymentStatus = {
        notIn: [PaymentStatus.PAID, PaymentStatus.REFUNDED],
      };
    }

    let checkedCount = 0;
    let repairedCount = 0;
    let manualReviewCount = 0;
    let mismatchesCount = 0;
    let unlinkedIntentions = 0;
    let failedChecks = 0;
    let attemptedPaymobCalls = 0;

    const mismatches: Array<{
      orderId: string;
      orderNumber: string;
      dbStatus: OrderStatus;
      dbPaymentStatus: PaymentStatus;
      paymobStatus: PaymentStatus;
      paymobTransactionId?: string;
      details: string;
    }> = [];

    let invalidRecords = 0;
    let providerRejected = 0; // Paymob answered "not found" / "rejected the reference": a case for a person, never a network failure
    // RIV-REV-054: repairs that were attempted but failed locally (database error): the order is NOT fixed, so the run is never "complete".
    let localRepairFailures = 0;
    let deferredChecks = 0; // lookups that could not be completed (timeout, 5xx, network): checked again in the next cycle
    let pagesProcessed = 0;
    let scanned = 0;
    let hasMore = false;
    let stoppedReason: "page_limit" | "time_budget" | "rate_limited" | null = null;
    let authFailed = false;
    let rateLimited = false;
    let transientTotal = 0;
    let attemptsTotal = 0;
    let consecutiveTransient = 0;
    let cursor: ReconcileCursor | null = run.startCursor;
    const startedAt = Date.now();

    // How one lookup that did not give a usable answer is accounted. Nothing here moves money, and nothing here is "success".
    const noteLookupFailure = async (
      order: { id: string; orderNumber: string; status: OrderStatus; paymentStatus: PaymentStatus },
      txId: string,
      outcome: Exclude<PaymobLookup, { kind: "ok" }>,
    ) => {
      if (outcome.kind === "not_found" || outcome.kind === "rejected") {
        // Paymob has no such transaction / refuses the reference. One broken record must not stop the others.
        providerRejected++;
        manualReviewCount++;
        await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_needs_manual_review", {
          reason: outcome.kind === "not_found" ? "paymob_transaction_not_found" : "paymob_rejected_reference",
          httpStatus: outcome.status,
          paymobTransactionId: txId,
          dbStatus: order.status,
          dbPaymentStatus: order.paymentStatus,
        });
        return;
      }
      if (outcome.kind === "auth") {
        authFailed = true;
        return;
      }
      if (outcome.kind === "rate_limited") {
        rateLimited = true;
        deferredChecks++;
        return;
      }
      if (outcome.kind === "aborted") return; // the lease was lost: the next fenced write stops the run
      // timeout, network error, 5xx, unreadable body
      failedChecks++;
      deferredChecks++;
      this.logger.warn(
        `Paymob lookup for order ${order.id} could not be completed (${outcome.kind}${outcome.status ? ` ${outcome.status}` : ""}); it is deferred`,
      );
    };

    // F-03: the candidates are read in pages by a stable keyset cursor (createdAt, id), oldest first, and worked through in
    // batches. The lease is renewed and the checkpoint saved after EVERY batch (one fenced statement), so progress is never lost
    // and a worker that lost the lease writes nothing more. The cursor only moves past a batch whose lookups were all answered or
    // explicitly deferred (and then the run says so and is not "complete"); it never moves past a batch that stopped on an
    // authentication failure or a rate limit.
    outer: for (;;) {
      await run.renew();
      const pageWhere: Prisma.OrderWhereInput = cursor
        ? {
            AND: [
              where,
              { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] },
            ],
          }
        : where;
      const orders = await this.prisma.order.findMany({
        where: pageWhere,
        take: RECONCILE_PAGE_SIZE,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
          items: {
            include: {
              productVariant: true,
            },
          },
        },
      });
      if (orders.length === 0) {
        cursor = null;
        await run.checkpoint(null);
        break;
      }

      for (let i = 0; i < orders.length; i += RECONCILE_BATCH_SIZE) {
        // No new batch unless a whole batch (plus its checkpoint) still fits in the run budget.
        if (Date.now() - startedAt > RECONCILE_RUN_BUDGET_MS - RECONCILE_BATCH_RESERVE_MS) {
          hasMore = true;
          stoppedReason = "time_budget";
          break outer;
        }
        await run.renew();
        const batch = orders.slice(i, i + RECONCILE_BATCH_SIZE);
        const txBatch: typeof orders = [];
        for (const order of batch) {
          // P2b-S1-002: the confirmation message was lost, so no transaction id is stored; but the
          // trusted Paymob order id is. Ask Paymob for that order's transaction; if it answers, the
          // order continues through the normal verified path below (reference, amount, currency).
          if (!order.paymobTransactionId && order.paymobOrderId && order.paymobIntentionId) {
            attemptedPaymobCalls++;
            const found = await this.lookupTransactionByPaymobOrder(order.paymobOrderId, apiKey, run.signal);
            if (found.kind === "ok") {
              const foundId = (found.data as { id?: unknown } | null)?.id;
              if (
                (typeof foundId === "number" || typeof foundId === "string") &&
                RECONCILE_TRANSACTION_ID.test(String(foundId))
              ) {
                order.paymobTransactionId = String(foundId);
              }
            } else if (found.kind === "auth") {
              authFailed = true;
            } else if (found.kind === "rate_limited") {
              rateLimited = true;
              deferredChecks++;
            } else if (found.kind === "transient" || found.kind === "bad_body") {
              failedChecks++;
              deferredChecks++;
            }
            // not_found / rejected: Paymob has no payment for this order (yet): stays "unlinked" below.
          }
          if (!order.paymobTransactionId && order.paymobIntentionId) {
            unlinkedIntentions++;
            await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_unlinked_intention", {
              paymobIntentionId: order.paymobIntentionId,
              dbStatus: order.status,
              dbPaymentStatus: order.paymentStatus,
            });
          } else if (order.paymobTransactionId) {
            txBatch.push(order);
          }
        }
        const attemptedBefore = attemptedPaymobCalls;
        const failedBefore = failedChecks;
        const checkedBefore = checkedCount;
        const rejectedBefore = providerRejected;

        const stopHeartbeat = run.heartbeat();
        const batchWork = Promise.all(
          txBatch.map(async (order) => {
            const txId = order.paymobTransactionId!;
            // A stored id that cannot be a Paymob transaction id is never put in a URL: it is a data problem for a person.
            if (!RECONCILE_TRANSACTION_ID.test(txId)) {
              invalidRecords++;
              manualReviewCount++;
              await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_needs_manual_review", {
                reason: "invalid_paymob_transaction_id",
                dbStatus: order.status,
                dbPaymentStatus: order.paymentStatus,
              });
              return;
            }
            attemptedPaymobCalls++;

            const looked = await this.lookupPaymobTransaction(txId, apiKey, run.signal);
            if (looked.kind !== "ok") {
              await noteLookupFailure(order, txId, looked);
              return;
            }
            // About to act on what Paymob said: the lease must still be ours (fenced renewal; throws when lost).
            await run.renew();
            const txData = looked.data as {
              success?: boolean;
              pending?: boolean;
              is_voided?: boolean;
              is_refunded?: boolean;
              amount_cents?: number | string;
              currency?: string;
            };

            checkedCount++;

            // 1. Transaction-to-order binding check
            const txRef =
              (txData as any).special_reference ||
              (txData as any).merchant_order_id ||
              (typeof (txData as any).order === "object" && (txData as any).order !== null
                ? String((txData as any).order.merchant_order_id || "")
                : String((txData as any).order || ""));

            if (!txRef || (txRef !== order.id && txRef !== order.orderNumber)) {
              mismatchesCount++;
              manualReviewCount++;
              mismatches.push({
                orderId: order.id,
                orderNumber: order.orderNumber,
                dbStatus: order.status,
                dbPaymentStatus: order.paymentStatus,
                paymobStatus: PaymentStatus.PAID,
                paymobTransactionId: txId,
                details: `Order ${order.orderNumber} (id: ${order.id}) has Paymob transaction ${txId} with non-matching reference '${txRef || "null"}'`,
              });
              await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_needs_manual_review", {
                reason: "transaction_order_reference_mismatch",
                expectedOrderId: order.id,
                expectedOrderNumber: order.orderNumber,
                paymobReference: txRef,
                paymobTransactionId: txId,
              });
              return;
            }

            // 2. Strict Amount & Currency Validation
            const isAmountValid =
              txData.amount_cents !== undefined &&
              txData.amount_cents !== null &&
              Number.isFinite(Number(txData.amount_cents)) &&
              Number.isInteger(Number(txData.amount_cents));

            const isCurrencyValid = typeof txData.currency === "string" && txData.currency.trim().length > 0;

            if (!isAmountValid || !isCurrencyValid) {
              mismatchesCount++;
              manualReviewCount++;
              const details = `Order ${order.orderNumber} Paymob transaction ${txId} has missing or invalid amount_cents (${txData.amount_cents}) or currency (${txData.currency})`;
              mismatches.push({
                orderId: order.id,
                orderNumber: order.orderNumber,
                dbStatus: order.status,
                dbPaymentStatus: order.paymentStatus,
                paymobStatus: PaymentStatus.PENDING,
                paymobTransactionId: txId,
                details,
              });
              await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_needs_manual_review", {
                reason: "missing_or_invalid_paymob_amount_or_currency",
                amount_cents: txData.amount_cents,
                currency: txData.currency,
                paymobTransactionId: txId,
              });
              return;
            }

            const paymobAmountPiasters = Number(txData.amount_cents);
            const orderAmountPiasters = Math.round(new Decimal(order.totalAmount).toNumber() * 100);

            const isAmountMatch = paymobAmountPiasters === orderAmountPiasters;
            const isCurrencyMatch = (txData.currency as string).trim().toUpperCase() === "EGP";

            // RIV-REV-033: the SAME classification the webhook uses (paymob-classification.ts), so a callback and a
            // reconciliation can never reach different verdicts about one transaction.
            const verdict = classifyPaymobTransaction(txData);
            const isSuccess = verdict === "success";
            const isRefunded = paymobFlag(txData.is_refunded);
            if (verdict === "not_a_payment" && !isRefunded) {
              // A void or a child transaction (capture / refund leg) is never a payment of the order.
              this.logger.warn(
                `Reconciliation: Paymob transaction ${txId} is a void or child transaction; not treated as a payment of order ${order.orderNumber}`,
              );
              return;
            }

            if (isSuccess && isAmountMatch && isCurrencyMatch) {
              if (order.status === OrderStatus.PENDING) {
                let wasRepaired = false;
                try {
                  await this.prisma.$transaction(async (tx) => {
                    await tx.processedPaymobEvent.create({
                      data: {
                        paymobTransactionId: txId,
                        eventType: "RECONCILIATION_AUTO_REPAIR",
                        orderId: order.id,
                      },
                    });

                    await this.ordersService.markPaidInTransaction(tx, order.id);

                    await tx.order.update({
                      where: { id: order.id },
                      data: { paymobTransactionId: txId },
                    });

                    await this.emitPaymentEvent(tx, order.id, "payment.succeeded", txId, txData);
                    // The customer message is queued in the SAME transaction as the repair: it exists if and only if the repair
                    // committed, it cannot be lost by a crash after the commit, and the worker (not this request) sends it.
                    await NotificationOutboxService.enqueueInTx(tx as never, order.id);

                    wasRepaired = true;
                  });
                } catch (error) {
                  if (isPrismaErrorCode(error, "P2002")) {
                    // Already processed
                    return;
                  } else {
                    localRepairFailures++;
                    this.logger.error(
                      `Failed to auto-repair PENDING order ${order.id}`,
                      error instanceof Error ? error.stack : String(error),
                    );
                    return;
                  }
                }

                if (wasRepaired) {
                  repairedCount++;

                  await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_auto_repair", {
                    paymobTransactionId: txId,
                    previousStatus: OrderStatus.PENDING,
                    amountPiasters: orderAmountPiasters,
                  });
                }
              } else if (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.EXPIRED) {
                let wasRepaired = false;
                let couponLimitExceeded = false;

                try {
                  await this.prisma.$transaction(async (tx) => {
                    // a. Conditional update on order status
                    const updatedOrder = await tx.order.updateMany({
                      where: {
                        id: order.id,
                        status: { in: [OrderStatus.CANCELLED, OrderStatus.EXPIRED] },
                        paymentStatus: { not: PaymentStatus.PAID },
                      },
                      data: {
                        status: OrderStatus.PAID,
                        paymentStatus: PaymentStatus.PAID,
                        paymobTransactionId: txId,
                        reservationExpiresAt: null,
                      },
                    });

                    if (updatedOrder.count !== 1) {
                      return;
                    }

                    // b. Re-reserve stock atomically for each item
                    for (const item of order.items) {
                      const variantUpdate = await tx.productVariant.updateMany({
                        where: {
                          id: item.productVariantId,
                          isAvailable: true,
                          stock: { gte: item.quantity },
                        },
                        data: {
                          stock: { decrement: item.quantity },
                        },
                      });

                      if (variantUpdate.count !== 1) {
                        throw new Error(`INSUFFICIENT_STOCK_VARIANT_${item.productVariantId}`);
                      }
                    }

                    // c. Re-count coupon if order used a coupon
                    if (order.couponId) {
                      const coupon = await tx.coupon.findUnique({
                        where: { id: order.couponId },
                      });

                      if (coupon) {
                        if (coupon.usageLimit !== null && coupon.usageLimit !== undefined) {
                          const updatedCoupon = await tx.coupon.updateMany({
                            where: {
                              id: coupon.id,
                              usageCount: { lt: coupon.usageLimit },
                            },
                            data: { usageCount: { increment: 1 } },
                          });

                          if (updatedCoupon.count !== 1) {
                            couponLimitExceeded = true;
                          }
                        } else {
                          await tx.coupon.update({
                            where: { id: coupon.id },
                            data: { usageCount: { increment: 1 } },
                          });
                        }
                      }
                    }

                    // d. Create ProcessedPaymobEvent
                    await tx.processedPaymobEvent.create({
                      data: {
                        paymobTransactionId: txId,
                        eventType: "RECONCILIATION_AUTO_REPAIR",
                        orderId: order.id,
                      },
                    });

                    if (this.agentEvents) {
                      const repaired = await tx.order.findUnique({
                        where: { id: order.id },
                      });
                      if (repaired) {
                        const ref = toOrderRef(repaired);
                        await this.agentEvents.enqueueInTx(tx, "order.status_changed", {
                          order: ref,
                          from: "CANCELLED",
                          to: ref.status,
                          backend_from: order.status,
                          backend_to: repaired.status,
                          actor: "system",
                          reason: "payment_reconciliation",
                        });
                      }
                      await this.emitPaymentEvent(tx, order.id, "payment.succeeded", txId, txData);
                    }
                    await NotificationOutboxService.enqueueInTx(tx as never, order.id); // same transaction as the repair (see above)

                    wasRepaired = true;
                  });
                } catch (error) {
                  if (isPrismaErrorCode(error, "P2002")) {
                    return;
                  }

                  if (error instanceof Error && error.message.startsWith("INSUFFICIENT_STOCK_VARIANT_")) {
                    manualReviewCount++;
                    mismatchesCount++;
                    mismatches.push({
                      orderId: order.id,
                      orderNumber: order.orderNumber,
                      dbStatus: order.status,
                      dbPaymentStatus: order.paymentStatus,
                      paymobStatus: PaymentStatus.PAID,
                      paymobTransactionId: txId,
                      details: `Order ${order.orderNumber} is ${order.status} in DB and Paymob payment succeeded, but inventory is insufficient to re-reserve stock.`,
                    });

                    await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_needs_manual_review", {
                      reason: "insufficient_stock_to_re_reserve",
                      dbStatus: order.status,
                      dbPaymentStatus: order.paymentStatus,
                      paymobTransactionId: txId,
                    });
                    return;
                  }

                  localRepairFailures++;
                  this.logger.error(
                    `Failed to auto-repair ${order.status} order ${order.id}`,
                    error instanceof Error ? error.stack : String(error),
                  );
                  return;
                }

                if (wasRepaired) {
                  repairedCount++;

                  await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_auto_repair", {
                    paymobTransactionId: txId,
                    previousStatus: order.status,
                    amountPiasters: orderAmountPiasters,
                  });

                  if (couponLimitExceeded) {
                    await this.recordAuditWithDeduplication(order.id, "payment.reconciliation_coupon_over_limit", {
                      couponId: order.couponId,
                      paymobTransactionId: txId,
                    });
                  }
                }
              }
            } else {
              // Mismatch or manual review required
              let expectedPaymentStatus: PaymentStatus = PaymentStatus.PENDING;
              // F2 / NEW-5 (flag off by default): a refunded transaction is judged by the AMOUNT Paymob says was refunded against the
              // confirmed refunds recorded here, so a partial refund that is on both sides is no longer reported as a mismatch.
              let refundCheck: ReturnType<typeof classifyRefundReconciliation> | null = null;
              if (partialRefundReconcileEnabled() && isRefunded) {
                const rawRefunded = (txData as { refunded_amount_cents?: unknown }).refunded_amount_cents;
                const refunded =
                  rawRefunded === undefined || rawRefunded === null || rawRefunded === "" ? null : Number(rawRefunded);
                refundCheck = classifyRefundReconciliation({
                  paidCents: paymobAmountPiasters,
                  paymobIsRefunded: true,
                  paymobRefundedCents: refunded,
                  recordedConfirmedCents: await this.confirmedRefundedCents(this.prisma, order.id),
                });
                expectedPaymentStatus =
                  refundCheck.expectedPaymentStatus === "REFUNDED" ? PaymentStatus.REFUNDED : PaymentStatus.PAID;
              } else if (isRefunded) {
                expectedPaymentStatus = PaymentStatus.REFUNDED;
              } else if (isSuccess) {
                expectedPaymentStatus = PaymentStatus.PAID;
              } else if (verdict === "failed") {
                expectedPaymentStatus = PaymentStatus.FAILED;
              }

              const isMismatch =
                order.paymentStatus !== expectedPaymentStatus ||
                (refundCheck?.needsReview ?? false) ||
                (!isAmountMatch && isSuccess) ||
                (!isCurrencyMatch && isSuccess);

              if (isMismatch) {
                mismatchesCount++;
                manualReviewCount++;

                let details = `Order ${order.orderNumber} is ${order.status}/${order.paymentStatus} in DB but Paymob transaction ${txId} indicates ${expectedPaymentStatus}`;
                if (!isAmountMatch && isSuccess) {
                  details += ` (Amount mismatch: DB=${orderAmountPiasters} piasters, Paymob=${paymobAmountPiasters} piasters)`;
                }
                if (!isCurrencyMatch && isSuccess) {
                  details += ` (Currency mismatch: Paymob=${txData.currency})`;
                }
                if (refundCheck && refundCheck.verdict !== "consistent") details += ` (${refundCheck.details})`;

                mismatches.push({
                  orderId: order.id,
                  orderNumber: order.orderNumber,
                  dbStatus: order.status,
                  dbPaymentStatus: order.paymentStatus,
                  paymobStatus: expectedPaymentStatus,
                  paymobTransactionId: txId,
                  details,
                });

                const auditAction =
                  !isAmountMatch || !isCurrencyMatch || (refundCheck?.needsReview ?? false)
                    ? "payment.reconciliation_needs_manual_review"
                    : "payment.reconciliation_mismatch";

                await this.recordAuditWithDeduplication(order.id, auditAction, {
                  dbStatus: order.status,
                  dbPaymentStatus: order.paymentStatus,
                  paymobStatus: expectedPaymentStatus,
                  paymobTransactionId: txId,
                  paymobAmountPiasters,
                  orderAmountPiasters,
                  currency: txData.currency,
                });
              }
            }
          }),
        );
        try {
          await batchWork;
        } finally {
          stopHeartbeat();
        }

        // ---- provider health (never a raw ratio on a small page) ----
        const attemptedNow = attemptedPaymobCalls - attemptedBefore;
        const transientNow = failedChecks - failedBefore;
        const answeredNow = checkedCount - checkedBefore + (providerRejected - rejectedBefore);
        attemptsTotal += attemptedNow;
        transientTotal += transientNow;
        if (answeredNow === 0 && transientNow > 0) consecutiveTransient += transientNow;
        else if (answeredNow > 0) consecutiveTransient = 0;

        if (authFailed) {
          // Fail closed: wrong / revoked credentials. Nothing from this batch is recorded as scanned.
          throw new BadGatewayException({
            message: "Paymob rejected the API credentials; reconciliation stopped",
            code: PAYMOB_AUTH_FAILED,
          });
        }
        if (rateLimited) {
          // Paymob asks us to slow down: stop now, keep the checkpoint where it was (this batch is re-read next run).
          hasMore = true;
          stoppedReason = "rate_limited";
          break outer;
        }
        if (
          consecutiveTransient >= RECONCILE_BREAKER_CONSECUTIVE ||
          (attemptsTotal >= RECONCILE_BREAKER_MIN_SAMPLE && transientTotal / attemptsTotal >= RECONCILE_BREAKER_RATIO)
        ) {
          throw new BadGatewayException(
            `Paymob reconciliation failed: ${transientTotal} out of ${attemptsTotal} provider calls failed`,
          );
        }

        const lastInBatch = batch[batch.length - 1];
        cursor = { createdAt: lastInBatch.createdAt, id: lastInBatch.id };
        scanned += batch.length;
        await run.checkpoint(cursor); // fenced: throws if the lease was lost, so progress is never recorded by a replaced worker
      }

      pagesProcessed++;
      if (orders.length < RECONCILE_PAGE_SIZE) {
        cursor = null;
        await run.checkpoint(null);
        break;
      }
      if (pagesProcessed >= RECONCILE_MAX_PAGES) {
        hasMore = true;
        stoppedReason = "page_limit";
        break;
      }
    }

    return {
      checkedCount,
      repairedCount,
      manualReviewCount,
      mismatchesCount,
      unlinkedIntentions,
      failedChecks,
      invalidRecords,
      providerRejected,
      deferredChecks,
      localRepairFailures,
      mismatches,
      scan: {
        pages: pagesProcessed,
        scanned,
        hasMore,
        nextCursor: hasMore && cursor ? encodeReconcileCursor(cursor) : null,
        resumed: run.resumed,
        stoppedReason,
      },
    };
  }

  /**
   * One read-only lookup of a Paymob transaction, classified so the caller can tell a broken RECORD (404 / rejected reference) from a
   * broken PROVIDER (timeout, network, 5xx) from a broken CREDENTIAL (401 / 403) and from a request to slow down (429).
   */
  /** The same answer classes as lookupPaymobTransaction, for any Paymob HTTP response. */
  private async classifyLookupResponse(response: Response): Promise<PaymobLookup> {
    const status = response.status;
    if (!response.ok) {
      if (status === 404 || status === 410) return { kind: "not_found", status };
      if (status === 401 || status === 403) return { kind: "auth", status };
      if (status === 429) return { kind: "rate_limited", status };
      if (status === 408 || status >= 500) return { kind: "transient", status };
      return { kind: "rejected", status };
    }
    try {
      return { kind: "ok", data: await response.json() };
    } catch {
      return { kind: "bad_body", status };
    }
  }

  /**
   * P2b-S1-002. The transaction Paymob holds for one of OUR orders, found by the trusted Paymob order
   * id stored at checkout (Order.paymobOrderId). Read-only; the answer is checked like any other
   * (reference, amount, currency, success) before it is acted on.
   */
  private async lookupTransactionByPaymobOrder(
    paymobOrderId: string,
    apiKey: string,
    runSignal?: AbortSignal,
  ): Promise<PaymobLookup> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(paymobOrderId)) return { kind: "rejected" };
    const timeout = AbortSignal.timeout(PAYMOB_RECONCILE_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch("https://accept.paymob.com/api/ecommerce/orders/transaction_inquiry", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: paymobOrderId }),
        signal: runSignal ? AbortSignal.any([timeout, runSignal]) : timeout,
      });
      return await this.classifyLookupResponse(response);
    } catch (error) {
      if (runSignal?.aborted) return { kind: "aborted" };
      this.logger.warn(`Paymob order inquiry failed: ${error instanceof Error ? error.name : "error"}`);
      return { kind: "transient" };
    }
  }

  /**
   * P2b-S1-002 manual path (permission orders.refund, checked by the route). Settles ONE card order
   * whose payment confirmation was lost. Paymob is asked (by transaction id when staff give one,
   * otherwise by the order's Paymob order id) and the answer must be a successful payment of exactly
   * this order: same Paymob order id, reference, amount, currency and integration. Then a pending
   * order is marked paid; an order that was already cancelled / expired only gets the transaction id
   * recorded (and an audit entry) so it can be refunded through the normal refund action.
   */
  async settleCardPayment(orderId: string, options: { actorUserId?: string; paymobTransactionId?: string } = {}) {
    if (!this.isCardPaymentsEnabled()) {
      throw new ServiceUnavailableException({
        message: "Card payments are not available right now",
        code: "PAYMOB_CARD_PAYMENTS_DISABLED",
      });
    }
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException("Order not found");
    if (order.paymentMethod !== PaymentMethod.ONLINE) {
      throw new BadRequestException("Only card orders can be settled this way");
    }
    if (
      order.paymentStatus === PaymentStatus.PAID ||
      order.paymentStatus === PaymentStatus.REFUNDED ||
      order.paymobTransactionId
    ) {
      throw new ConflictException({ message: "This order already has its payment recorded", code: "ALREADY_SETTLED" });
    }
    if (!order.paymobOrderId) {
      throw new BadRequestException({
        message: "This order has no trusted Paymob order id; check the payment in the Paymob dashboard",
        code: "PAYMOB_SESSION_NOT_ASSOCIATED",
      });
    }
    const apiKey = this.getApiKey();
    if (!apiKey.trim()) throw new ServiceUnavailableException("Paymob API key is not configured");

    const givenId = options.paymobTransactionId?.trim();
    if (givenId && !RECONCILE_TRANSACTION_ID.test(givenId)) {
      throw new BadRequestException("paymobTransactionId is not a valid Paymob transaction id");
    }
    const looked = givenId
      ? await this.lookupPaymobTransaction(givenId, apiKey, new AbortController().signal)
      : await this.lookupTransactionByPaymobOrder(order.paymobOrderId, apiKey);
    if (looked.kind !== "ok") {
      throw new BadRequestException({
        message: `Paymob did not give a usable answer (${looked.kind})`,
        code: "PAYMOB_LOOKUP_FAILED",
      });
    }
    const txn = looked.data as Record<string, any> | null;
    const txId = String(txn?.id ?? "");
    const reject = (reason: string) =>
      new BadRequestException({ message: `Paymob's answer does not settle this order (${reason})`, code: reason });
    if (!RECONCILE_TRANSACTION_ID.test(txId)) throw reject("transaction_id_missing");
    if (this.classifyTransaction(txn) !== "success") throw reject("transaction_not_successful");
    if (this.signedOrderIdOf(txn) !== normalizePaymobOrderId(order.paymobOrderId))
      throw reject("paymob_order_mismatch");
    const refs = this.unsignedReferencesOf(txn);
    if (refs.some((r) => r !== order.id && r !== order.orderNumber)) throw reject("reference_mismatch");
    const mismatch = this.associationMismatch(order, txn);
    if (mismatch) throw reject(mismatch);

    const closed = isClosedOrder(order.status);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.processedPaymobEvent.create({
          data: { paymobTransactionId: txId, eventType: "MANUAL_SETTLEMENT", orderId: order.id },
        });
        if (closed) {
          // The money did arrive: record it as paid so the refund action accepts the order. The order
          // itself stays closed (and its stock stays on the shelf).
          await tx.order.update({
            where: { id: order.id },
            data: { paymobTransactionId: txId, paymentStatus: PaymentStatus.PAID },
          });
        } else if (order.status === OrderStatus.PENDING) {
          await this.ordersService.markPaidInTransaction(tx, order.id, options.actorUserId);
          await tx.order.update({ where: { id: order.id }, data: { paymobTransactionId: txId } });
          await this.emitPaymentEvent(tx, order.id, "payment.succeeded", txId, txn);
        } else {
          throw new ConflictException({
            message: "This order is not in a state that can be settled",
            code: "NOT_SETTLEABLE",
          });
        }
        await tx.auditLog.create({
          data: {
            action: "payment.manual_settlement",
            entityType: "Order",
            entityId: order.id,
            userId: options.actorUserId,
            changes: {
              transactionId: txId,
              orderStatusBefore: order.status,
              closedOrder: closed,
              ...(closed ? { note: "Customer paid after the order was closed. Refund it or recreate the order." } : {}),
            },
          },
        });
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        throw new ConflictException({ message: "This transaction is already recorded", code: "ALREADY_SETTLED" });
      }
      throw error;
    }
    return { settled: true, orderId: order.id, paymobTransactionId: txId, closedOrder: closed };
  }

  private async lookupPaymobTransaction(txId: string, apiKey: string, runSignal: AbortSignal): Promise<PaymobLookup> {
    let response: Response;
    try {
      response = await fetch(`https://accept.paymob.com/api/acceptance/transactions/${txId}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        // A hung Paymob answer is a failed check, never a repair (and never blocks the next candidates); cut early if the lease is lost.
        signal: AbortSignal.any([AbortSignal.timeout(PAYMOB_RECONCILE_FETCH_TIMEOUT_MS), runSignal]),
      });
    } catch (error) {
      if (runSignal.aborted) return { kind: "aborted" };
      this.logger.warn(`Paymob lookup failed: ${error instanceof Error ? error.name : "error"}`);
      return { kind: "transient" };
    }
    const status = response.status;
    if (!response.ok) {
      if (status === 404 || status === 410) return { kind: "not_found", status };
      if (status === 401 || status === 403) return { kind: "auth", status };
      if (status === 429) return { kind: "rate_limited", status };
      if (status === 408 || status >= 500) return { kind: "transient", status };
      return { kind: "rejected", status }; // other 4xx: Paymob refuses this reference
    }
    try {
      return { kind: "ok", data: await response.json() };
    } catch {
      return { kind: "bad_body", status };
    }
  }

  /**
   * Refunds whose money may not have been returned: Refund rows still PENDING / PROCESSING /
   * UNKNOWN, plus (for refunds made before the Refund table) REFUNDED orders whose latest journal
   * entry is "claimed" or "unconfirmed". Read-only; an admin checks each one in Paymob.
   * lastEntry keeps the journal names (claimed / unconfirmed) so the response shape is unchanged.
   */
  async findUnconfirmedRefunds(): Promise<
    Array<{
      orderId: string;
      orderNumber: string;
      lastEntry: string;
      at: Date;
      refundId?: string;
      status?: RefundStatus;
    }>
  > {
    const rows = await this.prisma.refund.findMany({
      where: { status: { in: [RefundStatus.PENDING, RefundStatus.PROCESSING, RefundStatus.UNKNOWN] } },
      orderBy: { createdAt: "asc" },
      take: 500,
      include: { order: { select: { id: true, orderNumber: true } } },
    });
    const result: Array<{
      orderId: string;
      orderNumber: string;
      lastEntry: string;
      at: Date;
      refundId?: string;
      status?: RefundStatus;
    }> = rows.map((r) => ({
      orderId: r.orderId,
      orderNumber: r.order.orderNumber,
      lastEntry: r.status === RefundStatus.UNKNOWN ? REFUND_JOURNAL.unconfirmed : REFUND_JOURNAL.claimed,
      at: r.updatedAt,
      refundId: r.id,
      status: r.status,
    }));

    // Journal-only refunds (no Refund row for the order).
    const entries = await this.prisma.auditLog.findMany({
      where: { entityType: "Order", action: { in: Object.values(REFUND_JOURNAL) } },
      orderBy: { createdAt: "desc" },
      select: { entityId: true, action: true, createdAt: true },
      take: 1000,
    });
    const latest = new Map<string, { action: string; createdAt: Date }>();
    for (const e of entries) if (!latest.has(e.entityId)) latest.set(e.entityId, e);
    const open = [...latest.entries()].filter(
      ([, e]) => e.action === REFUND_JOURNAL.claimed || e.action === REFUND_JOURNAL.unconfirmed,
    );
    if (open.length === 0) return result;
    const withRows = new Set(
      (
        await this.prisma.refund.findMany({
          where: { orderId: { in: open.map(([id]) => id) } },
          select: { orderId: true },
        })
      ).map((r) => r.orderId),
    );
    const legacy = open.filter(([id]) => !withRows.has(id));
    if (legacy.length === 0) return result;
    const orders = await this.prisma.order.findMany({
      where: { id: { in: legacy.map(([id]) => id) }, status: OrderStatus.REFUNDED },
      select: { id: true, orderNumber: true },
    });
    for (const o of orders) {
      const e = latest.get(o.id)!;
      result.push({ orderId: o.id, orderNumber: o.orderNumber, lastEntry: e.action, at: e.createdAt });
    }
    return result;
  }
}
