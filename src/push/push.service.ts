import { createHash } from "crypto";
import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import * as webpush from "web-push";
import { PrismaService } from "../prisma/prisma.service";
import {
  decryptTwoFactorSecret,
  encryptTwoFactorSecret,
  isTwoFactorConfigured,
} from "../auth/utils/two-factor-crypto.util";
import { PUSH_EVENT_TYPES, cairoMinutes, draftFromEvent, inQuietHours, NotificationDraft } from "./push.format";
import { PUSH_KINDS, PushKindDef, kindDef } from "./push.kinds";

/**
 * Admin app notifications (Web Push), sent straight from the backend.
 *
 * - `collect()` turns new AgentOutbox events (orders, payments, stock, logins)
 *   into AdminNotification rows, once each.
 * - `notify()` lets any backend check add a notification directly.
 * - `dispatchPending()` pushes pending rows to every device whose user is allowed
 *   to see them, honouring each device's kinds and quiet hours.
 *
 * Keys: WEB_PUSH_PUBLIC_KEY / WEB_PUSH_PRIVATE_KEY when set, otherwise a key pair
 * the backend generates once and stores encrypted (needs TWO_FACTOR_ENCRYPTION_KEY).
 * Never throws into business code.
 */

const LOOKBACK_MS = 2 * 60 * 60_000;
const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_DEVICE_FAILURES = 20;
const SEND_TIMEOUT_MS = 10_000;

export type VapidKeys = { publicKey: string; privateKey: string };

export type PushDispatchSummary = {
  enabled: boolean;
  collected: number;
  sent: number;
  skipped: number;
  retried: number;
  failed: number;
};

type Sender = (
  subscription: webpush.PushSubscription,
  payload: string,
  options: webpush.RequestOptions,
) => Promise<unknown>;

type DeviceRow = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  kinds: string[];
  quietStart: number | null;
  quietEnd: number | null;
  failureCount: number;
  user: {
    role: string;
    isActive: boolean;
    isBlocked: boolean;
    deletedAt: Date | null;
    roleRecord: { name: string; permissions: { permission: { key: string } }[] } | null;
  };
};

export type PushRecipientUser = DeviceRow["user"];

/** Whether an admin with this user record may receive a notification needing `permission`. */
export function userMayReceive(user: PushRecipientUser, permission: string | null): boolean {
  if (user.role !== "ADMIN" || !user.isActive || user.isBlocked || user.deletedAt) return false;
  if (!permission) return true;
  if (user.roleRecord?.name === "full_admin") return true;
  return (user.roleRecord?.permissions ?? []).some((p) => p.permission.key === permission);
}

