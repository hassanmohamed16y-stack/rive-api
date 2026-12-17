import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { Prisma, RefundStatus } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { buildPaginationMeta, resolvePagination } from "../common/utils/pagination";
import { PrismaService } from "../prisma/prisma.service";
import { PushService } from "../push/push.service";

/**
 * Return workflow (Phase 4C). The goods must come back and be inspected before anyone decides:
 *
 *   REQUESTED -> RECEIVED -> INSPECTED -> APPROVED -> CLOSED
 *        \           \            \
 *         `-----------`------------`-> REJECTED
 *
 * An APPROVED RETURN of a card order is what allows refunding a SHIPPED / DELIVERED order through
 * Paymob (PaymobService.refundEligibility). Approval and rejection need returns.approve; receipt,
 * inspection and closing need orders.update_status (see the controller).
 *
 * Rows approved before Phase 4C (approval before receipt, no receivedAt) can still be marked
 * RECEIVED, then go through inspection and a new approval. They never authorize a refund as they
 * are.
 */
export const RETURN_STATUSES = ["REQUESTED", "RECEIVED", "INSPECTED", "APPROVED", "REJECTED", "CLOSED"] as const;
export type ReturnStatusValue = (typeof RETURN_STATUSES)[number];
/** A return in one of these states is still open: only one per order. */
export const OPEN_RETURN_STATUSES: ReturnStatusValue[] = ["REQUESTED", "RECEIVED", "INSPECTED", "APPROVED"];
export const INSPECTION_RESULTS = ["PASSED", "FAILED"] as const;
export type InspectionResult = (typeof INSPECTION_RESULTS)[number];
export const RETURN_NOTE_MIN = 5;
export const RETURN_NOTE_MAX = 1000;

export type ReturnAction = "receive" | "inspect" | "approve" | "reject" | "close";

/** Allowed moves between return statuses (the target of each action, from each state). */
export const RETURN_TRANSITIONS: Record<ReturnStatusValue, ReturnStatusValue[]> = {
  REQUESTED: ["RECEIVED", "REJECTED"],
  RECEIVED: ["INSPECTED", "REJECTED"],
  INSPECTED: ["APPROVED", "REJECTED"],
  // RECEIVED only for a row approved by the old flow (no receivedAt yet).
  APPROVED: ["CLOSED", "RECEIVED"],
  REJECTED: [],
  CLOSED: [],
};

const ACTION_TARGET: Record<ReturnAction, ReturnStatusValue> = {
  receive: "RECEIVED",
  inspect: "INSPECTED",
  approve: "APPROVED",
  reject: "REJECTED",
  close: "CLOSED",
};

const TYPE_LABEL: Record<string, string> = { RETURN: "استرجاع", EXCHANGE: "استبدال" };

type ReturnRow = Prisma.ReturnRequestGetPayload<object>;

/** An approved return that allows a refund: received, inspected (PASSED), then approved. */
export function authorizesRefund(
  row: Pick<ReturnRow, "type" | "status" | "receivedAt" | "inspectedAt" | "inspectionResult" | "decidedAt">,
): boolean {
  return (
    row.type === "RETURN" &&
    row.status === "APPROVED" &&
    row.receivedAt !== null &&
    row.inspectedAt !== null &&
    row.inspectionResult === "PASSED" &&
    row.decidedAt !== null
  );
}

const fail = (message: string, code: string) => new BadRequestException({ message, code });

