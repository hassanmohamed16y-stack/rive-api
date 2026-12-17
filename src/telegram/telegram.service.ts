import { createHash } from "crypto";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { OrderStatus, PaymentMethod, Prisma } from "../generated/prisma/client";
import {
  CONFIRMED_REFUNDS_SELECT,
  isActiveOrder,
  summarizeFinancials,
  withRefundTotals,
} from "../common/utils/financial-policy";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import {
  DayStats,
  TELEGRAM_EVENT_TYPES,
  cairoDate,
  cairoDayRange,
  formatDailyReport,
  formatEvent,
} from "./telegram.format";

/**
 * Owner notifications on Telegram, sent straight from the backend (no n8n).
 *
 * - Reads events the store already records in AgentOutbox (orders, payments,
 *   stock, admin logins) and sends each one once to the owner's chat.
 * - Daily report at night, computed from the orders table.
 * - A tiny bot: the owner can ask "حاله" or "مبيعات النهارده".
 *
 * Switched on only when TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID are set.
 * Never throws into business code.
 */

const REQUEST_TIMEOUT_MS = 10_000;
const LOOKBACK_MS = 2 * 60 * 60_000; // events older than 2 h are not announced
const MAX_ATTEMPTS = 5;
const LEASE_MS = 5 * 60_000;

type PendingRow = { id: string; type: string; payload: Prisma.JsonValue };

export type TelegramDispatchSummary = {
  enabled: boolean;
  sent: number;
  skipped: number;
  failed: number;
};

