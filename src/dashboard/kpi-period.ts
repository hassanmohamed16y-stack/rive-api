/**
 * D1: period maths for the dashboard cards. Pure functions, no database. All dates are Africa/Cairo CALENDAR days written as
 * "YYYY-MM-DD"; the database turns them into exact instants (so a Cairo daylight-saving day of 23 or 25 hours is handled there).
 */
export const DASHBOARD_TIME_ZONE = "Africa/Cairo";
export const KPI_PERIODS = ["today", "7d", "30d", "90d", "custom"] as const;
export type KpiPeriod = (typeof KPI_PERIODS)[number];
export const KPI_MAX_DAYS = 366;

export interface ResolvedPeriod {
  period: KpiPeriod;
  from: string;
  to: string;
  days: number;
  previousFrom: string;
  previousTo: string;
  /**
   * R1: set only for "today". The previous period is yesterday up to this Cairo wall-clock time ("HH:MM:SS"), i.e. the SAME elapsed
   * hours, so early in the day the comparison is not a false fall against a whole day.
   */
  previousUntil?: string;
}

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The Cairo calendar day of an instant. */
export function cairoDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: DASHBOARD_TIME_ZONE }).format(at);
}

/** The Cairo wall-clock time of an instant as "HH:MM:SS". */
export function cairoTime(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: DASHBOARD_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "00";
  return `${get("hour")}:${get("minute")}:${get("second")}`;
}

export function isIsoDay(value: string): boolean {
  if (!ISO_DAY.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Calendar-day arithmetic on "YYYY-MM-DD" (UTC dates have no daylight saving, so this is exact). */
export function addDays(day: string, n: number): string {
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetweenInclusive(from: string, to: string): number {
  return Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / DAY_MS) + 1;
}

export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export class KpiPeriodError extends Error {}

/** "7d" = today and the 6 days before it. The previous period has the same length and ends the day before `from`. */
export function resolvePeriod(period: KpiPeriod, now: Date, custom?: { from?: string; to?: string }): ResolvedPeriod {
  const today = cairoDay(now);
  let from: string;
  let to = today;
  switch (period) {
    case "today":
      from = today;
      break;
    case "7d":
      from = addDays(today, -6);
      break;
    case "30d":
      from = addDays(today, -29);
      break;
    case "90d":
      from = addDays(today, -89);
      break;
    case "custom": {
      if (!custom?.from || !custom?.to || !isIsoDay(custom.from) || !isIsoDay(custom.to)) {
        throw new KpiPeriodError("A custom period needs from and to as YYYY-MM-DD");
      }
      if (custom.from > custom.to) throw new KpiPeriodError("from must not be after to");
      if (custom.to > today) throw new KpiPeriodError("to must not be in the future");
      from = custom.from;
      to = custom.to;
      break;
    }
  }
  const days = daysBetweenInclusive(from, to);
  if (days > KPI_MAX_DAYS) throw new KpiPeriodError(`A period is at most ${KPI_MAX_DAYS} days`);
  const previousTo = addDays(from, -1);
  const resolved: ResolvedPeriod = {
    period,
    from,
    to,
    days,
    previousFrom: addDays(previousTo, -(days - 1)),
    previousTo,
  };
  if (period === "today") resolved.previousUntil = cairoTime(now);
  return resolved;
}

/** Percent change from previous to current, one decimal. null when there is nothing to compare with (previous 0) or a value is not finite. */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  const pct = ((current - previous) / Math.abs(previous)) * 100;
  return Number.isFinite(pct) ? Math.round(pct * 10) / 10 : null;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
