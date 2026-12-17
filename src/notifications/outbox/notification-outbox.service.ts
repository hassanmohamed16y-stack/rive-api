/**
 * Notification outbox worker (campaign 2, F-04 / N-6).
 *
 * Guarantees, stated honestly:
 *  - no silent loss: the row is written in the same transaction as the payment repair; every attempt ends in a visible state;
 *  - no automatic duplicate: a lease + fence per row, and an attempt whose outcome is ambiguous (timeout, cut connection, lease expired
 *    mid-send, 2xx without an id) becomes UNKNOWN and is NEVER re-sent by the worker. WhatsApp offers no idempotency key, so
 *    "exactly once" cannot be promised; a person decides about an UNKNOWN row (requeue = accept a possible duplicate, or mark sent);
 *  - a late message goes out as free text only inside the customer's 24-hour window, otherwise as an approved template; with no template
 *    configured the row is FAILED (TEMPLATE_NOT_CONFIGURED), never "sent".
 */
import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import { AuditLogService } from "../../audit-log/audit-log.service";
import { PrismaService } from "../../prisma/prisma.service";
import { WhatsAppService, type DeliveryOutcome } from "../whatsapp.service";
import { buildPaymentVerifiedLateText } from "../payment-notification-text";
import { EmailProviderError, EmailService } from "../../email/email.service";
import { MessageTemplatesService } from "../../message-templates/message-templates.service";
import { orderConfirmationEmail } from "../notifications.service";
import {
  PrismaNotificationOutboxStore,
  type ClaimedOutboxRow,
  type NotificationOutboxStore,
  type OutboxOutcome,
} from "./notification-outbox.store";

export const PAYMENT_VERIFIED_LATE = "payment_verified_late";
/** Customer order confirmation by WhatsApp / by e-mail (RIV-REV-062/073). One row per (order, type): the idempotency key. */
export const ORDER_CREATED = "order_created";
export const ORDER_CREATED_EMAIL = "order_created_email";
export const ORDER_CREATED_TEMPLATE_ENV = "WHATSAPP_TEMPLATE_ORDER_CREATED";
export const OUTBOX_LEASE_MS = 60_000;
export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_BASE_BACKOFF_MS = 60_000;
export const OUTBOX_MAX_BACKOFF_MS = 3_600_000;
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Names (not values) of the settings that choose the approved template; read at send time. */
export const TEMPLATE_NAME_ENV = "WHATSAPP_TEMPLATE_PAYMENT_VERIFIED";
export const TEMPLATE_LANGUAGE_ENV = "WHATSAPP_TEMPLATE_LANGUAGE";

export function paymentVerifiedTemplate(
  env: NodeJS.ProcessEnv = process.env,
): { name: string; language: string } | null {
  const name = env[TEMPLATE_NAME_ENV]?.trim();
  if (!name || !/^[a-z0-9_]{1,512}$/.test(name)) return null;
  const language = env[TEMPLATE_LANGUAGE_ENV]?.trim() || "ar";
  return /^[a-zA-Z]{2,3}(_[A-Za-z]{2})?$/.test(language) ? { name, language } : null;
}

export function backoffMs(attempts: number, retryAfterMs?: number): number {
  const exp = Math.min(OUTBOX_BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), OUTBOX_MAX_BACKOFF_MS);
  return Math.min(Math.max(exp, retryAfterMs ?? 0), OUTBOX_MAX_BACKOFF_MS);
}

export interface DispatchSummary {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  unknown: number;
  expiredToUnknown: number;
  /** a row finished by a worker whose lease had already expired (its result was discarded) */
  lostLease: number;
}