@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly push?: PushService,
  ) {}

  private async findOrder(ref: string) {
    const order = await this.prisma.order.findFirst({
      where: { OR: [{ id: ref }, { orderNumber: ref }] },
      select: { id: true, orderNumber: true, customerName: true, status: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    return order;
  }

  /** Locks the order row: every return change and the refund claim take this lock first. */
  private async lockOrder(tx: Prisma.TransactionClient, orderId: string) {
    const rows = await tx.$queryRaw<{ id: string; status: string }[]>`
      SELECT "id", "status"::text AS "status" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundException("Order not found");
    return rows[0];
  }

  async list(query: { status?: string; page?: number; limit?: number }) {
    const { page, limit, skip, take } = resolvePagination({ page: query.page, limit: query.limit ?? 20 });
    const where: Prisma.ReturnRequestWhereInput = query.status ? { status: query.status } : {};
    const [data, total] = await Promise.all([
      this.prisma.returnRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              customerName: true,
              shippingPhone: true,
              totalAmount: true,
              status: true,
            },
          },
        },
      }),
      this.prisma.returnRequest.count({ where }),
    ]);
    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  /** Every return of one order, newest first (admin order detail). */
  forOrder(orderId: string) {
    return this.prisma.returnRequest.findMany({ where: { orderId }, orderBy: { createdAt: "desc" }, take: 20 });
  }

  async create(
    input: { order: string; type: string; reason: string; items?: { sku: string; qty: number }[]; note?: string },
    actor: { userId?: string; source: "admin" | "agent" },
  ) {
    const found = await this.findOrder(input.order);
    const created = await this.prisma.$transaction(async (tx) => {
      // Under the order lock, so two requests for the same order cannot both open one.
      const order = await this.lockOrder(tx, found.id);
      if (!["DELIVERED", "SHIPPED"].includes(order.status)) {
        throw fail("Returns are only for shipped or delivered orders", "RETURN_ORDER_NOT_RETURNABLE");
      }
      const open = await tx.returnRequest.findFirst({
        where: { orderId: order.id, status: { in: OPEN_RETURN_STATUSES } },
        select: { id: true },
      });
      if (open) throw fail("This order already has an open return request", "RETURN_ALREADY_OPEN");
      const row = await tx.returnRequest.create({
        data: {
          orderId: order.id,
          type: input.type,
          reason: input.reason,
          items: input.items?.length ? (input.items as unknown as Prisma.InputJsonValue) : undefined,
          note: input.note ?? null,
          source: actor.source,
          createdById: actor.userId ?? null,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: "return.requested",
          entityType: "Order",
          entityId: order.id,
          changes: { returnId: row.id, type: input.type, source: actor.source },
        },
      });
      return row;
    });

    if (this.push) {
      void this.push
        .notify(
          `return:${created.id}`,
          this.push.draft(
            "return.requested",
            `↩️ طلب ${TYPE_LABEL[input.type] ?? "استرجاع"} جديد`,
            [`${found.orderNumber}${found.customerName ? ` | ${found.customerName}` : ""}`, input.reason.slice(0, 200)]
              .filter(Boolean)
              .join("\n"),
            "/dashboard/returns",
          ),
        )
        .then(() => this.push?.kick())
        .catch(() => undefined);
    }
    return created;
  }

  /**
   * One step of the workflow, in one transaction: the order row is locked first (same order as
   * the refund claim, so they never deadlock and a refund never starts against a return that is
   * changing), the return moves only from the state that was read (compare-and-set), and the
   * audit entry is written in the same transaction.
   */
  async transition(
    id: string,
    action: ReturnAction,
    input: { note?: string; result?: InspectionResult },
    actorUserId?: string,
  ) {
    const target = ACTION_TARGET[action];
    const note = input.note?.trim();
    const needsNote = action === "inspect" || action === "approve" || action === "reject";
    if (needsNote && (!note || note.length < RETURN_NOTE_MIN || note.length > RETURN_NOTE_MAX)) {
      throw fail(`A note of ${RETURN_NOTE_MIN}-${RETURN_NOTE_MAX} characters is required`, "RETURN_NOTE_REQUIRED");
    }
    if (action === "inspect" && !(INSPECTION_RESULTS as readonly string[]).includes(String(input.result))) {
      throw fail("The inspection result is required (PASSED or FAILED)", "RETURN_INSPECTION_RESULT_REQUIRED");
    }

    const head = await this.prisma.returnRequest.findUnique({ where: { id }, select: { orderId: true } });
    if (!head) throw new NotFoundException({ message: "Return request not found", code: "RETURN_NOT_FOUND" });

    return this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, head.orderId);
      const current = await tx.returnRequest.findUnique({ where: { id } });
      if (!current) throw new NotFoundException({ message: "Return request not found", code: "RETURN_NOT_FOUND" });
      const from = current.status as ReturnStatusValue;

      if (!(RETURN_TRANSITIONS[from] ?? []).includes(target)) {
        throw fail(`Cannot move a return from ${from} to ${target}`, "RETURN_INVALID_TRANSITION");
      }
      if (from === "APPROVED" && target === "RECEIVED" && current.receivedAt !== null) {
        // Only an old-flow approval (before receipt) can still be marked received.
        throw fail(`Cannot move a return from ${from} to ${target}`, "RETURN_INVALID_TRANSITION");
      }
      if (action === "approve" && current.inspectionResult !== "PASSED") {
        throw fail("Only a return that passed inspection can be approved", "RETURN_INSPECTION_NOT_PASSED");
      }
      if (from === "APPROVED") {
        // The approval may be backing a refund right now: it cannot change under it.
        const active = await tx.refund.findFirst({
          where: {
            orderId: current.orderId,
            status: { in: [RefundStatus.PENDING, RefundStatus.PROCESSING, RefundStatus.UNKNOWN] },
          },
          select: { id: true },
        });
        if (active) {
          throw fail(
            "A refund of this order is in progress; settle it before changing the return",
            "RETURN_REFUND_IN_PROGRESS",
          );
        }
      }

      const now = new Date();
      const data: Prisma.ReturnRequestUpdateManyMutationInput = { status: target };
      if (action === "receive")
        Object.assign(data, { receivedAt: now, receivedById: actorUserId ?? null, receivedNote: note ?? null });
      if (action === "inspect")
        Object.assign(data, {
          inspectedAt: now,
          inspectedById: actorUserId ?? null,
          inspectionResult: input.result,
          inspectionNote: note,
        });
      if (action === "approve" || action === "reject")
        Object.assign(data, { decidedAt: now, decidedById: actorUserId ?? null, decisionNote: note });
      if (action === "close" && note) Object.assign(data, { note });

      const moved = await tx.returnRequest.updateMany({ where: { id, status: from }, data });
      if (moved.count !== 1) {
        throw fail("The return changed meanwhile. Reload and try again.", "RETURN_CHANGED");
      }
      // RIV-REV-024: the shelf count changes only when the return is APPROVED (which requires a PASSED inspection), never at the
      // inspection itself. Restocking at inspection left phantom stock behind when the return was then rejected.
      if (action === "approve") {
        await this.restockReturnedGoods(tx, current, actorUserId);
      }
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          action: "return.status",
          entityType: "Order",
          entityId: current.orderId,
          changes: {
            returnId: id,
            from,
            to: target,
            ...(note ? { note } : {}),
            ...(action === "inspect" ? { inspectionResult: input.result } : {}),
          } as Prisma.InputJsonValue,
        },
      });
      return tx.returnRequest.findUniqueOrThrow({ where: { id } });
    });
  }

  /**
   * The return was approved (after a PASSED inspection): put the goods back on the shelf, once.
   * - Runs inside the transition's transaction, under the order lock, and only for the approve step (which can happen once per return:
   *   the status compare-and-set above rejects a second try), so a repeated call can never add stock twice. Approval needs a PASSED
   *   inspection; a return rejected after inspection restores nothing (RIV-REV-024).
   * - A second guard per line: OrderItem.restockedQuantity (CHECK 0..quantity) so two returns of one order can never restore more than
   *   was sold. The conditional update is what enforces it, not the read.
   * - Lines come from the return's items ([{sku, qty}]); no items = the whole order. Unknown SKUs and quantities above what is left are
   *   skipped and listed in the audit entry, never guessed.
   * - A FAILED inspection restores nothing. A refund does not restore anything either (no double count).
   */
  private async restockReturnedGoods(
    tx: Prisma.TransactionClient,
    current: { id: string; orderId: string; items: Prisma.JsonValue | null; stockRestoredAt: Date | null },
    actorUserId?: string,
  ) {
    if (current.stockRestoredAt) return;
    const lines = await tx.orderItem.findMany({
      where: { orderId: current.orderId },
      select: {
        id: true,
        quantity: true,
        restockedQuantity: true,
        productVariantId: true,
        productVariant: { select: { sku: true } },
      },
    });
    const requested = Array.isArray(current.items) ? (current.items as unknown[]) : null;
    const wantedBySku = new Map<string, number>();
    const skipped: Array<{ sku: string; reason: string }> = [];
    if (requested) {
      for (const raw of requested) {
        const r = raw as { sku?: unknown; qty?: unknown };
        const qty = Number(r?.qty);
        if (typeof r?.sku !== "string" || !Number.isInteger(qty) || qty < 1) {
          skipped.push({ sku: String(r?.sku ?? "?"), reason: "invalid_line" });
          continue;
        }
        wantedBySku.set(r.sku, (wantedBySku.get(r.sku) ?? 0) + qty);
      }
    }
    const restored: Array<{ sku: string; qty: number }> = [];
    for (const line of lines) {
      const sku = line.productVariant.sku;
      const left = line.quantity - line.restockedQuantity;
      const wanted = requested ? (wantedBySku.get(sku) ?? 0) : left;
      const qty = Math.min(wanted, left);
      if (wanted > left) skipped.push({ sku, reason: "more_than_sold_or_already_restored" });
      if (qty < 1) continue;
      const claimed = await tx.orderItem.updateMany({
        where: { id: line.id, restockedQuantity: { lte: line.quantity - qty } },
        data: { restockedQuantity: { increment: qty } },
      });
      if (claimed.count !== 1) {
        skipped.push({ sku, reason: "changed_meanwhile" });
        continue;
      }
      await tx.productVariant.update({ where: { id: line.productVariantId }, data: { stock: { increment: qty } } });
      restored.push({ sku, qty });
    }
    if (requested) {
      for (const sku of wantedBySku.keys())
        if (!lines.some((l) => l.productVariant.sku === sku)) skipped.push({ sku, reason: "not_in_order" });
    }
    await tx.returnRequest.updateMany({
      where: { id: current.id, stockRestoredAt: null },
      data: { stockRestoredAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        action: "return.stock_restored",
        entityType: "Order",
        entityId: current.orderId,
        changes: {
          returnId: current.id,
          restored,
          ...(skipped.length ? { skipped } : {}),
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * The older single route (PATCH status). Kept for receipt and closing; approval, rejection and
   * inspection have their own routes and permission (returns.approve) and are refused here.
   */
  async updateStatus(id: string, status: string, note: string | undefined, actorUserId?: string) {
    if (status === "RECEIVED") return this.transition(id, "receive", { note }, actorUserId);
    if (status === "CLOSED") return this.transition(id, "close", { note }, actorUserId);
    throw fail(
      "Use the inspect, approve or reject action for this change",
      status === "APPROVED" || status === "REJECTED" || status === "INSPECTED"
        ? "RETURN_USE_DECISION_ENDPOINT"
        : "RETURN_INVALID_TRANSITION",
    );
  }
}
