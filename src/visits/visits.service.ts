import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { cairoDay, addDays } from "../dashboard/kpi-period";
import { looksLikeBot, MinuteCap, viewKey, visitorKey, type VisitPageType, type VisitReferrer } from "./visit-hash";

export const VISIT_DAILY_RETENTION_DAYS = 400;
export const VISIT_DEDUP_RETENTION_DAYS = 2;

export type VisitResult = "counted" | "duplicate" | "ignored";

@Injectable()
export class VisitsService {
  private readonly logger = new Logger(VisitsService.name);
  private readonly cap = new MinuteCap();
  private lastCleanupDay = "";

  constructor(private readonly prisma: PrismaService) {}

  /** The key material comes from JWT_SECRET (never leaves the server). Without a secret the counter is simply off. */
  private secret(): string | null {
    const s = (process.env.JWT_SECRET ?? "").trim();
    return s.length >= 16 ? s : null;
  }

  async record(
    input: { pageType: VisitPageType; referrer: VisitReferrer; viewId: string },
    ip: string | undefined,
    userAgent: string | undefined,
    now = new Date(),
  ): Promise<VisitResult> {
    const secret = this.secret();
    if (!secret || looksLikeBot(userAgent)) return "ignored";
    const day = cairoDay(now);
    const visitor = visitorKey(secret, day, ip ?? "", userAgent ?? "");
    if (!this.cap.allow(visitor, now.getTime())) return "ignored";
    const view = viewKey(secret, day, input.viewId);

    const result = await this.prisma.$transaction(async (tx) => {
      const viewNew = await tx.$executeRaw`
        INSERT INTO "VisitDedup" ("day", "kind", "key") VALUES (${day}::date, 'w', ${view}) ON CONFLICT DO NOTHING`;
      if (viewNew === 0) return "duplicate" as const;
      const visitorNew = await tx.$executeRaw`
        INSERT INTO "VisitDedup" ("day", "kind", "key") VALUES (${day}::date, 'u', ${visitor}) ON CONFLICT DO NOTHING`;
      const unique = visitorNew > 0 ? 1 : 0;
      await tx.$executeRaw`
        INSERT INTO "VisitDaily" ("day", "pageType", "referrer", "visits") VALUES (${day}::date, ${input.pageType}, ${input.referrer}, 1)
        ON CONFLICT ("day", "pageType", "referrer") DO UPDATE SET "visits" = "VisitDaily"."visits" + 1`;
      await tx.$executeRaw`
        INSERT INTO "VisitDailyTotals" ("day", "pageViews", "uniqueVisitors") VALUES (${day}::date, 1, ${unique})
        ON CONFLICT ("day") DO UPDATE SET "pageViews" = "VisitDailyTotals"."pageViews" + 1,
          "uniqueVisitors" = "VisitDailyTotals"."uniqueVisitors" + ${unique}`;
      return "counted" as const;
    });
    void this.cleanupOncePerDay(day);
    return result;
  }

  /** Retention: the keys of past days after 2 days, the daily counts after 400 days. Runs at most once a day per process. */
  async cleanupOncePerDay(today: string): Promise<void> {
    if (this.lastCleanupDay === today) return;
    this.lastCleanupDay = today;
    try {
      await this.cleanup(today);
    } catch (error) {
      this.lastCleanupDay = "";
      this.logger.warn(`Visit cleanup failed: ${String(error)}`);
    }
  }

  async cleanup(today: string): Promise<{ keys: number; days: number }> {
    const keys = await this.prisma
      .$executeRaw`DELETE FROM "VisitDedup" WHERE "day" < ${addDays(today, -VISIT_DEDUP_RETENTION_DAYS)}::date`;
    const cut = addDays(today, -VISIT_DAILY_RETENTION_DAYS);
    const a = await this.prisma.$executeRaw`DELETE FROM "VisitDaily" WHERE "day" < ${cut}::date`;
    const b = await this.prisma.$executeRaw`DELETE FROM "VisitDailyTotals" WHERE "day" < ${cut}::date`;
    return { keys, days: Math.max(a, b) };
  }
}
