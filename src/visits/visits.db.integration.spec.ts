import { createPrismaClient } from "../prisma/client-factory";
import { VisitsService, VISIT_DAILY_RETENTION_DAYS } from "./visits.service";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1";

/** D3 on real PostgreSQL. Fixture days are in 2031 (nothing else writes there). */
describeWithDatabase("VisitsService (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new VisitsService(prisma as never);
  const day = (d: string) => new Date(`${d}T09:00:00Z`);
  const totals = async (d: string) =>
    (await prisma.visitDailyTotals.findUnique({ where: { day: new Date(`${d}T00:00:00Z`) } })) ?? {
      pageViews: 0,
      uniqueVisitors: 0,
    };
  const saved = process.env.JWT_SECRET;
  let n = 0;
  const vid = () => `view-${Date.now()}-${n++}-0123456789`;

  beforeAll(async () => {
    process.env.JWT_SECRET = "integration-secret-0123456789";
    await prisma.$connect();
    await prisma.$executeRaw`DELETE FROM "VisitDaily" WHERE "day" >= '2031-01-01'`;
    await prisma.$executeRaw`DELETE FROM "VisitDailyTotals" WHERE "day" >= '2031-01-01'`;
    await prisma.$executeRaw`DELETE FROM "VisitDedup" WHERE "day" >= '2031-01-01'`;
  });
  afterAll(async () => {
    process.env.JWT_SECRET = saved;
    await prisma.$executeRaw`DELETE FROM "VisitDaily" WHERE "day" >= '2031-01-01'`;
    await prisma.$executeRaw`DELETE FROM "VisitDailyTotals" WHERE "day" >= '2031-01-01'`;
    await prisma.$executeRaw`DELETE FROM "VisitDedup" WHERE "day" >= '2031-01-01'`;
    await prisma.$disconnect();
  });

  it("counts page views, and distinct visitors once per day", async () => {
    const at = day("2031-03-01");
    expect(await service.record({ pageType: "home", referrer: "direct", viewId: vid() }, "198.51.100.1", UA, at)).toBe(
      "counted",
    );
    expect(
      await service.record({ pageType: "product", referrer: "internal", viewId: vid() }, "198.51.100.1", UA, at),
    ).toBe("counted");
    expect(await service.record({ pageType: "home", referrer: "search", viewId: vid() }, "198.51.100.2", UA, at)).toBe(
      "counted",
    );
    expect(await totals("2031-03-01")).toMatchObject({ pageViews: 3, uniqueVisitors: 2 });
    const rows = await prisma.visitDaily.findMany({
      where: { day: new Date("2031-03-01T00:00:00Z") },
      orderBy: [{ pageType: "asc" }, { referrer: "asc" }],
    });
    expect(rows.map((r) => `${r.pageType}/${r.referrer}/${r.visits}`)).toEqual([
      "home/direct/1",
      "home/search/1",
      "product/internal/1",
    ]);
  });

  it("the same page-view id sent twice (a retry) is counted once", async () => {
    const at = day("2031-03-02");
    const id = vid();
    expect(await service.record({ pageType: "home", referrer: "direct", viewId: id }, "198.51.100.3", UA, at)).toBe(
      "counted",
    );
    expect(await service.record({ pageType: "home", referrer: "direct", viewId: id }, "198.51.100.3", UA, at)).toBe(
      "duplicate",
    );
    expect(await totals("2031-03-02")).toMatchObject({ pageViews: 1, uniqueVisitors: 1 });
  });

  it("ten simultaneous identical requests count once", async () => {
    const at = day("2031-03-03");
    const id = vid();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.record({ pageType: "cart", referrer: "direct", viewId: id }, "198.51.100.4", UA, at),
      ),
    );
    expect(results.filter((r) => r === "counted")).toHaveLength(1);
    expect(await totals("2031-03-03")).toMatchObject({ pageViews: 1, uniqueVisitors: 1 });
  });

  it("bots are ignored; one visitor cannot inflate the counts beyond the per-minute cap", async () => {
    const at = day("2031-03-04");
    expect(
      await service.record(
        { pageType: "home", referrer: "direct", viewId: vid() },
        "198.51.100.5",
        "Googlebot/2.1",
        at,
      ),
    ).toBe("ignored");
    const results: string[] = [];
    for (let i = 0; i < 40; i++)
      results.push(
        await service.record({ pageType: "home", referrer: "direct", viewId: vid() }, "198.51.100.6", UA, at),
      );
    expect(results.filter((r) => r === "counted")).toHaveLength(30);
    expect(await totals("2031-03-04")).toMatchObject({ pageViews: 30, uniqueVisitors: 1 });
  });

  it("the stored keys never contain the IP or the browser string, and the same person has different keys on different days", async () => {
    await service.record(
      { pageType: "home", referrer: "direct", viewId: vid() },
      "198.51.100.77",
      UA,
      day("2031-03-05"),
    );
    await service.record(
      { pageType: "home", referrer: "direct", viewId: vid() },
      "198.51.100.77",
      UA,
      day("2031-03-06"),
    );
    const keys = await prisma.visitDedup.findMany({
      where: { kind: "u", day: { in: [new Date("2031-03-05T00:00:00Z"), new Date("2031-03-06T00:00:00Z")] } },
    });
    expect(keys).toHaveLength(2);
    expect(keys[0].key).not.toBe(keys[1].key);
    for (const k of keys) expect(`${k.key}`).not.toMatch(/198|iPhone|Mozilla/);
  });

  it("retention: keys older than 2 days and daily rows older than 400 days are deleted, newer ones stay", async () => {
    await prisma.$executeRaw`INSERT INTO "VisitDedup" ("day","kind","key") VALUES ('2031-04-01','u','old'),('2031-04-09','u','fresh') ON CONFLICT DO NOTHING`;
    const today = "2031-04-10";
    const oldDay = "2029-01-01"; // far older than 400 days before 2031-04-10
    await prisma.$executeRaw`INSERT INTO "VisitDailyTotals" ("day","pageViews","uniqueVisitors") VALUES (${oldDay}::date,5,5),('2031-04-01',7,7) ON CONFLICT DO NOTHING`;
    await prisma.$executeRaw`INSERT INTO "VisitDaily" ("day","pageType","referrer","visits") VALUES (${oldDay}::date,'home','direct',5) ON CONFLICT DO NOTHING`;
    await service.cleanup(today);
    const keys = (
      await prisma.visitDedup.findMany({
        where: { day: { in: [new Date("2031-04-01T00:00:00Z"), new Date("2031-04-09T00:00:00Z")] } },
      })
    ).map((k) => k.key);
    expect(keys).toEqual(["fresh"]);
    expect(await prisma.visitDailyTotals.count({ where: { day: new Date(`${oldDay}T00:00:00Z`) } })).toBe(0);
    expect(await prisma.visitDaily.count({ where: { day: new Date(`${oldDay}T00:00:00Z`) } })).toBe(0);
    expect(await prisma.visitDailyTotals.count({ where: { day: new Date("2031-04-01T00:00:00Z") } })).toBe(1);
    expect(VISIT_DAILY_RETENTION_DAYS).toBe(400);
    await prisma.$executeRaw`DELETE FROM "VisitDailyTotals" WHERE "day" = '2031-04-01'`;
  });

  it("without a server secret nothing is counted", async () => {
    const keep = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "";
    expect(
      await service.record(
        { pageType: "home", referrer: "direct", viewId: vid() },
        "198.51.100.8",
        UA,
        day("2031-03-07"),
      ),
    ).toBe("ignored");
    process.env.JWT_SECRET = keep;
    expect((await totals("2031-03-07")).pageViews).toBe(0);
  });
});
