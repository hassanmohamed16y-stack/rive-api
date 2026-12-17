/**
 * T11: anti-fraud rules, OFF by default. Pure functions, no database and no environment access here.
 *
 * FRAUD_RULES_MODE=off (default) does nothing at all. FRAUD_RULES_MODE=flag evaluates every new order AFTER it is created and, when the
 * score reaches FRAUD_MIN_SCORE, leaves an internal note on the order for staff. It never blocks, cancels or delays an order: a false
 * positive costs a staff glance, never a lost sale. (Blocking would be a separate, owner-decided mode.)
 */
export type FraudMode = "off" | "flag";

export interface FraudConfig {
  mode: FraudMode;
  minScore: number;
  highCodEgp: number;
  blockedPhones: ReadonlySet<string>;
}

export interface FraudSignals {
  phone: string;
  customerName: string;
  isCod: boolean;
  total: number;
  /** Other orders from the same phone in the last 24 hours (the order being checked excluded). */
  otherOrdersLast24h: number;
  /** Cancelled or expired orders from the same phone in the last 30 days. */
  cancelledLast30d: number;
  /** Delivered orders ever from the same phone. */
  deliveredEver: number;
}

export type FraudReasonCode = "BLOCKED_PHONE" | "VELOCITY" | "REPEAT_CANCELLER" | "HIGH_COD_NEW_CUSTOMER" | "JUNK_NAME";
export interface FraudVerdict {
  score: number;
  reasons: Array<{ code: FraudReasonCode; weight: number }>;
  flagged: boolean;
}

export const FRAUD_DEFAULTS = { minScore: 50, highCodEgp: 5000 } as const;
export const VELOCITY_THRESHOLD = 4;
export const REPEAT_CANCEL_THRESHOLD = 2;

const digits = (s: string) => s.replace(/\D/g, "");

/** Reads the settings. Anything but exactly "flag" means off (a typo can never turn blocking-like behaviour on). */
export function fraudConfigFromEnv(env: Record<string, string | undefined>): FraudConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    mode: (env.FRAUD_RULES_MODE ?? "").trim().toLowerCase() === "flag" ? "flag" : "off",
    minScore: num(env.FRAUD_MIN_SCORE, FRAUD_DEFAULTS.minScore),
    highCodEgp: num(env.FRAUD_HIGH_COD_EGP, FRAUD_DEFAULTS.highCodEgp),
    blockedPhones: new Set(
      (env.FRAUD_BLOCKED_PHONES ?? "")
        .split(",")
        .map((p) => digits(p))
        .filter(Boolean),
    ),
  };
}

const looksJunk = (name: string): boolean => {
  const n = name.trim();
  if (!/\p{L}/u.test(n)) return true; // no letter at all
  return /(.)\1{4,}/u.test(n); // one character repeated 5+ times in a row
};

export function evaluateFraud(s: FraudSignals, cfg: FraudConfig): FraudVerdict {
  const reasons: FraudVerdict["reasons"] = [];
  const add = (code: FraudReasonCode, weight: number) => reasons.push({ code, weight });
  if (cfg.blockedPhones.has(digits(s.phone))) add("BLOCKED_PHONE", 100);
  if (s.otherOrdersLast24h >= VELOCITY_THRESHOLD) add("VELOCITY", 40);
  if (s.cancelledLast30d >= REPEAT_CANCEL_THRESHOLD) add("REPEAT_CANCELLER", 30);
  if (s.isCod && s.total >= cfg.highCodEgp && s.deliveredEver === 0) add("HIGH_COD_NEW_CUSTOMER", 30);
  if (looksJunk(s.customerName)) add("JUNK_NAME", 20);
  const score = reasons.reduce((a, r) => a + r.weight, 0);
  return { score, reasons, flagged: score >= cfg.minScore };
}

/** The staff-facing note (Arabic first, codes after so it can be searched). No phone number, no name. */
export function fraudNoteText(v: FraudVerdict): string {
  const label: Record<FraudReasonCode, string> = {
    BLOCKED_PHONE: "رقم في قائمة الحظر",
    VELOCITY: "طلبات كثيرة من نفس الرقم خلال 24 ساعة",
    REPEAT_CANCELLER: "إلغاءات متكررة من نفس الرقم خلال 30 يومًا",
    HIGH_COD_NEW_CUSTOMER: "طلب دفع عند الاستلام بمبلغ كبير من رقم بلا توصيل سابق",
    JUNK_NAME: "اسم يبدو غير حقيقي",
  };
  return `⚠️ فحص الاحتيال (للمراجعة فقط، لم يتغير شيء في الطلب): النقاط ${v.score}\n${v.reasons.map((r) => `- ${label[r.code]} [${r.code}] +${r.weight}`).join("\n")}`;
}