@Injectable()
export class NotificationOutboxService {
  private readonly logger = new Logger(NotificationOutboxService.name);
  private _store?: NotificationOutboxStore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsApp: WhatsAppService,
    @Optional() store?: NotificationOutboxStore,
    @Optional() private readonly auditLog?: AuditLogService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly templates?: MessageTemplatesService,
  ) {
    this._store = store;
  }

  /** Every admin decision about a notification is journaled (who, what, from which state); never the phone number or the message. */
  private async journal(
    action: string,
    id: string,
    orderId: string | null,
    changes: Record<string, unknown>,
    actorUserId?: string,
  ) {
    try {
      if (this.auditLog)
        await this.auditLog.record({
          action,
          entityType: "NotificationOutbox",
          entityId: id,
          userId: actorUserId,
          changes: { orderId, ...changes },
        } as never);
      else
        await this.prisma.auditLog.create({
          data: {
            action,
            entityType: "NotificationOutbox",
            entityId: id,
            userId: actorUserId ?? null,
            changes: { orderId, ...changes } as never,
          },
        });
    } catch (e) {
      this.logger.error(`Could not journal ${action} for outbox ${id}: ${e instanceof Error ? e.name : "error"}`);
      throw e; // an admin action without its record is not allowed to succeed silently
    }
  }

  private get store(): NotificationOutboxStore {
    return (this._store ??= new PrismaNotificationOutboxStore(this.prisma));
  }

  /**
   * Called INSIDE the transaction of the payment repair. ON CONFLICT DO NOTHING (never an error that would abort that transaction):
   * the unique (orderId, type) index makes a repeated repair, a retry or a second path enqueue nothing more.
   */
  static async enqueueInTx(
    tx: {
      notificationOutbox: {
        createMany: (a: {
          data: Array<{ orderId: string; type: string; channel?: string }>;
          skipDuplicates: boolean;
        }) => Promise<unknown>;
      };
    },
    orderId: string,
    type = PAYMENT_VERIFIED_LATE,
    channel = "whatsapp",
  ) {
    await tx.notificationOutbox.createMany({ data: [{ orderId, type, channel }], skipDuplicates: true });
  }

  /** Order confirmations: written in the SAME transaction as the order, so a crash can neither lose them nor send them for an order that was rolled back. */
  static async enqueueOrderCreatedInTx(
    tx: Parameters<typeof NotificationOutboxService.enqueueInTx>[0],
    order: { id: string; shippingPhone?: string | null; customerEmail?: string | null },
  ) {
    if (order.shippingPhone) await NotificationOutboxService.enqueueInTx(tx, order.id, ORDER_CREATED, "whatsapp");
    if (order.customerEmail) await NotificationOutboxService.enqueueInTx(tx, order.id, ORDER_CREATED_EMAIL, "email");
  }

  async dispatchDue(limit = 20): Promise<DispatchSummary> {
    const summary: DispatchSummary = {
      claimed: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      unknown: 0,
      expiredToUnknown: 0,
      lostLease: 0,
    };
    summary.expiredToUnknown = await this.store.expireStuck();
    const claimed = await this.store.claimDue(limit, OUTBOX_LEASE_MS, randomUUID());
    summary.claimed = claimed.length;
    for (const row of claimed) {
      let outcome: OutboxOutcome;
      try {
        outcome = await this.attempt(row);
      } catch (error: unknown) {
        // our own bug or a database error mid-attempt: nothing is known about the provider side
        this.logger.error(`Outbox ${row.id}: attempt crashed (${error instanceof Error ? error.name : "error"})`);
        outcome = { status: "UNKNOWN", lastError: "WORKER_ERROR" };
      }
      if (outcome.status === "PENDING" && row.attempts >= OUTBOX_MAX_ATTEMPTS)
        outcome = { status: "FAILED", lastError: `RETRIES_EXHAUSTED:${outcome.lastError}`.slice(0, 120) };
      let stored = false;
      try {
        stored = await this.store.complete(row, outcome);
      } catch (error: unknown) {
        this.logger.error(
          `Outbox ${row.id}: outcome ${outcome.status} could not be stored (${error instanceof Error ? error.name : "error"}); the lease will expire to UNKNOWN`,
        );
      }
      if (!stored) {
        summary.lostLease++;
        continue;
      }
      if (outcome.status === "SENT") summary.sent++;
      else if (outcome.status === "PENDING") summary.retried++;
      else if (outcome.status === "FAILED") summary.failed++;
      else summary.unknown++;
    }
    return summary;
  }

  /** One send attempt for one claimed row. Never "SENT" without a provider message id. */
  private async attempt(row: ClaimedOutboxRow): Promise<OutboxOutcome> {
    if (row.type === ORDER_CREATED) return this.attemptOrderCreatedWhatsApp(row);
    if (row.type === ORDER_CREATED_EMAIL) return this.attemptOrderCreatedEmail(row);
    if (row.type !== PAYMENT_VERIFIED_LATE) return { status: "FAILED", lastError: "UNKNOWN_TYPE" };
    const order = await this.prisma.order.findUnique({
      where: { id: row.orderId },
      select: { orderNumber: true, shippingPhone: true, customerName: true, status: true, paymentStatus: true },
    });
    if (!order) return { status: "FAILED", lastError: "ORDER_MISSING" };
    if (!order.shippingPhone) return { status: "FAILED", lastError: "NO_PHONE" };
    if (order.paymentStatus !== "PAID") return { status: "FAILED", lastError: "ORDER_NOT_PAID_ANYMORE" }; // refunded / reverted since: never tell the customer it is paid

    const phone = order.shippingPhone.replace(/\+/g, "").trim();
    const inWindow = await this.prisma.whatsAppMessage
      .findFirst({
        where: {
          recipient: phone,
          direction: "INBOUND",
          createdAt: { gte: new Date(Date.now() - WHATSAPP_WINDOW_MS) },
        },
        select: { id: true },
      })
      .then((m) => m !== null);

    let delivery: DeliveryOutcome;
    let sentAs: "free_text" | "template";
    if (inWindow) {
      sentAs = "free_text";
      delivery = await this.whatsApp.deliver({
        to: order.shippingPhone,
        messageType: "order_update",
        text: buildPaymentVerifiedLateText(order.orderNumber),
      });
    } else {
      const template = paymentVerifiedTemplate();
      if (!template) return { status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" };
      sentAs = "template";
      delivery = await this.whatsApp.deliver({
        to: order.shippingPhone,
        messageType: "order_update",
        template: { ...template, bodyParams: [order.orderNumber] },
      });
    }

    switch (delivery.outcome) {
      case "sent":
        return { status: "SENT", providerMessageId: delivery.messageId, sentAs };
      case "retry":
        return {
          status: "PENDING",
          retryInMs: backoffMs(row.attempts, delivery.retryAfterMs),
          lastError: delivery.reason,
        };
      case "failed":
        return { status: "FAILED", lastError: delivery.reason };
      default:
        return { status: "UNKNOWN", lastError: delivery.reason };
    }
  }

  private async attemptOrderCreatedEmail(row: ClaimedOutboxRow): Promise<OutboxOutcome> {
    if (!this.emailService || !this.emailService.isConfigured())
      return { status: "FAILED", lastError: "EMAIL_NOT_CONFIGURED" };
    const order = await this.prisma.order.findUnique({
      where: { id: row.orderId },
      select: { orderNumber: true, totalAmount: true, customerName: true, customerEmail: true, paymentMethod: true },
    });
    if (!order) return { status: "FAILED", lastError: "ORDER_MISSING" };
    if (!order.customerEmail) return { status: "FAILED", lastError: "NO_EMAIL" };
    try {
      // The provider de-duplicates on the key, so even an ambiguous failure (timeout) can be retried without a second mail.
      await this.emailService.sendEmail({
        ...orderConfirmationEmail({
          ...order,
          customerName: order.customerName ?? undefined,
          customerEmail: order.customerEmail,
          paymentMethod: String(order.paymentMethod),
        }),
        idempotencyKey: `order-created-email:${row.orderId}`,
      });
      return { status: "SENT", providerMessageId: `email:${row.orderId}`, sentAs: "free_text" };
    } catch (error: unknown) {
      const reason = error instanceof EmailProviderError ? `HTTP_${error.status}` : "EMAIL_NETWORK";
      if (error instanceof EmailProviderError && error.status >= 400 && error.status < 500 && error.status !== 429) {
        return { status: "FAILED", lastError: reason };
      }
      return { status: "PENDING", retryInMs: backoffMs(row.attempts), lastError: reason };
    }
  }

  private async attemptOrderCreatedWhatsApp(row: ClaimedOutboxRow): Promise<OutboxOutcome> {
    const order = await this.prisma.order.findUnique({
      where: { id: row.orderId },
      select: { orderNumber: true, shippingPhone: true, customerName: true, totalAmount: true, status: true },
    });
    if (!order) return { status: "FAILED", lastError: "ORDER_MISSING" };
    if (!order.shippingPhone) return { status: "FAILED", lastError: "NO_PHONE" };
    if (order.status === "CANCELLED") return { status: "FAILED", lastError: "ORDER_CANCELLED" }; // never confirm an order that no longer exists

    const phone = order.shippingPhone.replace(/\+/g, "").trim();
    const inWindow = await this.prisma.whatsAppMessage
      .findFirst({
        where: {
          recipient: phone,
          direction: "INBOUND",
          createdAt: { gte: new Date(Date.now() - WHATSAPP_WINDOW_MS) },
        },
        select: { id: true },
      })
      .then((m) => m !== null);

    let delivery: DeliveryOutcome;
    let sentAs: "free_text" | "template";
    if (inWindow) {
      sentAs = "free_text";
      const rendered = await this.templates
        ?.renderTemplate("order_confirmed", {
          orderNumber: order.orderNumber,
          totalAmount: order.totalAmount.toString(),
          customerName: order.customerName ?? "",
        })
        .catch(() => null);
      const text =
        rendered?.renderedText ??
        `Thank you for your purchase from RIVÉ! Your order #${order.orderNumber} for total ${order.totalAmount.toString()} EGP has been received and is being processed.`;
      delivery = await this.whatsApp.deliver({ to: order.shippingPhone, messageType: "order_confirmation", text });
    } else {
      const name = process.env[ORDER_CREATED_TEMPLATE_ENV]?.trim();
      if (!name || !/^[a-z0-9_]{1,512}$/.test(name)) return { status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" };
      sentAs = "template";
      const language = process.env[TEMPLATE_LANGUAGE_ENV]?.trim() || "ar";
      delivery = await this.whatsApp.deliver({
        to: order.shippingPhone,
        messageType: "order_confirmation",
        template: { name, language, bodyParams: [order.orderNumber] },
      });
    }
    switch (delivery.outcome) {
      case "sent":
        return { status: "SENT", providerMessageId: delivery.messageId, sentAs };
      case "retry":
        return {
          status: "PENDING",
          retryInMs: backoffMs(row.attempts, delivery.retryAfterMs),
          lastError: delivery.reason,
        };
      case "failed":
        return { status: "FAILED", lastError: delivery.reason };
      default:
        return { status: "UNKNOWN", lastError: delivery.reason };
    }
  }

  // ---------------------------------------------------------------- Admin (a person decides about what the worker must not decide)

  async list(params: { status?: string; orderNumber?: string; page?: number; limit?: number }) {
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    const page = Math.max(params.page ?? 1, 1);
    const orderNumber = params.orderNumber?.trim();
    const where = {
      ...(params.status ? { status: params.status as never } : {}),
      ...(orderNumber ? { order: { orderNumber: { contains: orderNumber, mode: "insensitive" as const } } } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.notificationOutbox.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          orderId: true,
          type: true,
          channel: true,
          status: true,
          attempts: true,
          nextAttemptAt: true,
          providerMessageId: true,
          sentAs: true,
          lastError: true,
          createdAt: true,
          updatedAt: true,
          sentAt: true,
          resolvedNote: true,
          order: { select: { orderNumber: true } },
        },
      }),
      this.prisma.notificationOutbox.count({ where }),
    ]);
    return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async summary() {
    const rows = await this.prisma.notificationOutbox.groupBy({ by: ["status"], _count: { _all: true } });
    const counts: Record<string, number> = { PENDING: 0, SENDING: 0, SENT: 0, FAILED: 0, UNKNOWN: 0 };
    for (const r of rows) counts[r.status] = r._count._all;
    return { counts, needsAttention: counts.FAILED + counts.UNKNOWN };
  }

  /**
   * FAILED -> PENDING (after the cause was fixed: a template was configured, a token renewed ...). UNKNOWN -> PENDING only with
   * `acceptPossibleDuplicate`: the customer may receive the message twice. The attempt counter restarts.
   */
  async requeue(id: string, input: { acceptPossibleDuplicate?: boolean; note: string }, actorUserId?: string) {
    const row = await this.prisma.notificationOutbox.findUnique({
      where: { id },
      select: { status: true, orderId: true },
    });
    if (!row) throw new NotFoundException("Notification not found");
    if (row.status !== "FAILED" && row.status !== "UNKNOWN")
      throw new ConflictException({
        message: "Only a FAILED or UNKNOWN notification can be queued again",
        code: "OUTBOX_NOT_REQUEUEABLE",
      });
    if (row.status === "UNKNOWN" && input.acceptPossibleDuplicate !== true) {
      throw new BadRequestException({
        message: "This message may already have been delivered. Confirm that a duplicate is acceptable.",
        code: "OUTBOX_DUPLICATE_RISK",
      });
    }
    await this.journal(
      "notification.outbox_requeued",
      id,
      row.orderId ?? null,
      {
        from: row.status,
        acceptPossibleDuplicate: input.acceptPossibleDuplicate === true,
        note: input.note.slice(0, 500),
      },
      actorUserId,
    );
    const moved = await this.prisma.notificationOutbox.updateMany({
      where: { id, status: row.status },
      data: {
        status: "PENDING",
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        leaseToken: null,
        leaseUntil: null,
        resolvedNote: input.note.slice(0, 500),
        resolvedById: actorUserId ?? null,
      },
    });
    if (moved.count !== 1)
      throw new ConflictException({ message: "The notification changed meanwhile", code: "OUTBOX_NOT_REQUEUEABLE" });
    return { id, status: "PENDING" as const };
  }

  /**
   * UNKNOWN -> SENT, only with EVIDENCE: the WhatsApp message id (wamid...) the admin found in WhatsApp Manager for this message.
   * SENT always carries a provider message id; a person's belief alone is not accepted. FAILED / PENDING / SENT rows cannot be marked.
   */
  async markDelivered(id: string, input: { note: string; providerMessageId: string }, actorUserId?: string) {
    const evidence = (input.providerMessageId ?? "").trim();
    if (!/^wamid\.[A-Za-z0-9+/=_-]{8,256}$/.test(evidence)) {
      throw new BadRequestException({
        message: "The WhatsApp message id (wamid...) is required as evidence of delivery",
        code: "OUTBOX_EVIDENCE_REQUIRED",
      });
    }
    const row = await this.prisma.notificationOutbox.findUnique({
      where: { id },
      select: { status: true, orderId: true },
    });
    if (!row) throw new NotFoundException("Notification not found");
    if (row.status !== "UNKNOWN")
      throw new ConflictException({
        message: "Only an UNKNOWN notification can be marked as delivered",
        code: "OUTBOX_NOT_RESOLVABLE",
      });
    await this.journal(
      "notification.outbox_marked_delivered",
      id,
      row.orderId ?? null,
      { from: "UNKNOWN", providerMessageId: evidence, note: input.note.slice(0, 500) },
      actorUserId,
    );
    const moved = await this.prisma.notificationOutbox.updateMany({
      where: { id, status: "UNKNOWN" },
      data: {
        status: "SENT",
        sentAt: new Date(),
        providerMessageId: evidence,
        sentAs: "confirmed_by_admin",
        resolvedNote: input.note.slice(0, 500),
        resolvedById: actorUserId ?? null,
      },
    });
    if (moved.count !== 1)
      throw new ConflictException({
        message: "Only an UNKNOWN notification can be marked as delivered",
        code: "OUTBOX_NOT_RESOLVABLE",
      });
    return { id, status: "SENT" as const };
  }
}
