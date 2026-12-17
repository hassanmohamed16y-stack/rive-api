import { createHmac } from "crypto";

/**
 * D3: privacy-safe visit counting. Nothing here is stored as such: the visitor key is a keyed hash of (day, IP, browser string)
 * whose key is derived from a server secret AND the day, so the same person has a different, unlinkable key every day and nobody
 * can turn a key back into an IP. Keys live for two days only (idempotency and "unique today"); the long-term rows are counts.
 */
export const PAGE_TYPES = ["home", "category", "collection", "product", "cart", "checkout", "page", "other"] as const;
export type VisitPageType = (typeof PAGE_TYPES)[number];
export const REFERRER_KINDS = ["direct", "internal", "search", "social", "other"] as const;
export type VisitReferrer = (typeof REFERRER_KINDS)[number];

const dayKey = (secret: string, day: string) => createHmac("sha256", secret).update(`visit-day:${day}`).digest();

/** Same person + same day -> same key; any other day -> unrelated key. 32 hex characters (128 bits). */
export function visitorKey(secret: string, day: string, ip: string, userAgent: string): string {
  return createHmac("sha256", dayKey(secret, day)).update(`v\n${ip}\n${userAgent}`).digest("hex").slice(0, 32);
}

/** One page view = one random id made by the browser; the same id sent twice (a retry) is counted once. */
export function viewKey(secret: string, day: string, viewId: string): string {
  return createHmac("sha256", dayKey(secret, day)).update(`w\n${viewId}`).digest("hex").slice(0, 32);
}

const BOT =
  /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptime|monitor|curl\/|wget|python-requests|httpclient|facebookexternalhit|preview/i;
/** Cheap bot filter on the browser string. A missing browser string is treated as a bot. */
export function looksLikeBot(userAgent: string | undefined): boolean {
  return !userAgent || userAgent.length < 8 || BOT.test(userAgent);
}

/** At most this many page views per visitor key per minute are counted (the rest are dropped without an error). */
export const VISIT_CAP_PER_KEY_PER_MINUTE = 30;
const MAX_TRACKED_KEYS = 20_000;

export class MinuteCap {
  private minute = -1;
  private counts = new Map<string, number>();
  constructor(
    private readonly cap = VISIT_CAP_PER_KEY_PER_MINUTE,
    private readonly maxKeys = MAX_TRACKED_KEYS,
  ) {}
  /** true = may count. Memory is bounded: the table is emptied every minute and refuses new keys when it is full. */
  allow(key: string, nowMs: number): boolean {
    const m = Math.floor(nowMs / 60_000);
    if (m !== this.minute) {
      this.minute = m;
      this.counts.clear();
    }
    const n = this.counts.get(key) ?? 0;
    if (n >= this.cap) return false;
    if (n === 0 && this.counts.size >= this.maxKeys) return false;
    this.counts.set(key, n + 1);
    return true;
  }
}
