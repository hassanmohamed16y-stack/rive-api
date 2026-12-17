import { Prisma, PrismaClient } from "../generated/prisma/client";
import {
  CONFIRMED_REFUNDS_PER_ORDER_SQL,
  INACTIVE_STATUSES_SQL,
  ORDER_NET_PIASTERS_SQL,
} from "../common/utils/revenue-query";
import { eachDay, percentChange, ResolvedPeriod, round2 } from "./kpi-period";

type Db = Pick<PrismaClient, "$queryRaw" | "productVariant">;

export interface KpiPoint {
  date: string;
  value: number | null;
}
export interface KpiMetric {
  current: number | null;
  previous: number | null;
  /** percent, one decimal; null when the previous period has nothing to compare with */
  changePct: number | null;
  series: KpiPoint[];
}

interface DayRow {
  day: string;
  active_orders: number;
  paid_orders: number;
  piasters: bigint;
  cancelled: number;
  considered: number;
}
interface Totals {
  activeOrders: number;
  paidOrders: number;
  piasters: number;
  cancelled: number;
  considered: number;
}

const zero = (): Totals => ({ activeOrders: 0, paidOrders: 0, piasters: 0, cancelled: 0, considered: 0 });
const add = (t: Totals, r: DayRow) => {
  t.activeOrders += r.active_orders;
  t.paidOrders += r.paid_orders;
  t.piasters += Number(r.piasters);
  t.cancelled += r.cancelled;
  t.considered += r.considered;
};
const revenue = (t: Totals) => round2(t.piasters / 100);
const aov = (t: Totals): number | null => (t.paidOrders > 0 ? round2(t.piasters / 100 / t.paidOrders) : null);
const cancelRate = (t: Totals): number | null => (t.considered > 0 ? round2((t.cancelled / t.considered) * 100) : null);

function metric(cur: number | null, prev: number | null, series: KpiPoint[]): KpiMetric {
  return {
    current: cur,
    previous: prev,
    changePct: cur !== null && prev !== null ? percentChange(cur, prev) : null,
    series,
  };
}

/**
 * D1: per-metric current value, previous-period value, percent change and a zero-filled daily series. Everything comes from
 * two SQL statements that group by Africa/Cairo day (orders; first orders of customers) plus one count (low stock). Revenue uses the
 * ONE revenue definition (paid, active, minus confirmed refunds) through the shared SQL fragments: no second definition here.
 *
 * "createdAt" is TIMESTAMP WITHOUT TIME ZONE holding UTC, so the Cairo day is (ts AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Cairo' and the
 * period bounds are converted the other way: both are independent of the database session time zone.
 *
 * Definitions: orders = active orders created in the period (not cancelled / expired / refunded, not deleted); average order value =
 * revenue / paid active orders; new customers = customers whose FIRST order was placed in the period (a customer is the signed-in user,
 * else the shipping phone: shoppers are guests); cancelled rate = (cancelled + refunded) / all orders except expired.
 * Low stock is a snapshot of now, so it has no previous value or series.
 */
