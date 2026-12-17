import { formatEvent, orderLine } from "../telegram/telegram.format";
import { kindDef } from "./push.kinds";

/** AgentOutbox event types that become admin notifications. */
export const PUSH_EVENT_TYPES = [
  "order.created",
  "order.cancelled",
  "payment.succeeded",
  "payment.failed",
  "payment.refunded",
  "stock.changed",
  "admin.login",
] as const;

export type NotificationDraft = {
  kind: string;
  level: string;
  title: string;
  body: string;
  url: string | null;
  permission: string | null;
};

type Envelope = { type?: string; test?: boolean; data?: Record<string, any> };

/**
 * Turns an AgentOutbox envelope into a notification, reusing the Telegram wording
 * (first line = title, the rest = body). Returns null when nothing should be sent.
 */
export function draftFromEvent(envelope: Envelope): NotificationDraft | null {
  const d = envelope.data ?? {};
  // D2 privacy: a push is shown on a lock screen and stored in the inbox, so a new order carries the order number, amount and payment
  // method ONLY: never the customer's name, phone, city, items, note or campaign (the Telegram text for the owner keeps them).
  const text =
    envelope.type === "order.created"
      ? [`${envelope.test ? "🧪 تجربة | " : ""}🛍️ طلب جديد`, orderLine(d.order)].filter(Boolean).join("\n")
      : formatEvent(envelope as any);
  if (!text) return null;

  let kind = String(envelope.type ?? "");
  if (kind === "stock.changed") kind = "stock.out";
  if (kind === "admin.login" && !d.success) kind = "admin.login_failed";
  else if (kind === "admin.login" && d.new_device) kind = "admin.new_device";
  const def = kindDef(kind);
  if (!def) return null;

  const [first, ...rest] = text.split("\n");
  const orderId = d.order?.order_id;
  let url: string | null = null;
  if (orderId) url = `/dashboard/orders/${encodeURIComponent(String(orderId))}`;
  else if (kind === "stock.out") url = "/dashboard/products";
  else if (kind.startsWith("admin.login")) url = "/dashboard/audit-log";

  return {
    kind,
    level: def.level,
    title: first.trim().slice(0, 120),
    body: rest.join("\n").trim().slice(0, 500),
    url,
    permission: def.permission,
  };
}

/** Minutes after midnight in Cairo. */
export function cairoMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Cairo",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** True when `minutes` falls in [start, end), with windows that may wrap past midnight. */
export function inQuietHours(
  minutes: number,
  start: number | null | undefined,
  end: number | null | undefined,
): boolean {
  if (start === null || start === undefined || end === null || end === undefined) return false;
  if (start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
