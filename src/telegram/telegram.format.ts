import { FinancialSummary } from "../common/utils/financial-policy";
/**
 * Turns AgentOutbox event envelopes (EVENTS_CONTRACT v1) into short Arabic
 * Telegram messages for the store owner. Pure functions: easy to test.
 */

export const TELEGRAM_EVENT_TYPES = [
  "order.created",
  "order.cancelled",
  "payment.succeeded",
  "payment.failed",
  "payment.refunded",
  "stock.changed",
  "admin.login",
] as const;

type Envelope = {
  type?: string;
  test?: boolean;
  data?: Record<string, any>;
};

const PAYMENT_LABEL: Record<string, string> = {
  COD: "كاش عند الاستلام",
  CARD: "أونلاين (فيزا)",
  INSTAPAY: "تحويل إنستا باي",
  VODAFONE_CASH: "تحويل فودافون كاش",
};
const ACTOR_LABEL: Record<string, string> = {
  customer: "العميلة",
  admin: "الأدمن",
  system: "النظام",
  carrier: "شركة الشحن",
};

export function egp(piasters: unknown): string {
  const n = Number(piasters);
  if (!Number.isFinite(n)) return "-";
  return `${(n / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })} ج.م`;
}

export function orderLine(order: Record<string, any> | undefined): string {
  if (!order) return "";
  return `${order.order_number ?? order.order_id ?? "-"} | ${egp(order.total_piasters)} | ${
    PAYMENT_LABEL[order.payment_method] ?? order.payment_method ?? "-"
  }`;
}

/**
 * Returns the message to send, or null when this event should not notify
 * (for example a stock change that did not run out).
 */
export function formatEvent(envelope: Envelope): string | null {
  const d = envelope.data ?? {};
  const test = envelope.test ? "🧪 تجربة | " : "";
  switch (envelope.type) {
    case "order.created": {
      const lines = Array.isArray(d.lines) ? d.lines : [];
      const items = lines
        .slice(0, 8)
        .map((l: any) => `• ${l.name ?? l.sku ?? "منتج"}${l.size ? ` (${l.size})` : ""} ×${l.qty ?? 1}`);
      if (lines.length > 8) items.push(`• و${lines.length - 8} منتجات كمان`);
      const who = [d.customer_name, d.address?.city].filter(Boolean).join(" - ");
      const out = [
        `${test}🛍️ طلب جديد`,
        orderLine(d.order),
        who ? `👤 ${who}` : "",
        d.order?.phone ? `📞 ${d.order.phone}` : "",
        ...items,
        d.coupon_code ? `🎟️ كوبون: ${d.coupon_code}` : "",
        d.utm?.source ? `📢 جاي من: ${[d.utm.source, d.utm.campaign].filter(Boolean).join(" / ")}` : "",
        d.customer_note ? `📝 ${String(d.customer_note).slice(0, 200)}` : "",
      ];
      return out.filter(Boolean).join("\n");
    }
    case "order.cancelled":
      return [
        `${test}❌ طلب اتلغى`,
        orderLine(d.order),
        `بواسطة: ${ACTOR_LABEL[d.actor] ?? d.actor ?? "-"}${d.was_paid ? " | ⚠️ كان مدفوع" : ""}`,
      ].join("\n");
    case "payment.succeeded":
      return [
        `${test}💳 دفع ناجح ${egp(d.amount_piasters)}`,
        orderLine(d.order),
        d.provider === "cod" ? "تحصيل كاش عند الاستلام" : "",
      ]
        .filter(Boolean)
        .join("\n");
    case "payment.failed":
      return [`${test}⚠️ دفع فشل`, orderLine(d.order), d.failure_text ? `السبب: ${d.failure_text}` : ""]
        .filter(Boolean)
        .join("\n");
    case "payment.refunded":
      return [`${test}↩️ استرجاع ${egp(d.amount_piasters)}${d.partial ? " (جزئي)" : ""}`, orderLine(d.order)].join(
        "\n",
      );
    case "stock.changed":
      // Only the moment a size/color runs out. No made-up "low stock" threshold.
      if (Number(d.available) !== 0 || Number(d.delta) >= 0) return null;
      return `${test}📦 خلص من المخزون: ${d.sku ?? d.variant_id ?? "-"}${
        d.order_number ? `\n(آخر قطعة راحت في ${d.order_number})` : ""
      }`;
    case "admin.login":
      if (d.success) {
        return `${test}${d.new_device ? "📱 دخول للوحة الأدمن من جهاز جديد" : "🔐 دخول للوحة الأدمن"}${
          d.two_factor_pending ? " (مستني كود التحقق)" : ""
        }\nIP: ${d.ip ?? "-"}`;
      }
      return `${test}🚨 محاولة دخول فاشلة للوحة الأدمن${d.now_locked ? " | الحساب اتقفل مؤقتًا" : ""}\nIP: ${
        d.ip ?? "-"
      }`;
    default:
      return null;
  }
}

/** Calendar date (YYYY-MM-DD) in Cairo for a given instant. */
export function cairoDate(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

function cairoOffsetMinutes(at: Date): number {
  const part = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Cairo",
    timeZoneName: "shortOffset",
  })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")?.value;
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(part ?? "");
  if (!m) return 120;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/** UTC start/end of a Cairo calendar day (handles summer time). */
export function cairoDayRange(date: string): { start: Date; end: Date } {
  const [y, mo, d] = date.split("-").map(Number);
  const startGuess = Date.UTC(y, mo - 1, d);
  const endGuess = Date.UTC(y, mo - 1, d + 1);
  const start = new Date(startGuess - cairoOffsetMinutes(new Date(startGuess)) * 60_000);
  const end = new Date(endGuess - cairoOffsetMinutes(new Date(endGuess)) * 60_000);
  return { start, end };
}

/** Money figures follow the shared financial policy (RIV-REV-047 / 049): see src/common/utils/financial-policy.ts. */
export type DayStats = FinancialSummary & {
  topProduct: { name: string; qty: number } | null;
};

export function formatDailyReport(
  date: string,
  today: DayStats,
  yesterday: DayStats,
  outOfStock: number,
  partial = false,
): string {
  const arrow = (a: number, b: number) => (a > b ? "⬆️" : a < b ? "⬇️" : "➡️");
  const cmp = (a: number, b: number, fmt: (x: number) => string) =>
    yesterday.orders > 0 ? ` ${arrow(a, b)} (امبارح ${fmt(b)})` : "";
  return [
    `📊 ${partial ? "مبيعات النهارده لحد دلوقتي" : "تقرير يوم"} ${date}`,
    `الطلبات: ${today.orders}${cmp(today.orders, yesterday.orders, String)}`,
    `قيمة الطلبات النشطة: ${egp(today.activeOrderValuePiasters)}${cmp(today.activeOrderValuePiasters, yesterday.activeOrderValuePiasters, egp)}`,
    `المدفوع فعلًا: ${egp(today.paidRevenuePiasters)}`,
    `كاش اتحصّل: ${egp(today.codCollectedPiasters)} | كاش لسه معلّق: ${egp(today.codUncollectedPiasters)}`,
    `مستني دفع (أونلاين/تحويل): ${egp(today.pendingPaymentPiasters)}`,
    `الملغي: ${today.cancelled}`,
    `أكتر منتج: ${today.topProduct ? `${today.topProduct.name} (×${today.topProduct.qty})` : "مفيش"}`,
    `مقاسات/ألوان خلصت: ${outOfStock}`,
  ].join("\n");
}