@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);

  /** A closing/opening request waiting for the owner's "تأكيد" (kept in memory; a restart just cancels it). */
  private pendingAction: { action: "close" | "open"; at: number } | null = null;
  private static readonly CONFIRM_WINDOW_MS = 2 * 60_000;

  /** P2b-S2-16: at most one "stranger" alert per window; the attempts in between are only counted. */
  private static readonly STRANGER_ALERT_WINDOW_MS = 10 * 60_000;
  private lastStrangerAlertAt = 0;
  private suppressedStrangerMessages = 0;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly settings?: SettingsService,
  ) {}

  isEnabled(): boolean {
    return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_OWNER_CHAT_ID);
  }

  private ownerChatId(): string {
    return String(process.env.TELEGRAM_OWNER_CHAT_ID ?? "").trim();
  }

  /** Secret Telegram echoes back on every webhook call; derived from the bot token. */
  webhookSecret(): string {
    return createHash("sha256")
      .update(`rive-telegram-webhook:${process.env.TELEGRAM_BOT_TOKEN ?? ""}`)
      .digest("hex")
      .slice(0, 48);
  }

  private async api(method: string, body: Record<string, unknown>): Promise<any> {
    const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json: any = await response.json().catch(() => ({}));
    if (!response.ok || json?.ok === false) {
      // Never log the URL: it contains the bot token.
      throw new Error(`Telegram ${method} failed: HTTP ${response.status} ${json?.description ?? ""}`.trim());
    }
    return json?.result;
  }

  async sendToOwner(text: string): Promise<void> {
    await this.api("sendMessage", {
      chat_id: this.ownerChatId(),
      text: text.slice(0, 4000),
      disable_web_page_preview: true,
    });
  }

  /** Sends due event notifications. Safe to call from many places at once. */
  async dispatchPending(limit = 20, now = new Date()): Promise<TelegramDispatchSummary> {
    const summary: TelegramDispatchSummary = { enabled: this.isEnabled(), sent: 0, skipped: 0, failed: 0 };
    if (!summary.enabled) return summary;

    let rows: PendingRow[];
    try {
      rows = await this.prisma.$queryRaw<PendingRow[]>`
        SELECT o."id", o."type", o."payload"
        FROM "AgentOutbox" o
        LEFT JOIN "TelegramDelivery" t ON t."eventId" = o."id"
        WHERE o."type" IN (${Prisma.join([...TELEGRAM_EVENT_TYPES])})
          AND o."createdAt" > ${new Date(now.getTime() - LOOKBACK_MS)}
          AND (t."eventId" IS NULL
               OR (t."status" IN ('retry', 'sending') AND t."nextTryAt" <= ${now}))
        ORDER BY o."createdAt" ASC
        LIMIT ${Math.max(1, Math.min(limit, 50))}`;
    } catch (error) {
      this.logger.warn(`Telegram dispatch skipped: ${error instanceof Error ? error.message : String(error)}`);
      return summary;
    }

    for (const row of rows) {
      const leaseUntil = new Date(now.getTime() + LEASE_MS);
      // Claim: insert, or take over a due retry/stale lease. Zero rows = someone else has it.
      const claimed = await this.prisma.$queryRaw<{ attempts: number }[]>`
        INSERT INTO "TelegramDelivery" ("eventId", "status", "attempts", "nextTryAt", "updatedAt")
        VALUES (${row.id}, 'sending', 1, ${leaseUntil}, ${now})
        ON CONFLICT ("eventId") DO UPDATE
          SET "status" = 'sending', "attempts" = "TelegramDelivery"."attempts" + 1,
              "nextTryAt" = ${leaseUntil}, "updatedAt" = ${now}
          WHERE "TelegramDelivery"."status" IN ('retry', 'sending')
            AND "TelegramDelivery"."nextTryAt" <= ${now}
        RETURNING "attempts"`;
      if (claimed.length === 0) continue;
      const attempts = claimed[0].attempts;

      const text = formatEvent((row.payload ?? {}) as any);
      if (!text) {
        await this.mark(row.id, "sent", null);
        summary.skipped += 1;
        continue;
      }
      try {
        await this.sendToOwner(text);
        await this.mark(row.id, "sent", null);
        summary.sent += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const giveUp = attempts >= MAX_ATTEMPTS;
        await this.mark(row.id, giveUp ? "failed" : "retry", message, new Date(now.getTime() + 2 ** attempts * 60_000));
        summary.failed += 1;
        this.logger.warn(`Telegram notification ${row.id} (${row.type}) failed: ${message}`);
      }
    }
    return summary;
  }

  private async mark(eventId: string, status: string, error: string | null, nextTryAt = new Date()) {
    await this.prisma.telegramDelivery.update({
      where: { eventId },
      data: { status, lastError: error ? error.slice(0, 500) : null, nextTryAt },
    });
  }

  /** Best-effort, time-capped, never throws. Called right after an order/payment commits. */
  async kick(maxWaitMs = 3_000): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      await Promise.race([
        this.dispatchPending(10),
        new Promise((resolve) => setTimeout(resolve, maxWaitMs).unref?.()),
      ]);
    } catch (error) {
      this.logger.warn(`Immediate Telegram send failed; the cron will retry: ${String(error)}`);
    }
  }

  async dayStats(date: string): Promise<DayStats> {
    const { start, end } = cairoDayRange(date);
    const orders = await this.prisma.order.findMany({
      where: { createdAt: { gte: start, lt: end } },
      select: {
        status: true,
        paymentMethod: true,
        paymentStatus: true,
        totalAmount: true,
        refunds: CONFIRMED_REFUNDS_SELECT,
        items: {
          select: {
            quantity: true,
            productVariant: { select: { sku: true, product: { select: { name: true } } } },
          },
        },
      },
    });
    const live = orders.filter((o) => isActiveOrder(o.status));
    const qty = new Map<string, number>();
    for (const o of live) {
      for (const it of o.items) {
        const name = it.productVariant?.product?.name ?? it.productVariant?.sku ?? "منتج";
        qty.set(name, (qty.get(name) ?? 0) + it.quantity);
      }
    }
    const top = [...qty.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    return { ...summarizeFinancials(withRefundTotals(orders)), topProduct: top ? { name: top[0], qty: top[1] } : null };
  }

  async buildReport(now = new Date(), partial = false): Promise<string> {
    const date = cairoDate(now);
    const prev = cairoDate(new Date(cairoDayRange(date).start.getTime() - 60_000));
    const [today, yesterday, outOfStock] = await Promise.all([
      this.dayStats(date),
      this.dayStats(prev),
      this.prisma.productVariant.count({ where: { stock: 0, isAvailable: true } }),
    ]);
    return formatDailyReport(date, today, yesterday, outOfStock, partial);
  }

  async sendDailyReport(now = new Date()): Promise<{ sent: boolean }> {
    if (!this.isEnabled()) return { sent: false };
    await this.sendToOwner(await this.buildReport(now));
    return { sent: true };
  }

  /** Points the bot's webhook at this backend if it isn't already. */
  async ensureWebhook(baseUrl: string | undefined): Promise<"ok" | "updated" | "skipped"> {
    if (!this.isEnabled() || !baseUrl) return "skipped";
    const url = `${baseUrl.replace(/\/+$/, "")}/api/v1/telegram/webhook`;
    try {
      const info = await this.api("getWebhookInfo", {});
      if (info?.url === url) return "ok";
      await this.api("setWebhook", {
        url,
        secret_token: this.webhookSecret(),
        allowed_updates: ["message"],
      });
      this.logger.log(`Telegram webhook set to ${url}`);
      return "updated";
    } catch (error) {
      this.logger.warn(`Telegram webhook check failed: ${error instanceof Error ? error.message : String(error)}`);
      return "skipped";
    }
  }

  // ---- RIV-REV-046: durable inbox for inbound updates ----

  /**
   * Stores an inbound update BEFORE the webhook is acknowledged. A redelivery of the same update_id is a no-op
   * (`duplicate: true`) so a command is never run twice; a database failure throws, so the webhook answers 5xx and
   * Telegram redelivers instead of the command being lost.
   */
  async acceptUpdate(update: unknown): Promise<{ stored: boolean; duplicate: boolean; updateId: number | null }> {
    const id = (update as { update_id?: unknown } | null)?.update_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      return { stored: false, duplicate: false, updateId: null }; // not a Telegram update: nothing to keep
    }
    try {
      await this.prisma.telegramInboxUpdate.create({
        data: { updateId: BigInt(id), payload: update as Prisma.InputJsonValue },
      });
      return { stored: true, duplicate: false, updateId: id };
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) return { stored: false, duplicate: true, updateId: id };
      throw error;
    }
  }

  /** Processes stored updates that are due (new, retry, or a stale lease). Safe to call from many places at once. */
  async processInbox(
    limit = 10,
    now = new Date(),
    onlyUpdateId?: number,
  ): Promise<{ processed: number; failed: number; dead: number }> {
    const summary = { processed: 0, failed: 0, dead: 0 };
    if (!this.isEnabled()) return summary;
    const due = await this.prisma.telegramInboxUpdate.findMany({
      where: {
        status: { in: ["pending", "retry", "processing"] },
        nextTryAt: { lte: now },
        ...(onlyUpdateId !== undefined ? { updateId: BigInt(onlyUpdateId) } : {}),
      },
      orderBy: { updateId: "asc" },
      take: Math.max(1, Math.min(limit, 50)),
      select: { updateId: true, payload: true },
    });
    for (const row of due) {
      const leaseUntil = new Date(now.getTime() + LEASE_MS);
      // Claim by compare-and-set on the state we read: zero rows = someone else has it.
      const claimed = await this.prisma.telegramInboxUpdate.updateMany({
        where: { updateId: row.updateId, status: { in: ["pending", "retry", "processing"] }, nextTryAt: { lte: now } },
        data: { status: "processing", attempts: { increment: 1 }, nextTryAt: leaseUntil },
      });
      if (claimed.count !== 1) continue;
      const attempts =
        (
          await this.prisma.telegramInboxUpdate.findUnique({
            where: { updateId: row.updateId },
            select: { attempts: true },
          })
        )?.attempts ?? 1;
      try {
        await this.handleUpdate(row.payload);
        await this.prisma.telegramInboxUpdate.update({
          where: { updateId: row.updateId },
          data: { status: "done", processedAt: new Date(), lastError: null },
        });
        summary.processed += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const dead = attempts >= MAX_ATTEMPTS;
        await this.prisma.telegramInboxUpdate.update({
          where: { updateId: row.updateId },
          data: {
            status: dead ? "dead" : "retry",
            lastError: message.slice(0, 500),
            nextTryAt: new Date(now.getTime() + 2 ** attempts * 30_000),
          },
        });
        summary.failed += 1;
        if (dead) summary.dead += 1;
        this.logger.warn(
          `Telegram update ${String(row.updateId)} ${dead ? "moved to dead letter" : "will be retried"}: ${message.slice(0, 200)}`,
        );
      }
    }
    return summary;
  }

  /** Updates that gave up (dead letter) or are waiting for a retry: shown by the owner's status command. */
  async inboxBacklog(): Promise<{ retry: number; dead: number }> {
    const [retry, dead] = await Promise.all([
      this.prisma.telegramInboxUpdate.count({ where: { status: { in: ["retry", "processing"] } } }),
      this.prisma.telegramInboxUpdate.count({ where: { status: "dead" } }),
    ]);
    return { retry, dead };
  }

  /** Housekeeping: processed updates older than 14 days are deleted; dead letters are kept for review. */
  async cleanupInbox(now = new Date()): Promise<number> {
    const r = await this.prisma.telegramInboxUpdate.deleteMany({
      where: { status: "done", processedAt: { lt: new Date(now.getTime() - 14 * 24 * 3_600_000) } },
    });
    return r.count;
  }

  /** Replies to the owner's messages. Anyone else gets no reply; the owner is warned. */
  async handleUpdate(update: any): Promise<void> {
    if (!this.isEnabled()) return;
    const message = update?.message;
    if (!message) return;
    const from = String(message.from?.id ?? "");
    const chat = String(message.chat?.id ?? "");
    if (from !== this.ownerChatId() || chat !== this.ownerChatId()) {
      this.suppressedStrangerMessages++;
      if (Date.now() - this.lastStrangerAlertAt < TelegramService.STRANGER_ALERT_WINDOW_MS) return;
      const attempts = this.suppressedStrangerMessages;
      this.suppressedStrangerMessages = 0;
      this.lastStrangerAlertAt = Date.now();
      const who = message.from?.username ? ` (@${message.from.username})` : "";
      await this.sendToOwner(
        `🔴 حساب غريب حاول يكلّم البوت: ${from}${who}\nمحدش رد عليه.` +
          (attempts > 1 ? `\nعدد المحاولات من آخر تنبيه: ${attempts}.` : ""),
      );
      return;
    }
    const text = String(message.text ?? "")
      .replace(/[ً-ٰٟـ]/g, "")
      .replace(/[أإآٱ]/g, "ا")
      .replace(/ة/g, "ه")
      .replace(/ى/g, "ي")
      .trim()
      .toLowerCase();

    if (await this.handleOwnerCommand(text)) return;

    if (/مبيعات|تقرير|النهارده|النهاردة|ارباح|طلبات/.test(text)) {
      await this.sendToOwner(await this.buildReport(new Date(), true));
      return;
    }
    if (/^(\/status|status|حاله|الحاله)$/.test(text)) {
      const since = new Date(Date.now() - 24 * 60 * 60_000);
      const inbox = await this.inboxBacklog();
      const [lastOrder, pending] = await Promise.all([
        this.prisma.order.findFirst({ orderBy: { createdAt: "desc" }, select: { orderNumber: true, createdAt: true } }),
        this.prisma.telegramDelivery.count({
          where: { status: { in: ["retry", "failed"] }, createdAt: { gte: since } },
        }),
      ]);
      await this.sendToOwner(
        [
          "🟢 الموقع والبوت شغالين.",
          lastOrder
            ? `آخر طلب: ${lastOrder.orderNumber} (${lastOrder.createdAt.toLocaleString("ar-EG", { timeZone: "Africa/Cairo" })})`
            : "لسه مفيش طلبات.",
          pending ? `⚠️ إشعارات اتأخرت آخر 24 ساعة: ${pending}` : "كل الإشعارات اتبعتت.",
          ...(inbox.dead || inbox.retry
            ? [`⚠️ رسائل ليك مش اتنفذت: ${inbox.retry} مستنية إعادة، ${inbox.dead} فشلت نهائيًا.`]
            : []),
        ].join("\n"),
      );
      return;
    }
    await this.sendToOwner(
      [
        "👋 أهلًا، أنا بوت RIVÉ.",
        "",
        "• مبيعات النهارده: الأرقام لحد دلوقتي",
        "• حاله: حالة الموقع والإشعارات",
        "• معلقه: الطلبات اللي لسه مستنية تأكيد",
        "• اقفل المتجر / افتح المتجر: بيطلب منك تأكيد الأول",
        "",
        "وهيوصلك لوحده: كل طلب جديد، الدفع، الإلغاء، المقاسات اللي تخلص، دخول لوحة الأدمن، وتقرير كل يوم بالليل.",
      ].join("\n"),
    );
  }
  /**
   * Owner commands that change something or look up orders. They run before the general
   * keyword replies so that "طلبات معلقه" is not mistaken for the sales report.
   * Closing or opening the store always needs a second message "تأكيد" within 2 minutes.
   */
  private async handleOwnerCommand(text: string): Promise<boolean> {
    if (/^(\/close|(اقفل|اوقف|وقف|قفل)\s+(ال)?(متجر|موقع))$/.test(text)) {
      this.pendingAction = { action: "close", at: Date.now() };
      await this.sendToOwner(
        "⚠️ هتقفلي المتجر: الزباين هيشوفوا صفحة الصيانة ومحدش هيقدر يطلب.\nاكتبي «تأكيد» خلال دقيقتين، أو «الغاء».",
      );
      return true;
    }
    if (/^(\/open|(افتح|شغل|فتح)\s+(ال)?(متجر|موقع))$/.test(text)) {
      this.pendingAction = { action: "open", at: Date.now() };
      await this.sendToOwner(
        "⚠️ هتفتحي المتجر للزباين: أي حد هيقدر يشوف المنتجات ويطلب.\nاكتبي «تأكيد» خلال دقيقتين، أو «الغاء».",
      );
      return true;
    }
    if (/^(تاكيد|اكد|تاكيد الامر)$/.test(text)) {
      const pending = this.pendingAction;
      this.pendingAction = null;
      if (!pending || Date.now() - pending.at > TelegramService.CONFIRM_WINDOW_MS) {
        await this.sendToOwner("مفيش حاجة مستنية تأكيد (أو الوقت خلص). ابعتي الأمر من الأول.");
        return true;
      }
      if (!this.settings) {
        await this.sendToOwner("🔴 مقدرتش أنفّذ: خدمة الإعدادات مش متاحة.");
        return true;
      }
      const closing = pending.action === "close";
      await this.settings.setMaintenanceMode(closing, { source: "telegram" });
      this.logger.warn(`Store ${closing ? "closed" : "opened"} from the owner's Telegram`);
      await this.sendToOwner(closing ? "🔒 المتجر اتقفل. الزباين شايفين صفحة الصيانة." : "🔓 المتجر اتفتح للزباين.");
      return true;
    }
    if (/^(الغاء|الغي|لا)$/.test(text)) {
      const had = this.pendingAction !== null;
      this.pendingAction = null;
      await this.sendToOwner(had ? "تمام، اتلغى. مفيش حاجة اتغيّرت." : "مفيش حاجة مستنية.");
      return true;
    }
    if (/^(معلقه|المعلقه|طلبات معلقه|الطلبات المعلقه|\/pending)$/.test(text)) {
      const rows = await this.prisma.order.findMany({
        where: { status: OrderStatus.PENDING },
        orderBy: { createdAt: "asc" },
        take: 10,
        select: { orderNumber: true, createdAt: true, totalAmount: true, paymentMethod: true },
      });
      if (!rows.length) {
        await this.sendToOwner("مفيش طلبات معلقة. ✅");
        return true;
      }
      const lines = rows.map(
        (o) =>
          `• ${o.orderNumber}: ${Number(o.totalAmount)} ج.م (${o.paymentMethod === PaymentMethod.ONLINE ? "أونلاين" : o.paymentMethod === PaymentMethod.INSTAPAY ? "إنستا باي" : o.paymentMethod === PaymentMethod.VODAFONE_CASH ? "فودافون كاش" : "كاش"}) من ${o.createdAt.toLocaleString("ar-EG", { timeZone: "Africa/Cairo" })}`,
      );
      await this.sendToOwner(["⏳ الطلبات المعلقة (الأقدم الأول):", ...lines].join("\n"));
      return true;
    }
    return false;
  }
}
