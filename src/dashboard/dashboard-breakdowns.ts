import { Prisma, PrismaClient } from "../generated/prisma/client";
import {
  CONFIRMED_REFUNDS_PER_ORDER_SQL,
  INACTIVE_STATUSES_SQL,
  ORDER_NET_PIASTERS_SQL,
} from "../common/utils/revenue-query";
import { cairoDay, percentChange, ResolvedPeriod, round2 } from "./kpi-period";

type Db = Pick<PrismaClient, "$queryRaw">;

export interface BreakdownItem {
  key: string;
  label: string;
  current: number;
  previous: number;
  /** percent, one decimal; null when the previous period had nothing */
  changePct: number | null;
  /** share of the total in the current period, percent with one decimal (payment split only) */
  sharePct?: number;
}

/** Sold statuses of the existing top-products list (an order that has been confirmed and not cancelled / refunded / expired). */
const SOLD = Prisma.raw(["CONFIRMED", "PROCESSING", "PAID", "SHIPPED", "DELIVERED"].map((s) => `'${s}'`).join(","));
const TOP_N = 5;

/** Cairo calendar days -> exact instants (the database handles daylight saving). The previous window may be cut at the same hour for "today". */
const lower = (d: string) => Prisma.sql`((${d}::date)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'`;
const upperExclusive = (d: string) =>
  Prisma.sql`(((${d}::date) + 1)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC'`;
const window = (from: string, to: string, until?: string) =>
  until
    ? Prisma.sql`o."createdAt" >= ${lower(from)} AND o."createdAt" < ((((${to}::date)::timestamp + ${until}::time) AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC')`
    : Prisma.sql`o."createdAt" >= ${lower(from)} AND o."createdAt" < ${upperExclusive(to)}`;

const item = (key: string, label: string, current: number, previous: number): BreakdownItem => ({
  key,
  label,
  current,
  previous,
  changePct: percentChange(current, previous),
});

async function topProducts(db: Db, p: ResolvedPeriod): Promise<BreakdownItem[]> {
  const q = (from: string, to: string, until?: string) => db.$queryRaw<
    Array<{ id: string; name: string; qty: number }>
  >`
    SELECT pr.id, pr.name, SUM(oi.quantity)::int AS qty
    FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
      JOIN "ProductVariant" v ON v.id = oi."productVariantId" JOIN "Product" pr ON pr.id = v."productId"
    WHERE o."deletedAt" IS NULL AND o.status IN (${SOLD}) AND ${window(from, to, until)}
    GROUP BY pr.id, pr.name`;
  const current = (await q(p.from, p.to)).sort((a, b) => b.qty - a.qty).slice(0, TOP_N);
  if (current.length === 0) return [];
  const prev = new Map((await q(p.previousFrom, p.previousTo, p.previousUntil)).map((r) => [r.id, r.qty]));
  return current.map((r) => item(r.id, r.name, r.qty, prev.get(r.id) ?? 0));
}

async function topCities(db: Db, p: ResolvedPeriod): Promise<BreakdownItem[]> {
  const q = (from: string, to: string, until?: string) => db.$queryRaw<Array<{ region: string; piasters: bigint }>>`
    SELECT COALESCE(NULLIF(regexp_replace(o."shippingCity", '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), '') AS region,
      SUM(${ORDER_NET_PIASTERS_SQL})::bigint AS piasters
    FROM "Order" o LEFT JOIN ${CONFIRMED_REFUNDS_PER_ORDER_SQL} r ON r."orderId" = o.id
    WHERE o."deletedAt" IS NULL AND o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) AND ${window(from, to, until)}
    GROUP BY 1`;
  const current = (await q(p.from, p.to)).sort((a, b) => Number(b.piasters - a.piasters)).slice(0, TOP_N);
  if (current.length === 0) return [];
  const prev = new Map(
    (await q(p.previousFrom, p.previousTo, p.previousUntil)).map((r) => [r.region, Number(r.piasters)]),
  );
  return current.map((r) =>
    item(r.region || "—", r.region || "—", round2(Number(r.piasters) / 100), round2((prev.get(r.region) ?? 0) / 100)),
  );
}

async function paymentSplit(db: Db, p: ResolvedPeriod): Promise<BreakdownItem[]> {
  const q = (from: string, to: string, until?: string) => db.$queryRaw<Array<{ method: string; n: number }>>`
    SELECT o."paymentMethod"::text AS method, COUNT(*)::int AS n
    FROM "Order" o
    WHERE o."deletedAt" IS NULL AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) AND ${window(from, to, until)}
    GROUP BY 1`;
  const current = await q(p.from, p.to);
  if (current.length === 0) return [];
  const prev = new Map((await q(p.previousFrom, p.previousTo, p.previousUntil)).map((r) => [r.method, r.n]));
  const total = current.reduce((s, r) => s + r.n, 0);
  return current
    .sort((a, b) => b.n - a.n)
    .map((r) => ({
      ...item(r.method, r.method, r.n, prev.get(r.method) ?? 0),
      sharePct: Math.round((r.n / total) * 1000) / 10,
    }));
}

/** "Today at a glance": revenue, orders and the time of the last order for the CURRENT Cairo day (not the selected period). */
async function today(db: Db, now: Date) {
  const day = cairoDay(now);
  const rows = await db.$queryRaw<Array<{ piasters: bigint; orders: number; last_at: Date | null }>>`
    SELECT COALESCE(SUM(CASE WHEN o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) THEN ${ORDER_NET_PIASTERS_SQL} ELSE 0 END), 0)::bigint AS piasters,
      (COUNT(*) FILTER (WHERE o.status NOT IN (${INACTIVE_STATUSES_SQL})))::int AS orders,
      MAX(o."createdAt") FILTER (WHERE o.status NOT IN (${INACTIVE_STATUSES_SQL})) AS last_at
    FROM "Order" o LEFT JOIN ${CONFIRMED_REFUNDS_PER_ORDER_SQL} r ON r."orderId" = o.id
    WHERE o."deletedAt" IS NULL AND ${window(day, day)}`;
  const r = rows[0] ?? { piasters: 0n, orders: 0, last_at: null };
  // createdAt is TIMESTAMP WITHOUT TIME ZONE holding UTC: the driver hands it back as that same instant
  return {
    day,
    revenue: round2(Number(r.piasters) / 100),
    orders: r.orders,
    lastOrderAt: r.last_at ? new Date(r.last_at).toISOString() : null,
  };
}

/**
 * D4: top products (units), top cities (net revenue, the ONE revenue definition), payment-method split (active orders) for the period
 * with the previous-period value and change, plus today at a glance. Aggregated in SQL; at most 5 rows per list.
 */
export async function computeBreakdowns(db: Db, p: ResolvedPeriod, now = new Date()) {
  const [products, cities, payments, glance] = await Promise.all([
    topProducts(db, p),
    topCities(db, p),
    paymentSplit(db, p),
    today(db, now),
  ]);
  return {
    timeZone: "Africa/Cairo",
    period: p.period,
    from: p.from,
    to: p.to,
    days: p.days,
    previous: { from: p.previousFrom, to: p.previousTo, ...(p.previousUntil ? { until: p.previousUntil } : {}) },
    topProducts: products,
    topCities: cities,
    paymentSplit: payments,
    today: glance,
    generatedAt: new Date().toISOString(),
  };
}
