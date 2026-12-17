import { Injectable } from "@nestjs/common";
import { Prisma, RefundStatus } from "../generated/prisma/client";
import { buildPaginationMeta, resolvePagination } from "../common/utils/pagination";
import { REFUND_JOURNAL, REFUND_STALE_PENDING_MS, REFUND_STALE_PROCESSING_MS } from "../payment/paymob.service";
import { PrismaService } from "../prisma/prisma.service";
import { ListRefundsQueryDto } from "./dto/list-refunds-query.dto";

/** Why a refund needs a person; null when it does not. */
export type RefundReviewReason = "UNKNOWN_OUTCOME" | "STALE_PENDING" | "STALE_PROCESSING" | null;

export interface RefundHistoryEntry {
  action: string;
  at: string;
  actor: { id: string; fullName: string } | null;
  manual: boolean;
  outcome?: string;
  note?: string;
  paymobReference?: string;
  reason?: string;
  httpStatus?: number;
  error?: string;
}

export interface AdminRefundView {
  id: string;
  orderId: string;
  orderNumber: string;
  status: RefundStatus;
  amountCents: number;
  amount: string;
  currency: "EGP";
  paymobTransactionId: string;
  paymobRefundId: string | null;
  failureReason: string | null;
  requiresManualReview: boolean;
  reviewReason: RefundReviewReason;
  /** Backfilled from the Phase 2A journal (the order was set REFUNDED when claimed). */
  legacy: boolean;
  requestedBy: { id: string; fullName: string } | null;
  createdAt: string;
  updatedAt: string;
  processingAt: string | null;
  completedAt: string | null;
  history: RefundHistoryEntry[];
  /** RIV-REV-022: true when more journal entries exist for this order than were scanned; the history shown may be incomplete. */
  historyTruncated: boolean;
}

const FOR_ORDER_LIMIT = 50;
const HISTORY_PAGE = 500;
const HISTORY_MAX_ENTRIES = 10000;

const REFUND_SELECT = {
  id: true,
  orderId: true,
  status: true,
  amountCents: true,
  paymobTransactionId: true,
  paymobRefundId: true,
  failureReason: true,
  createdAt: true,
  updatedAt: true,
  processingAt: true,
  completedAt: true,
  order: { select: { orderNumber: true } },
  requestedBy: { select: { id: true, fullName: true } },
} satisfies Prisma.RefundSelect;

type RefundRow = Prisma.RefundGetPayload<{ select: typeof REFUND_SELECT }>;

const JOURNAL_ACTIONS = Object.values(REFUND_JOURNAL);
const TEXT_MAX = 300;

const str = (v: unknown, max = TEXT_MAX): string | undefined =>
  typeof v === "string" && v ? v.slice(0, max) : undefined;

/** UNKNOWN, or PENDING / PROCESSING older than the crash-recovery windows (also used by the dashboard "needs attention" block). */
export function refundsNeedingReviewWhere(now: Date): Prisma.RefundWhereInput {
  return {
    OR: [
      { status: RefundStatus.UNKNOWN },
      { status: RefundStatus.PENDING, createdAt: { lt: new Date(now.getTime() - REFUND_STALE_PENDING_MS) } },
      { status: RefundStatus.PROCESSING, processingAt: { lt: new Date(now.getTime() - REFUND_STALE_PROCESSING_MS) } },
    ],
  };
}

/**
 * Read model for the "refunds to check" screen and the order page. Only what an admin needs to
 * check a refund in Paymob: no customer contact data, no secrets, no raw provider payloads.
 */
@Injectable()
export class RefundsService {
  constructor(private readonly prisma: PrismaService) {}

  /** UNKNOWN, or PENDING / PROCESSING older than the crash-recovery windows. */
  private needsReviewWhere(now: Date): Prisma.RefundWhereInput {
    return refundsNeedingReviewWhere(now);
  }

  private reviewReason(r: Pick<RefundRow, "status" | "createdAt" | "processingAt">, now: Date): RefundReviewReason {
    if (r.status === RefundStatus.UNKNOWN) return "UNKNOWN_OUTCOME";
    if (r.status === RefundStatus.PENDING && r.createdAt.getTime() < now.getTime() - REFUND_STALE_PENDING_MS)
      return "STALE_PENDING";
    if (
      r.status === RefundStatus.PROCESSING &&
      r.processingAt !== null &&
      r.processingAt.getTime() < now.getTime() - REFUND_STALE_PROCESSING_MS
    ) {
      return "STALE_PROCESSING";
    }
    return null;
  }

