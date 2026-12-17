/**
 * Every kind of admin notification, who may receive it, and how loud it is.
 * Devices can opt out of kinds; "critical" ones still pass during quiet hours.
 */
export type PushLevel = "info" | "warning" | "critical";

export interface PushKindDef {
  kind: string;
  label: string;
  /** Permission needed to receive it; null = every admin. */
  permission: string | null;
  level: PushLevel;
}

export const PUSH_KINDS: ReadonlyArray<PushKindDef> = [
  { kind: "order.created", label: "طلب جديد", permission: "orders.view", level: "info" },
  { kind: "order.cancelled", label: "طلب اتلغى", permission: "orders.view", level: "warning" },
  { kind: "payment.succeeded", label: "دفع ناجح", permission: "orders.view", level: "info" },
  { kind: "payment.failed", label: "دفع فشل", permission: "orders.view", level: "warning" },
  {
    kind: "payment.transfer_proof",
    label: "صورة تحويل (إنستا باي / فودافون كاش) محتاجة مراجعة",
    permission: "orders.view",
    level: "warning",
  },
  { kind: "payment.refunded", label: "استرجاع فلوس", permission: "orders.view", level: "warning" },
  { kind: "stock.out", label: "مقاس أو لون خلص", permission: "products.view", level: "warning" },
  { kind: "stock.low", label: "مخزون منتج قرّب يخلص", permission: "products.view", level: "warning" },
  { kind: "admin.login", label: "دخول للوحة الأدمن", permission: "users.view", level: "info" },
  { kind: "admin.new_device", label: "دخول من جهاز جديد", permission: "users.view", level: "critical" },
  { kind: "admin.login_failed", label: "محاولة دخول فاشلة", permission: "users.view", level: "critical" },
  { kind: "order.reminder", label: "طلب لسه مستني تأكيد", permission: "orders.view", level: "warning" },
  {
    kind: "system.alert",
    label: "تنبيهات النظام (الموقع، الشحن، النسخ الاحتياطي...)",
    permission: "settings.view",
    level: "warning",
  },
  { kind: "system.alert_critical", label: "تنبيه نظام عاجل", permission: "settings.view", level: "critical" },
  { kind: "review.created", label: "تقييم جديد مستني موافقة", permission: "reviews.view", level: "info" },
  { kind: "review.low", label: "تقييم منخفض (نجمة أو نجمتين)", permission: "reviews.view", level: "warning" },
  { kind: "return.requested", label: "طلب استرجاع أو استبدال", permission: "orders.view", level: "warning" },
  { kind: "sales.target", label: "وصلنا لهدف مبيعات اليوم", permission: "stats.view", level: "info" },
  { kind: "order.low_profit", label: "طلب ربحه أقل من الحد", permission: "stats.view", level: "warning" },
  { kind: "report.weekly", label: "تقرير الأسبوع (كل أحد)", permission: "stats.view", level: "info" },
  { kind: "report.monthly", label: "تقرير الشهر (أول كل شهر)", permission: "stats.view", level: "info" },
  { kind: "push.test", label: "إشعار تجربة", permission: null, level: "info" },
];

const BY_KIND = new Map(PUSH_KINDS.map((k) => [k.kind, k]));

export function kindDef(kind: string): PushKindDef | undefined {
  return BY_KIND.get(kind);
}

export function isKnownKind(kind: string): boolean {
  return BY_KIND.has(kind);
}
