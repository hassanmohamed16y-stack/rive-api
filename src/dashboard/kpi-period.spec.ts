import {
  addDays,
  cairoDay,
  daysBetweenInclusive,
  eachDay,
  isIsoDay,
  KpiPeriodError,
  percentChange,
  resolvePeriod,
} from "./kpi-period";

describe("D1 kpi-period (pure)", () => {
  it("cairoDay uses the Cairo calendar day: 21:59:59Z is still today, 22:00:00Z is tomorrow (winter, UTC+2)", () => {
    expect(cairoDay(new Date("2026-01-10T21:59:59Z"))).toBe("2026-01-10");
    expect(cairoDay(new Date("2026-01-10T22:00:00Z"))).toBe("2026-01-11");
  });
  it("cairoDay in summer time (UTC+3): 20:59:59Z is still today, 21:00:00Z is tomorrow", () => {
    expect(cairoDay(new Date("2026-07-10T20:59:59Z"))).toBe("2026-07-10");
    expect(cairoDay(new Date("2026-07-10T21:00:00Z"))).toBe("2026-07-11");
  });
  it("calendar arithmetic crosses month, year and leap days", () => {
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetweenInclusive("2026-01-01", "2026-01-31")).toBe(31);
    expect(eachDay("2026-02-27", "2026-03-02")).toEqual(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
  });
  it("isIsoDay rejects impossible dates", () => {
    expect(isIsoDay("2026-02-30")).toBe(false);
    expect(isIsoDay("2026-2-3")).toBe(false);
    expect(isIsoDay("2026-02-28")).toBe(true);
  });

  const now = new Date("2026-06-15T10:00:00Z"); // Cairo 2026-06-15
  it("7d / 30d / 90d end today and the previous period has the same length right before it", () => {
    for (const [name, n] of [
      ["7d", 7],
      ["30d", 30],
      ["90d", 90],
    ] as const) {
      const p = resolvePeriod(name, now);
      expect(p.to).toBe("2026-06-15");
      expect(p.days).toBe(n);
      expect(daysBetweenInclusive(p.from, p.to)).toBe(n);
      expect(daysBetweenInclusive(p.previousFrom, p.previousTo)).toBe(n);
      expect(addDays(p.previousTo, 1)).toBe(p.from);
    }
  });
  it("today compares with yesterday (up to the same hour)", () => {
    expect(resolvePeriod("today", now)).toMatchObject({
      from: "2026-06-15",
      to: "2026-06-15",
      days: 1,
      previousFrom: "2026-06-14",
      previousTo: "2026-06-14",
    });
  });
  it("R1: today carries the Cairo time of now as the cut-off of yesterday; other periods carry none", () => {
    expect(resolvePeriod("today", now).previousUntil).toBe("13:00:00"); // 10:00Z in summer = 13:00 Cairo
    expect(resolvePeriod("today", new Date("2026-01-10T21:59:59Z")).previousUntil).toBe("23:59:59");
    expect(resolvePeriod("today", new Date("2026-01-10T22:00:00Z")).previousUntil).toBe("00:00:00");
    expect(resolvePeriod("7d", now).previousUntil).toBeUndefined();
    expect(resolvePeriod("custom", now, { from: "2026-06-01", to: "2026-06-01" }).previousUntil).toBeUndefined();
  });
  it("just after Cairo midnight the new day has started although UTC is still the old day", () => {
    expect(resolvePeriod("today", new Date("2026-01-10T22:00:01Z")).from).toBe("2026-01-11");
  });
  it("custom needs valid, ordered, non-future dates and at most 366 days", () => {
    expect(resolvePeriod("custom", now, { from: "2026-06-01", to: "2026-06-10" }).days).toBe(10);
    const bad: Array<[string | undefined, string | undefined]> = [
      [undefined, "2026-06-10"],
      ["2026-06-10", "2026-06-01"],
      ["2026-06-01", "2026-06-16"],
      ["2026-02-30", "2026-03-01"],
      ["2024-01-01", "2026-06-10"],
    ];
    for (const [from, to] of bad) expect(() => resolvePeriod("custom", now, { from, to })).toThrow(KpiPeriodError);
  });
  it("percentChange: null with no previous, never NaN / Infinity, one decimal, signed", () => {
    expect(percentChange(50, 0)).toBeNull();
    expect(percentChange(0, 0)).toBeNull();
    expect(percentChange(NaN, 5)).toBeNull();
    expect(percentChange(5, Infinity)).toBeNull();
    expect(percentChange(150, 100)).toBe(50);
    expect(percentChange(50, 100)).toBe(-50);
    expect(percentChange(100, 100)).toBe(0);
    expect(percentChange(0, 100)).toBe(-100);
    expect(percentChange(1, 3)).toBe(-66.7);
  });
});