/** Kinds this user may receive (for the settings screen). */
export function kindsForUser(user: { roleName?: string; permissions?: string[] }): PushKindDef[] {
  const perms = new Set(user.permissions ?? []);
  return PUSH_KINDS.filter((k) => !k.permission || user.roleName === "full_admin" || perms.has(k.permission));
}

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private keys: VapidKeys | null | undefined;
  private sender: Sender = (subscription, payload, options) => webpush.sendNotification(subscription, payload, options);

  constructor(private readonly prisma: PrismaService) {}

  private checks: Array<(now: Date) => Promise<number>> = [];

  /** Test hook. */
  setSender(sender: Sender) {
    this.sender = sender;
  }

  /** Other services add periodic checks that create notifications (run before each dispatch). */
  registerCheck(check: (now: Date) => Promise<number>) {
    this.checks.push(check);
  }

  private async runChecks(now: Date): Promise<number> {
    let added = 0;
    for (const check of this.checks) {
      try {
        added += await check(now);
      } catch (error) {
        this.logger.warn(`Notification check failed: ${String(error)}`);
      }
    }
    return added;
  }

  /** VAPID "sub" claim: one mailto: or https URL. */
  subject(): string {
    const explicit = process.env.WEB_PUSH_SUBJECT?.trim();
    if (explicit) return explicit;
    // FRONTEND_URL may list several origins ("https://a.com,https://www.a.com"): Apple rejects
    // a VAPID subject that is not one valid URL (HTTP 403 BadJwtToken), so use the first one.
    const site = (process.env.FRONTEND_URL ?? "").split(",")[0].trim().replace(/\/+$/, "");
    return /^https:\/\/[^\s,]+$/.test(site) ? site : "https://riveeg.com";
  }

  /** VAPID keys, or null when push cannot work on this server. Cached after the first success. */
  async getKeys(): Promise<VapidKeys | null> {
    if (this.keys) return this.keys;
    const envPublic = process.env.WEB_PUSH_PUBLIC_KEY?.trim();
    const envPrivate = process.env.WEB_PUSH_PRIVATE_KEY?.trim();
    if (envPublic && envPrivate) {
      this.keys = { publicKey: envPublic, privateKey: envPrivate };
      return this.keys;
    }
    if (!isTwoFactorConfigured()) return null;
    try {
      let row = await this.prisma.pushKeyPair.findUnique({ where: { id: "default" } });
      if (!row) {
        const generated = webpush.generateVAPIDKeys();
        try {
          row = await this.prisma.pushKeyPair.create({
            data: {
              id: "default",
              publicKey: generated.publicKey,
              privateKeyEnc: encryptTwoFactorSecret(generated.privateKey),
            },
          });
        } catch {
          // Another instance created it first.
          row = await this.prisma.pushKeyPair.findUnique({ where: { id: "default" } });
        }
      }
      if (!row) return null;
      this.keys = { publicKey: row.publicKey, privateKey: decryptTwoFactorSecret(row.privateKeyEnc) };
      return this.keys;
    } catch (error) {
      this.logger.warn(`Web Push keys unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async config(): Promise<{ enabled: boolean; publicKey: string | null }> {
    const keys = await this.getKeys();
    return { enabled: Boolean(keys), publicKey: keys?.publicKey ?? null };
  }

  /** Adds a notification once per sourceKey. Returns false when it already existed or failed. */
  async notify(sourceKey: string, draft: NotificationDraft): Promise<boolean> {
    try {
      const result = await this.prisma.adminNotification.createMany({
        data: [
          {
            sourceKey: sourceKey.slice(0, 190),
            kind: draft.kind,
            level: draft.level,
            title: draft.title.slice(0, 120),
            body: draft.body.slice(0, 500),
            url: draft.url,
            permission: draft.permission,
          },
        ],
        skipDuplicates: true,
      });
      return result.count > 0;
    } catch (error) {
      this.logger.warn(`Could not add notification ${sourceKey}: ${String(error)}`);
      return false;
    }
  }

  /** Builds a draft for a known kind with the catalog's level and permission. */
  draft(kind: string, title: string, body = "", url: string | null = null): NotificationDraft {
    const def = kindDef(kind);
    return {
      kind,
      level: def?.level ?? "info",
      title,
      body,
      url,
      permission: def ? def.permission : null,
    };
  }

  /** New AgentOutbox events → AdminNotification rows. */
  async collect(now = new Date()): Promise<number> {
    let rows: { id: string; type: string; payload: Prisma.JsonValue }[];
    try {
      rows = await this.prisma.$queryRaw`
        SELECT o."id", o."type", o."payload"
        FROM "AgentOutbox" o
        WHERE o."type" IN (${Prisma.join([...PUSH_EVENT_TYPES])})
          AND o."createdAt" > ${new Date(now.getTime() - LOOKBACK_MS)}
          AND (o."type" <> 'stock.changed' OR (o."payload"->'data'->>'available') = '0')
          AND NOT EXISTS (
            SELECT 1 FROM "AdminNotification" n WHERE n."sourceKey" = 'evt:' || o."id"
          )
        ORDER BY o."createdAt" ASC
        LIMIT 100`;
    } catch (error) {
      this.logger.warn(`Notification collect skipped: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
    let added = 0;
    for (const row of rows) {
      const draft = draftFromEvent((row.payload ?? {}) as any);
      if (!draft) continue;
      if (draft.kind === "order.created") {
        const repeat = await this.repeatCustomerLine((row.payload ?? {}) as any);
        if (repeat) draft.body = [repeat, draft.body].filter(Boolean).join("\n").slice(0, 500);
      }
      if (await this.notify(`evt:${row.id}`, draft)) added += 1;
    }
    return added;
  }

  /** "⭐ عميلة متكررة: الطلب رقم N" when the same phone ordered before (cancelled/expired not counted). */
  private async repeatCustomerLine(envelope: { data?: Record<string, any> }): Promise<string | null> {
    const order = envelope.data?.order ?? {};
    const digits = String(order.phone ?? "").replace(/\D/g, "");
    if (digits.length < 10 || !order.order_id) return null;
    try {
      const previous = await this.prisma.order.count({
        where: {
          id: { not: String(order.order_id) },
          shippingPhone: { contains: digits.slice(-10) },
          status: { notIn: ["CANCELLED", "EXPIRED"] },
        },
      });
      return previous > 0 ? `⭐ عميلة متكررة: ده طلبها رقم ${previous + 1}` : null;
    } catch {
      return null;
    }
  }

  private async loadDevices(): Promise<DeviceRow[]> {
    return (await this.prisma.pushSubscription.findMany({
      select: {
        id: true,
        endpoint: true,
        p256dh: true,
        auth: true,
        kinds: true,
        quietStart: true,
        quietEnd: true,
        failureCount: true,
        user: {
          select: {
            role: true,
            isActive: true,
            isBlocked: true,
            deletedAt: true,
            roleRecord: {
              select: { name: true, permissions: { select: { permission: { select: { key: true } } } } },
            },
          },
        },
      },
    })) as unknown as DeviceRow[];
  }

  /** Number shown on the app icon: orders still waiting for the team. */
  private async badgeCount(): Promise<number | null> {
    try {
      return await this.prisma.order.count({ where: { status: "PENDING" } });
    } catch {
      return null;
    }
  }

  private wants(device: DeviceRow, kind: string, level: string, minutes: number): boolean {
    if (kind !== "push.test" && device.kinds.length > 0 && !device.kinds.includes(kind)) return false;
    if (level !== "critical" && kind !== "push.test" && inQuietHours(minutes, device.quietStart, device.quietEnd)) {
      return false;
    }
    return true;
  }

  /** Sends one payload to one device. "gone" = the device unsubscribed (row deleted). */
  private async sendTo(device: DeviceRow, payload: string, level: string, kind: string, keys: VapidKeys) {
    try {
      await this.sender({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload, {
        vapidDetails: { subject: this.subject(), publicKey: keys.publicKey, privateKey: keys.privateKey },
        TTL: level === "info" ? 6 * 60 * 60 : 24 * 60 * 60,
        urgency: level === "info" && kind !== "order.created" ? "normal" : "high",
        timeout: SEND_TIMEOUT_MS,
      });
      await this.prisma.pushSubscription
        .update({ where: { id: device.id }, data: { failureCount: 0, lastSuccessAt: new Date() } })
        .catch(() => undefined);
      return "ok" as const;
    } catch (error: any) {
      const status = Number(error?.statusCode);
      if (status === 404 || status === 410 || device.failureCount + 1 >= MAX_DEVICE_FAILURES) {
        await this.prisma.pushSubscription.delete({ where: { id: device.id } }).catch(() => undefined);
        return "gone" as const;
      }
      await this.prisma.pushSubscription
        .update({ where: { id: device.id }, data: { failureCount: { increment: 1 } } })
        .catch(() => undefined);
      const reason = typeof error?.body === "string" ? error.body.slice(0, 200) : "";
      this.logger.warn(`Push to device ${device.id} failed: HTTP ${status || "-"} ${reason}`.trim());
      return "error" as const;
    }
  }

  /** Pushes due notifications. Safe to call from many places at once. */
  async dispatchPending(limit = 20, now = new Date()): Promise<PushDispatchSummary> {
    const summary: PushDispatchSummary = {
      enabled: false,
      collected: 0,
      sent: 0,
      skipped: 0,
      retried: 0,
      failed: 0,
    };
    const keys = await this.getKeys();
    summary.enabled = Boolean(keys);
    summary.collected =
      (await this.collect(now)) +
      (await this.checkReminders(now)) +
      (await this.checkLowStock(now)) +
      (await this.runChecks(now));
    if (!keys) return summary;

    let due: { id: string }[];
    try {
      due = await this.prisma.adminNotification.findMany({
        where: {
          pushStatus: { in: ["pending", "retry", "sending"] },
          pushNextTryAt: { lte: now },
          createdAt: { gt: new Date(now.getTime() - 24 * 60 * 60_000) },
        },
        orderBy: { createdAt: "asc" },
        take: Math.max(1, Math.min(limit, 50)),
        select: { id: true },
      });
    } catch (error) {
      this.logger.warn(`Push dispatch skipped: ${String(error)}`);
      return summary;
    }
    if (due.length === 0) return summary;

    const devices = await this.loadDevices();
    const badge = await this.badgeCount();
    const minutes = cairoMinutes(now);

    for (const { id } of due) {
      const claim = await this.prisma.adminNotification.updateMany({
        where: {
          id,
          pushStatus: { in: ["pending", "retry", "sending"] },
          pushNextTryAt: { lte: now },
        },
        data: {
          pushStatus: "sending",
          pushAttempts: { increment: 1 },
          pushNextTryAt: new Date(now.getTime() + LEASE_MS),
        },
      });
      if (claim.count === 0) continue;
      const row = await this.prisma.adminNotification.findUnique({ where: { id } });
      if (!row) continue;

      const targets = devices.filter(
        (d) => userMayReceive(d.user, row.permission) && this.wants(d, row.kind, row.level, minutes),
      );
      if (targets.length === 0) {
        await this.finish(id, "skipped", null);
        summary.skipped += 1;
        continue;
      }

      const payload = JSON.stringify({
        id: row.id,
        kind: row.kind,
        level: row.level,
        title: row.title,
        body: row.body,
        url: row.url ?? "/dashboard",
        badge,
        ts: row.createdAt.getTime(),
      });
      // RIV-REV-048: delivery is tracked per device. Devices that already got this notification (or are gone / gave up)
      // are not sent again; only the ones still waiting are tried, so a partial failure is retried without duplicates.
      const existing = await this.prisma.pushDelivery.findMany({ where: { notificationId: id } });
      const state = new Map(existing.map((d) => [d.subscriptionId, d]));
      const waiting = targets.filter((d) => {
        const st = state.get(d.id)?.status;
        return st !== "sent" && st !== "gone" && st !== "failed";
      });
      const lastAttempt = row.pushAttempts >= MAX_ATTEMPTS;
      const results = await Promise.all(
        waiting.map(async (d) => ({ d, result: await this.sendTo(d, payload, row.level, row.kind, keys) })),
      );
      for (const { d, result } of results) {
        const attempts = (state.get(d.id)?.attempts ?? 0) + 1;
        const status = result === "ok" ? "sent" : result === "gone" ? "gone" : lastAttempt ? "failed" : "retry";
        await this.prisma.pushDelivery
          .upsert({
            where: { notificationId_subscriptionId: { notificationId: id, subscriptionId: d.id } },
            create: {
              notificationId: id,
              subscriptionId: d.id,
              status,
              attempts,
              lastError: result === "error" ? "send failed" : null,
            },
            update: { status, attempts, lastError: result === "error" ? "send failed" : null },
          })
          .catch((error: unknown) => this.logger.warn(`Could not record push delivery: ${String(error)}`));
        state.set(d.id, { notificationId: id, subscriptionId: d.id, status, attempts } as never);
      }
      const outcomes = targets.map((d) => state.get(d.id)?.status ?? "retry");
      const sent = outcomes.filter((s) => s === "sent").length;
      const failed = outcomes.filter((s) => s === "failed").length;
      const retrying = outcomes.filter((s) => s === "retry").length;

      if (retrying > 0) {
        await this.finish(
          id,
          "retry",
          `${retrying} device(s) not reached yet`,
          new Date(now.getTime() + 2 ** row.pushAttempts * 60_000),
        );
        summary.retried += 1;
      } else if (sent === 0 && failed > 0) {
        await this.finish(id, "failed", "all devices failed");
        summary.failed += 1;
      } else {
        // Everything is terminal: delivered, or the device is gone. A device that gave up is recorded, not hidden.
        await this.finish(id, "sent", failed > 0 ? `${failed} device(s) failed after ${MAX_ATTEMPTS} attempts` : null);
        summary.sent += 1;
      }
    }
    return summary;
  }

  private async finish(id: string, status: string, error: string | null, nextTryAt = new Date()) {
    await this.prisma.adminNotification
      .update({ where: { id }, data: { pushStatus: status, pushError: error, pushNextTryAt: nextTryAt } })
      .catch(() => undefined);
  }

  /** Keeps the notification feed to the last 60 days. */
  async cleanup(now = new Date()): Promise<number> {
    try {
      const result = await this.prisma.adminNotification.deleteMany({
        where: { createdAt: { lt: new Date(now.getTime() - 60 * 24 * 60 * 60_000) } },
      });
      return result.count;
    } catch {
      return 0;
    }
  }

  private kickRunning = false;
  private kickAgain = false;

  /**
   * Best-effort, time-capped, never throws. Called right after an order/payment commits.
   *
   * Single-flight (PERF-02): under load every checkout kicked its own full collect pass, and all the
   * passes re-read the same unnotified events and ran the same phone-history count on each of them
   * (about 37 table scans per order in the load test), which made checkout wait for the 3 s cap.
   * While a pass is running, further kicks only mark "run once more" and return at once, so an event
   * committed after the running pass read its rows is still picked up by the follow-up pass.
   */
  async kick(maxWaitMs = 3_000): Promise<void> {
    if (this.kickRunning) {
      this.kickAgain = true;
      return;
    }
    this.kickRunning = true;
    try {
      for (let pass = 0; pass < 3; pass += 1) {
        this.kickAgain = false;
        await Promise.race([
          this.dispatchPending(10),
          new Promise((resolve) => setTimeout(resolve, maxWaitMs).unref?.()),
        ]);
        if (!this.kickAgain) break;
      }
    } catch (error) {
      this.logger.warn(`Immediate push failed; the cron will retry: ${String(error)}`);
    } finally {
      this.kickRunning = false;
    }
  }

  // ---- backend checks that add notifications ----

  /** Cash orders still waiting for confirmation after the configured minutes → one reminder each. */
  async checkReminders(now = new Date()): Promise<number> {
    try {
      const settings = await this.prisma.alertSettings.findUnique({ where: { id: "default" } });
      const minutes = settings?.pendingReminderMinutes ?? 15;
      if (!minutes || minutes <= 0) return 0;
      const orders = await this.prisma.order.findMany({
        where: {
          status: "PENDING",
          paymentMethod: "COD",
          createdAt: {
            lte: new Date(now.getTime() - minutes * 60_000),
            gt: new Date(now.getTime() - 24 * 60 * 60_000),
          },
        },
        orderBy: { createdAt: "asc" },
        take: 50,
        select: { id: true, orderNumber: true, totalAmount: true, customerName: true, createdAt: true },
      });
      let added = 0;
      for (const order of orders) {
        const waited = Math.max(minutes, Math.round((now.getTime() - order.createdAt.getTime()) / 60_000));
        const total = Number(order.totalAmount);
        const ok = await this.notify(
          `remind:${order.id}`,
          this.draft(
            "order.reminder",
            `⏰ طلب مستني تأكيد من ${waited} دقيقة`,
            [
              `${order.orderNumber}${Number.isFinite(total) ? ` | ${total.toLocaleString("en-US")} ج.م` : ""}`,
              order.customerName ? `👤 ${order.customerName}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            `/dashboard/orders/${encodeURIComponent(order.id)}`,
          ),
        );
        if (ok) added += 1;
      }
      return added;
    } catch (error) {
      this.logger.warn(`Pending-order reminders skipped: ${String(error)}`);
      return 0;
    }
  }

  /**
   * R3: a "low stock" notification when a variant's stock falls to the owner's threshold, ONCE per downward crossing.
   * LowStockAlertState holds the variants already announced; the row is removed when the stock is above the threshold again, so the
   * next fall announces again, and ordinary orders on an already-low variant do nothing. The text carries the product name and the
   * remaining quantity only (no customer data). When the switch "low stock alerts" is off the state is still kept up to date, silently,
   * so switching it on later does not announce old news. At most 20 per run; the rest follow on the next run.
   */
  async checkLowStock(now = new Date()): Promise<number> {
    try {
      const settings = await this.prisma.alertSettings.findUnique({ where: { id: "default" } });
      const threshold = settings?.lowStockThreshold ?? 5;
      const enabled = settings?.lowStockAlertsEnabled ?? true;
      // back above the threshold: forget, so the next fall counts as a new crossing
      await this.prisma.lowStockAlertState.deleteMany({ where: { variant: { stock: { gt: threshold } } } });
      const variants = await this.prisma.productVariant.findMany({
        where: {
          stock: { lte: threshold },
          isAvailable: true,
          product: { deletedAt: null },
          lowStockAlert: { is: null },
        },
        orderBy: { stock: "asc" },
        take: 20,
        select: { id: true, stock: true, product: { select: { name: true } } },
      });
      let added = 0;
      for (const v of variants) {
        try {
          await this.prisma.lowStockAlertState.create({
            data: { variantId: v.id, stockAtAlert: v.stock, alertedAt: now },
          });
        } catch {
          continue; // another run announced it first
        }
        if (!enabled) continue;
        const ok = await this.notify(
          `lowstock:${v.id}:${now.getTime()}`,
          this.draft(
            "stock.low",
            `📉 مخزون قليل: ${v.product.name}`.slice(0, 120),
            `المتبقي: ${Math.max(0, v.stock)}`,
            "/dashboard/stock",
          ),
        );
        if (ok) added += 1;
      }
      return added;
    } catch (error) {
      this.logger.warn(`Low-stock check skipped: ${String(error)}`);
      return 0;
    }
  }

  /** An alert raised by n8n (site down, shipping problem, backup failed, ...). */
  async raiseAlert(input: {
    level: string;
    code: string;
    title?: string | null;
    detail?: string | null;
    dedupeKey?: string | null;
  }): Promise<{ created: boolean }> {
    const level = input.level.toUpperCase();
    const critical = level === "RED";
    const kind = critical ? "system.alert_critical" : "system.alert";
    const icon = critical
      ? "🔴"
      : level === "YELLOW"
        ? "🟡"
        : level === "SALE"
          ? "💰"
          : level === "DRAFT"
            ? "📝"
            : "🟢";
    const title = `${icon} ${(input.title || input.code).slice(0, 110)}`;
    const key =
      input.dedupeKey?.trim() ||
      createHash("sha256")
        .update(`${input.code}|${input.detail ?? ""}|${new Date().toISOString().slice(0, 13)}`)
        .digest("hex")
        .slice(0, 32);
    const created = await this.notify(
      `alert:${key}`,
      this.draft(kind, title, (input.detail ?? "").slice(0, 500), "/dashboard/inbox"),
    );
    return { created };
  }

  // ---- inbox ----

  private visibleWhere(user: { roleName?: string; permissions?: string[] }): Prisma.AdminNotificationWhereInput {
    if (user.roleName === "full_admin") return {};
    return { OR: [{ permission: null }, { permission: { in: user.permissions ?? [] } }] };
  }

  async inbox(
    user: { id: string; roleName?: string; permissions?: string[] },
    options: { limit?: number; before?: Date | null } = {},
  ) {
    const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
    const visible = this.visibleWhere(user);
    const state = await this.prisma.adminInboxState.findUnique({ where: { userId: user.id } });
    const lastReadAt = state?.lastReadAt ?? new Date(0);
    const unreadWhere = { ...visible, createdAt: { gt: lastReadAt }, reads: { none: { userId: user.id } } };
    const [items, unread] = await Promise.all([
      this.prisma.adminNotification.findMany({
        where: { ...visible, ...(options.before ? { createdAt: { lt: options.before } } : {}) },
        orderBy: { createdAt: "desc" },
        take: limit,
        select: {
          id: true,
          kind: true,
          level: true,
          title: true,
          body: true,
          url: true,
          createdAt: true,
          reads: { where: { userId: user.id }, select: { userId: true } },
        },
      }),
      this.prisma.adminNotification.count({ where: unreadWhere }),
    ]);
    return {
      items: items.map(({ reads, ...item }) => ({
        ...item,
        unread: item.createdAt > lastReadAt && (reads ?? []).length === 0,
      })),
      unread,
      lastReadAt: state?.lastReadAt ?? null,
    };
  }

  /**
   * R2: mark ONE notification as read for this admin. The notification must be one this admin may see (same rule as the inbox list);
   * anything else is a 404, so ids of hidden notifications cannot be probed. Repeating the call changes nothing.
   */
  async markNotificationRead(user: { id: string; roleName?: string; permissions?: string[] }, notificationId: string) {
    const found = await this.prisma.adminNotification.findFirst({
      where: { id: notificationId, ...this.visibleWhere(user) },
      select: { id: true },
    });
    if (!found) throw new NotFoundException("Notification not found");
    await this.prisma.adminNotificationRead.upsert({
      where: { userId_notificationId: { userId: user.id, notificationId } },
      create: { userId: user.id, notificationId },
      update: {},
    });
    return { id: notificationId, read: true };
  }

  async markInboxRead(userId: string, at = new Date()) {
    await this.prisma.adminInboxState.upsert({
      where: { userId },
      create: { userId, lastReadAt: at },
      update: { lastReadAt: at },
    });
    return { lastReadAt: at };
  }

  // ---- devices (each admin manages only their own) ----

  async listDevices(userId: string) {
    return this.prisma.pushSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        label: true,
        userAgent: true,
        kinds: true,
        quietStart: true,
        quietEnd: true,
        lastSuccessAt: true,
        createdAt: true,
        endpoint: true,
      },
    });
  }

  async upsertDevice(
    userId: string,
    input: {
      endpoint: string;
      p256dh: string;
      auth: string;
      label?: string | null;
      userAgent?: string | null;
      kinds?: string[];
      quietStart?: number | null;
      quietEnd?: number | null;
    },
  ) {
    const data = {
      userId,
      p256dh: input.p256dh,
      auth: input.auth,
      label: input.label ?? null,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
      failureCount: 0,
      ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
      ...(input.quietStart !== undefined ? { quietStart: input.quietStart } : {}),
      ...(input.quietEnd !== undefined ? { quietEnd: input.quietEnd } : {}),
    };
    // The endpoint identifies the browser; whoever subscribes last on it owns it.
    return this.prisma.pushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: { endpoint: input.endpoint, ...data },
      update: data,
      select: { id: true, label: true, kinds: true, quietStart: true, quietEnd: true, createdAt: true },
    });
  }

  async updateDevice(
    userId: string,
    id: string,
    input: { label?: string | null; kinds?: string[]; quietStart?: number | null; quietEnd?: number | null },
  ) {
    const result = await this.prisma.pushSubscription.updateMany({
      where: { id, userId },
      data: {
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
        ...(input.quietStart !== undefined ? { quietStart: input.quietStart } : {}),
        ...(input.quietEnd !== undefined ? { quietEnd: input.quietEnd } : {}),
      },
    });
    return result.count > 0;
  }

  async removeDevice(userId: string, id: string) {
    const result = await this.prisma.pushSubscription.deleteMany({ where: { id, userId } });
    return result.count > 0;
  }

  /** Sends a test notification to one of the caller's own devices right away. */
  async sendTest(userId: string, id: string): Promise<"sent" | "not_found" | "disabled" | "failed"> {
    const keys = await this.getKeys();
    if (!keys) return "disabled";
    const device = (await this.loadDevices()).find((d) => d.id === id);
    const owned = await this.prisma.pushSubscription.findFirst({ where: { id, userId }, select: { id: true } });
    if (!device || !owned) return "not_found";
    const payload = JSON.stringify({
      id: `test-${Date.now()}`,
      kind: "push.test",
      level: "info",
      title: "✅ الإشعارات شغالة",
      body: "ده إشعار تجربة من لوحة RIVÉ.",
      url: "/dashboard/settings",
      badge: await this.badgeCount(),
      ts: Date.now(),
    });
    const result = await this.sendTo(device, payload, "info", "push.test", keys);
    return result === "ok" ? "sent" : "failed";
  }
}
