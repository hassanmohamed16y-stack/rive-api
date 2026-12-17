import { createHash, timingSafeEqual } from "crypto";

/** Constant-time string comparison (compares SHA-256 digests, so lengths do not leak). */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}
