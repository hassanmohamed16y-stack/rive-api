import { createHash } from "node:crypto";

/**
 * A stable key for "the same mailbox", used for the guest coupon limit (once per customer).
 * Lower-case, trimmed, and the "+tag" part of the local name removed, so a+1@x.com and A@x.com are one key.
 * For Gmail (gmail.com / googlemail.com) the dots in the local name do not matter either, so a.b@gmail.com and ab@gmail.com are one key.
 * Only the SHA-256 is stored on the order; null for a missing or malformed address.
 */
export function normalizeEmailForUsage(email?: string | null): string | null {
  if (typeof email !== "string") return null;
  const value = email.trim().toLowerCase();
  if (value.length === 0 || value.length > 254) return null;
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1) return null;
  let local = value.slice(0, at).split("+")[0];
  let domain = value.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  if (!local || !domain.includes(".")) return null;
  return `${local}@${domain}`;
}

export function emailUsageKey(email?: string | null): string | null {
  const normalized = normalizeEmailForUsage(email);
  return normalized ? createHash("sha256").update(`rive-email-usage:${normalized}`).digest("hex") : null;
}
