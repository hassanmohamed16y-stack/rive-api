import { PrismaClient } from "../generated/prisma/client";
import { computeKpis, KpiMetric, KpiPoint } from "./dashboard-kpis";
import { eachDay, percentChange, ResolvedPeriod, round2 } from "./kpi-period";

type Db = Pick<PrismaClient, "$queryRaw" | "productVariant">;

/** Below this many counted visitors in the period no conversion rate is shown (a rate over a handful of visitors misleads). */
export const MIN_VISITORS_FOR_RATE = 100;
/** A day with fewer visitors than this has no point on the conversion trend line. */
const MIN_VISITORS_FOR_DAY_POINT = 10;

interface DayRow {
  day: string;
  page_views: number;
  unique_visitors: number;
}

/**
 * D3: visitors, page views and conversion rate for the dashboard card, with the same previous-period comparison and daily series as D1.
 * "Visitor" = one distinct anonymous daily key, counted only for shoppers who accepted analytics (consent); orders are ALL active orders
 * (same definition as the orders card). So the rate is orders / consenting visitors and reads HIGHER than the true shop-wide rate; the card says so.
 * For "today" no previous value is given: the visit counts are per day and cannot be cut at the same hour like the orders can.
 */
export async function computeVisitStats(db: Db, p: ResolvedPeriod) {
  const rows = await db.$queryRaw<DayRow[]>`
    SELECT to_char("day", 'YYYY-MM-DD') AS day, "pageViews"::int AS page_views, "uniqueVisitors"::int AS unique_visitors
    FROM "VisitDailyTotals" WHERE "day" >= ${p.previousFrom}::date AND "day" <= ${p.to}::date`;
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const kpis = await computeKpis(db, p);
  const ordersByDay = new Map(kpis.metrics.orders.series.map((s) => [s.date, s.value ?? 0]));
  const showPrevious = p.period !== "today";

  const sum = (from: string, to: string, pick: (r: DayRow) => number) =>
    eachDay(from, to).reduce((s, d) => s + (byDay.get(d) ? pick(byDay.get(d)!) : 0), 0);
  const visitors = sum(p.from, p.to, (r) => r.unique_visitors);
  const views = sum(p.from, p.to, (r) => r.page_views);
  const prevVisitors = showPrevious ? sum(p.previousFrom, p.previousTo, (r) => r.unique_visitors) : null;
  const prevViews = showPrevious ? sum(p.previousFrom, p.previousTo, (r) => r.page_views) : null;

  const rate = (orders: number, v: number): number | null =>
    v >= MIN_VISITORS_FOR_RATE ? round2((orders / v) * 100) : null;
  const orders = kpis.metrics.orders.current ?? 0;
  const prevOrders = kpis.metrics.orders.previous ?? 0;
  const currentRate = rate(orders, visitors);
  const previousRate = prevVisitors === null ? null : rate(prevOrders, prevVisitors);

  const series = (pick: (r: DayRow | undefined, d: string) => number | null): KpiPoint[] =>
    eachDay(p.from, p.to).map((d) => ({ date: d, value: pick(byDay.get(d), d) }));
  const metric = (cur: number | null, prev: number | null, s: KpiPoint[]): KpiMetric => ({
    current: cur,
    previous: prev,
    changePct: cur !== null && prev !== null ? percentChange(cur, prev) : null,
    series: s,
  });

  return {
    timeZone: "Africa/Cairo",
    period: p.period,
    from: p.from,
    to: p.to,
    days: p.days,
    previous: showPrevious ? { from: p.previousFrom, to: p.previousTo } : null,
    /** counted visitors only (analytics consent); see the privacy document */
    consentOnly: true,
    minVisitorsForRate: MIN_VISITORS_FOR_RATE,
    enoughData: visitors >= MIN_VISITORS_FOR_RATE,
    metrics: {
      visitors: metric(
        visitors,
        prevVisitors,
        series((r) => r?.unique_visitors ?? 0),
      ),
      pageViews: metric(
        views,
        prevViews,
        series((r) => r?.page_views ?? 0),
      ),
      conversionRate: metric(
        currentRate,
        previousRate,
        series((r, d) =>
          r && r.unique_visitors >= MIN_VISITORS_FOR_DAY_POINT
            ? round2(((ordersByDay.get(d) ?? 0) / r.unique_visitors) * 100)
            : null,
        ),
      ),
    },
    generatedAt: new Date().toISOString(),
  };
}