export async function computeKpis(db: Db, p: ResolvedPeriod, lowStockThreshold = 5) {
  // R1: for "today" the previous day only counts up to the same Cairo wall-clock time.
  const previousCut = p.previousUntil
    ? Prisma.sql`AND (o."createdAt" >= (((${p.to}::date)::timestamp) AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'
        OR o."createdAt" < ((((${p.previousTo}::date)::timestamp + ${p.previousUntil}::time) AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'))`
    : Prisma.empty;
  const rows = await db.$queryRaw<DayRow[]>`
    SELECT to_char((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD') AS day,
      (COUNT(*) FILTER (WHERE o.status NOT IN (${INACTIVE_STATUSES_SQL})))::int AS active_orders,
      (COUNT(*) FILTER (WHERE o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL})))::int AS paid_orders,
      COALESCE(SUM(CASE WHEN o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) THEN ${ORDER_NET_PIASTERS_SQL} ELSE 0 END), 0)::bigint AS piasters,
      (COUNT(*) FILTER (WHERE o.status IN ('CANCELLED', 'REFUNDED')))::int AS cancelled,
      (COUNT(*) FILTER (WHERE o.status <> 'EXPIRED'))::int AS considered
    FROM "Order" o LEFT JOIN ${CONFIRMED_REFUNDS_PER_ORDER_SQL} r ON r."orderId" = o.id
    WHERE o."deletedAt" IS NULL
      AND o."createdAt" >= ((${p.previousFrom}::date)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'
      AND o."createdAt" < (((${p.to}::date) + 1)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'
      ${previousCut}
    GROUP BY 1`;

  const newCustomerRows = await db.$queryRaw<Array<{ day: string; n: number }>>`
    SELECT to_char((first_at AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
    FROM (
      SELECT MIN(o."createdAt") AS first_at
      FROM "Order" o
      WHERE o."deletedAt" IS NULL AND o.status <> 'EXPIRED' AND COALESCE(o."userId", o."shippingPhone") IS NOT NULL
      GROUP BY COALESCE(o."userId", o."shippingPhone")
    ) f
    WHERE first_at >= ((${p.previousFrom}::date)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'
      AND first_at < (((${p.to}::date) + 1)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'
      ${
        p.previousUntil
          ? Prisma.sql`AND (first_at >= (((${p.to}::date)::timestamp) AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'
        OR first_at < ((((${p.previousTo}::date)::timestamp + ${p.previousUntil}::time) AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'))`
          : Prisma.empty
      }
    GROUP BY 1`;

  const lowStock = await db.productVariant.count({
    where: { stock: { lte: lowStockThreshold }, product: { deletedAt: null } },
  });

  const byDay = new Map(rows.map((r) => [r.day, r]));
  const newByDay = new Map(newCustomerRows.map((r) => [r.day, r.n]));
  const currentTotals = zero();
  const previousTotals = zero();
  for (const d of eachDay(p.from, p.to)) {
    const r = byDay.get(d);
    if (r) add(currentTotals, r);
  }
  for (const d of eachDay(p.previousFrom, p.previousTo)) {
    const r = byDay.get(d);
    if (r) add(previousTotals, r);
  }
  const sumNew = (from: string, to: string) => eachDay(from, to).reduce((s, d) => s + (newByDay.get(d) ?? 0), 0);

  const series = (pick: (t: Totals) => number | null): KpiPoint[] =>
    eachDay(p.from, p.to).map((d) => {
      const r = byDay.get(d);
      const t = zero();
      if (r) add(t, r);
      return { date: d, value: pick(t) };
    });

  const metrics = {
    revenue: metric(revenue(currentTotals), revenue(previousTotals), series(revenue)),
    orders: metric(
      currentTotals.activeOrders,
      previousTotals.activeOrders,
      series((t) => t.activeOrders),
    ),
    averageOrderValue: metric(aov(currentTotals), aov(previousTotals), series(aov)),
    newCustomers: metric(
      sumNew(p.from, p.to),
      sumNew(p.previousFrom, p.previousTo),
      eachDay(p.from, p.to).map((d) => ({ date: d, value: newByDay.get(d) ?? 0 })),
    ),
    cancelledRate: metric(cancelRate(currentTotals), cancelRate(previousTotals), series(cancelRate)),
    lowStock: { current: lowStock, previous: null, changePct: null, series: [] } as KpiMetric,
  };

  return {
    timeZone: "Africa/Cairo",
    period: p.period,
    from: p.from,
    to: p.to,
    days: p.days,
    previous: { from: p.previousFrom, to: p.previousTo, ...(p.previousUntil ? { until: p.previousUntil } : {}) },
    metrics,
    generatedAt: new Date().toISOString(),
  };
}

export type DashboardKpis = Awaited<ReturnType<typeof computeKpis>>;
