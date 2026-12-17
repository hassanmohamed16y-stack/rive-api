/**
 * How many reverse-proxy hops the API trusts for X-Forwarded-For (Express "trust proxy").
 * The rate limiter keys on the address this produces, so it must match the real topology:
 *   - 1 (default): Caddy -> backend (deploy/docker-compose*.yml).
 *   - 2: Cloudflare -> Caddy -> backend (see docs/CLOUDFLARE_EMAIL_STAGING.md).
 *   - 0: the backend is reached directly; X-Forwarded-For is ignored.
 * An invalid value stops the start instead of silently trusting forged headers.
 */
export function resolveTrustProxyHops(raw: string | undefined): number {
  const text = (raw ?? "").trim();
  if (text === "") return 1;
  if (!/^\d+$/.test(text)) {
    throw new Error("TRUST_PROXY_HOPS must be a whole number between 0 and 10");
  }
  const hops = Number(text);
  if (hops > 10) throw new Error("TRUST_PROXY_HOPS must be a whole number between 0 and 10");
  return hops;
}
