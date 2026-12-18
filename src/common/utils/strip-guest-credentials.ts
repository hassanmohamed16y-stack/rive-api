/**
 * RIV-REV-075: the guest access token is the *customer's* bearer credential for a guest order.
 * Staff screens, exports and logs must never see it, so every admin order response passes through here.
 */
export const GUEST_CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  "guestAccessToken",
  "guestAccessTokenHash",
  "guestAccessTokenExpiresAt",
]);

export function stripGuestCredentials<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripGuestCredentials(v)) as unknown as T;
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (GUEST_CREDENTIAL_KEYS.has(k)) continue;
    out[k] = stripGuestCredentials(v);
  }
  return out as T;
}
