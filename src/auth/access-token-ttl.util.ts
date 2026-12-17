/**
 * Access tokens stay short-lived: the admin app refreshes them silently, and a device that
 * is signed out (or a stolen token) must stop working quickly. JWT_EXPIRATION can shorten
 * the lifetime but never make it longer than MAX_ACCESS_TOKEN_SECONDS.
 */
export const DEFAULT_ACCESS_TOKEN_SECONDS = 15 * 60;
export const MAX_ACCESS_TOKEN_SECONDS = 60 * 60;

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

export function resolveAccessTokenTtlSeconds(raw: string | undefined = process.env.JWT_EXPIRATION): number {
  const match = /^(\d+)\s*([smhd])$/.exec((raw ?? "").trim());
  if (!match) return DEFAULT_ACCESS_TOKEN_SECONDS;
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2]];
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_ACCESS_TOKEN_SECONDS;
  return Math.min(seconds, MAX_ACCESS_TOKEN_SECONDS);
}
