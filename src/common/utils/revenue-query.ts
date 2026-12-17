import { OrderStatus, PaymentStatus, Prisma, PrismaClient, RefundStatus } from "../../generated/prisma/client";
import { INACTIVE_ORDER_STATUSES } from "./financial-policy";

/**
 * The database side of the ONE revenue definition in financial-policy.ts (P4-NEW-2..6): orders that are ACTIVE and PAID, minus the
 * CONFIRMED refunds of those orders. Cancelled-and-paid (manual settlement), expired and refunded orders are not revenue.
 */
export const REVENUE_ORDER_WHERE: Prisma.OrderWhereInput = {
  paymentStatus: PaymentStatus.PAID,
  status: { notIn: [...INACTIVE_ORDER_STATUSES] as OrderStatus[] },
};

/** The inactive statuses as SQL literals (constants of this file's policy, never user input). */
export const INACTIVE_STATUSES_SQL = Prisma.raw(INACTIVE_ORDER_STATUSES.map((s) => `'${s}'`).join(","));

/**
 * SQL fragment: confirmed refunds summed per order (piasters). LEFT JOIN it as `r` on r."orderId" = o.id.
 * P5: the reports aggregate in the database; they used to load every order and pass every id in an IN (...) list, which fails above
 * 32,767 ids (PostgreSQL bind-variable limit) and moves hundreds of thousands of rows into Node.
 */
export const CONFIRMED_REFUNDS_PER_ORDER_SQL = Prisma.sql`(SELECT "orderId", SUM("amountCents")::bigint AS cents FROM "Refund" WHERE status = 'CONFIRMED' GROUP BY "orderId")`;

/** SQL expression: the net revenue (piasters) one order `o` (joined with refunds `r`) contributes. Same rule as orderNetRevenuePiasters(). */
export const ORDER_NET_PIASTERS_SQL = Prisma.sql`(ROUND(o."totalAmount" * 100) - LEAST(GREATEST(COALESCE(r.cents, 0), 0), ROUND(o."totalAmount" * 100)))`;

type RevenueDb = Pick<PrismaClient, "$queryRaw">;

/** Revenue (EGP, two decimals) and the number of orders that count, computed by the database. `since` limits it to orders created from then on. */
export async function netRevenue(
  db: RevenueDb,
  opts?: { since?: Date },
): Promise<{ revenue: number; orders: number; refunded: number }> {
  const since = opts?.since ? Prisma.sql`AND o."createdAt" >= ${opts.since}` : Prisma.empty;
  const [gross] = await db.$queryRaw<Array<{ orders: number; gross: bigint }>>`
    SELECT COUNT(*)::int AS orders, COALESCE(SUM(ROUND(o."totalAmount" * 100)), 0)::bigint AS gross
    FROM "Order" o
    WHERE o."deletedAt" IS NULL AND o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) ${since}`;
  const [refunds] = await db.$queryRaw<Array<{ cents: bigint }>>`
    SELECT COALESCE(SUM(f."amountCents"), 0)::bigint AS cents
    FROM "Refund" f JOIN "Order" o ON o.id = f."orderId"
    WHERE f.status = 'CONFIRMED' AND o."deletedAt" IS NULL AND o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) ${since}`;
  const grossPiasters = Number(gross.gross);
  const refundedPiasters = Math.min(Number(refunds.cents), grossPiasters);
  return {
    revenue: (grossPiasters - refundedPiasters) / 100,
    orders: gross.orders,
    refunded: refundedPiasters / 100,
  };
}

/** Confirmed refunds per order (piasters) for these orders; orders without a refund are absent. Chunked: one statement cannot bind more than 32,767 values. */
export async function confirmedRefundsByOrder(
  db: Pick<PrismaClient, "refund">,
  orderIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const CHUNK = 10_000;
  for (let i = 0; i < orderIds.length; i += CHUNK) {
    const groups = await db.refund.groupBy({
      by: ["orderId"],
      where: { orderId: { in: orderIds.slice(i, i + CHUNK) }, status: RefundStatus.CONFIRMED },
      _sum: { amountCents: true },
    });
    for (const g of groups) out.set(g.orderId, (out.get(g.orderId) ?? 0) + (g._sum.amountCents ?? 0));
  }
  return out;
}