  async list(query: ListRefundsQueryDto, now = new Date()) {
    const { page, limit, skip, take } = resolvePagination(query);
    const where: Prisma.RefundWhereInput = {
      ...(query.status?.length ? { status: { in: query.status } } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(query.needsReview ? this.needsReviewWhere(now) : {}),
    };
    const sort = query.sort ?? "updatedAt";
    const direction = query.order ?? "desc";
    const [rows, total] = await Promise.all([
      this.prisma.refund.findMany({
        where,
        select: REFUND_SELECT,
        // id as a tie-breaker keeps pages stable (no row twice, none skipped)
        orderBy: [{ [sort]: direction }, { id: direction }],
        skip,
        take,
      }),
      this.prisma.refund.count({ where }),
    ]);
    return { data: await this.withHistory(rows, now), meta: buildPaginationMeta(page, limit, total) };
  }

  /** Counts per state and how many need a person (for the navigation badge). */
  async summary(now = new Date()) {
    const [groups, needsReview] = await Promise.all([
      this.prisma.refund.groupBy({ by: ["status"], _count: { _all: true } }),
      this.prisma.refund.count({ where: this.needsReviewWhere(now) }),
    ]);
    const counts = Object.fromEntries(Object.values(RefundStatus).map((s) => [s, 0])) as Record<RefundStatus, number>;
    for (const g of groups) counts[g.status] = g._count._all;
    return { counts, needsReview };
  }

  /** Refund attempts of one order, newest first (order detail page). `hasMore` is true when the order has more than `FOR_ORDER_LIMIT` (RIV-REV-022). */
  async forOrder(orderId: string, now = new Date()) {
    const page = await this.forOrderPage(orderId, now);
    return page.items;
  }

  async forOrderPage(orderId: string, now = new Date()): Promise<{ items: AdminRefundView[]; hasMore: boolean }> {
    const rows = await this.prisma.refund.findMany({
      where: { orderId },
      select: REFUND_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: FOR_ORDER_LIMIT + 1,
    });
    const hasMore = rows.length > FOR_ORDER_LIMIT;
    return { items: await this.withHistory(rows.slice(0, FOR_ORDER_LIMIT), now), hasMore };
  }

  private async withHistory(rows: RefundRow[], now: Date): Promise<AdminRefundView[]> {
    if (rows.length === 0) return [];
    const orderIds = [...new Set(rows.map((r) => r.orderId))];
    // RIV-REV-022: read the journal in keyset pages up to a hard ceiling instead of silently cutting it at 1000 entries.
    const entries: Array<{
      id: string;
      action: string;
      createdAt: Date;
      entityId: string;
      changes: Prisma.JsonValue;
      user: { id: string; fullName: string } | null;
    }> = [];
    let historyTruncated = false;
    let after: string | undefined;
    for (;;) {
      const page = await this.prisma.auditLog.findMany({
        where: { entityType: "Order", entityId: { in: orderIds }, action: { in: JOURNAL_ACTIONS } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: HISTORY_PAGE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: {
          id: true,
          action: true,
          createdAt: true,
          entityId: true,
          changes: true,
          user: { select: { id: true, fullName: true } },
        },
      });
      entries.push(...page);
      if (page.length < HISTORY_PAGE) break;
      if (entries.length >= HISTORY_MAX_ENTRIES) {
        historyTruncated = true;
        break;
      }
      after = page[page.length - 1].id;
    }
    return rows.map((r) => {
      const legacy = r.id.startsWith("legacy_");
      const history: RefundHistoryEntry[] = entries
        .filter((e) => {
          if (e.entityId !== r.orderId) return false;
          const c = (e.changes ?? {}) as Record<string, unknown>;
          // Entries name their refund since Phase 2C; legacy rows own the order's older entries.
          return c.refundId === r.id || (legacy && c.refundId === undefined);
        })
        .map((e) => {
          const c = (e.changes ?? {}) as Record<string, unknown>;
          return {
            action: e.action,
            at: e.createdAt.toISOString(),
            actor: e.user ? { id: e.user.id, fullName: e.user.fullName } : null,
            manual: c.manual === true,
            outcome: str(c.outcome, 20),
            note: str(c.note, 500),
            paymobReference: str(c.paymobReference, 64) ?? str(c.paymobRefundId, 64),
            reason: str(c.reason, 100),
            httpStatus: typeof c.httpStatus === "number" ? c.httpStatus : undefined,
            error: str(c.error),
          };
        });
      const reviewReason = this.reviewReason(r, now);
      return {
        id: r.id,
        orderId: r.orderId,
        orderNumber: r.order.orderNumber,
        status: r.status,
        amountCents: r.amountCents,
        amount: (r.amountCents / 100).toFixed(2),
        currency: "EGP",
        paymobTransactionId: r.paymobTransactionId,
        paymobRefundId: r.paymobRefundId,
        failureReason: r.failureReason,
        requiresManualReview: reviewReason !== null,
        reviewReason,
        legacy,
        requestedBy: r.requestedBy ? { id: r.requestedBy.id, fullName: r.requestedBy.fullName } : null,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        processingAt: r.processingAt?.toISOString() ?? null,
        completedAt: r.completedAt?.toISOString() ?? null,
        history,
        historyTruncated,
      };
    });
  }
}
