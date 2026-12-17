import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { isLocalOnlyEnvironment } from "../common/utils/environment";
import { parseOrigins } from "../common/utils/origin";
import { resolveAccessTokenTtlSeconds } from "./access-token-ttl.util";
import { resolveJwtSecret } from "./jwt-secret.util";

/**
 * Cookie sessions for the admin dashboard (ADMIN-TOK-01): the access and refresh tokens live in HttpOnly cookies, so a script that runs
 * in the page (XSS) can no longer read them. Opt-in per request with the header `X-Auth-Mode: cookie`; everything else keeps working with
 * Bearer tokens in the body exactly as before (the storefront, scripts, n8n).
 *
 * - rive_at   access JWT           HttpOnly, Path=/api
 * - rive_rt   refresh token        HttpOnly, Path=/api/v1/auth/session  (sent only to the session routes)
 * - rive_csrf CSRF secret          HttpOnly, Path=/api; the same value is returned in the body and must come back in `X-CSRF-Token`
 *   on every unsafe request that is authenticated by a cookie (see CsrfGuard). A page on another site can neither read the body nor
 *   guess the value.
 * SameSite=Strict by default (admin.example.com and api.example.com are the same site). If the dashboard and the API are on different
 * registrable domains set AUTH_COOKIE_SAMESITE=none (needs Secure, and the CSRF header + Origin check then carry the protection).
 */
export const ACCESS_COOKIE = "rive_at";
export const REFRESH_COOKIE = "rive_rt";
export const CSRF_COOKIE = "rive_csrf";
export const AUTH_MODE_HEADER = "x-auth-mode";
export const CSRF_HEADER = "x-csrf-token";
export const REFRESH_COOKIE_PATH = "/api/v1/auth/session";
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

type HeaderBag = { headers?: Record<string, unknown> };

export function parseCookies(header: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (!(name in out)) {
      try {
        out[name] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // a malformed value is ignored, never trusted
      }
    }
  }
  return out;
}

export const cookiesOf = (req: HeaderBag) => parseCookies(req.headers?.cookie);
export const wantsCookieMode = (req: HeaderBag) =>
  String(req.headers?.[AUTH_MODE_HEADER] ?? "").toLowerCase() === "cookie";
export const hasAuthCookie = (req: HeaderBag) => {
  const c = cookiesOf(req);
  return Boolean(c[ACCESS_COOKIE] || c[REFRESH_COOKIE]);
};

/**
 * The ONLY origins that may use a cookie session (P2b-S2-2): the dashboard. The public store origin is deliberately absent: it is the
 * most exposed origin (user content, third-party scripts), so a script running there must not be able to ride an admin's cookies.
 */
export function allowedCookieSessionOrigins(): string[] {
  const list = parseOrigins(process.env.ADMIN_FRONTEND_URL);
  if (isLocalOnlyEnvironment())
    list.push("http://localhost:3000", "http://localhost:3001", "http://127.0.0.1:3000", "http://127.0.0.1:3001");
  return list;
}

/**
 * Passport extractor: the access token from the cookie (the Authorization header is tried first by the strategy).
 * A browser CORS request carries an Origin header; if it is not the dashboard the cookie is ignored (the request is anonymous), so
 * script on the store origin cannot read admin data with the admin's cookies. No Origin (not a CORS request) = unchanged.
 */
export const accessTokenFromCookie = (req: HeaderBag): string | null => {
  const origin = req.headers?.origin;
  if (typeof origin === "string" && !allowedCookieSessionOrigins().includes(origin)) return null;
  return cookiesOf(req)[ACCESS_COOKIE] ?? null;
};

/** The session id (`sid`) inside an access JWT, read WITHOUT verifying it (the auth guard verifies it later; this only binds the CSRF value). */
export function sessionIdOfAccessToken(token: unknown): string | undefined {
  if (typeof token !== "string") return undefined;
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    const sid = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { sid?: unknown }).sid;
    return typeof sid === "string" && sid ? sid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * P2b-S2-17: the CSRF value is bound to the login session: `<random>.<HMAC(server secret, random + sid)>`. A plain double-submit value
 * can be planted from a sibling subdomain (cookie tossing); a value signed for ANOTHER session, or not signed at all, no longer passes.
 */
export function csrfTokenForSession(sid: string, random = newCsrfToken()): string {
  const mac = createHmac("sha256", resolveJwtSecret()).update(`csrf:${random}.${sid}`).digest("hex");
  return `${random}.${mac}`;
}
export function csrfMatchesSession(token: unknown, sid: string): boolean {
  if (typeof token !== "string") return false;
  const [random, mac, ...rest] = token.split(".");
  if (!random || !mac || rest.length > 0) return false;
  return sameSecret(token, csrfTokenForSession(sid, random));
}

/**
 * RIV-REV-066: Secure is ON in every environment that is not a developer machine / the test runner (production, staging, qa, unset
 * NODE_ENV, cloud deployments...), decided by the single isLocalOnlyEnvironment() definition. Only a local environment may be plain
 * HTTP; AUTH_COOKIE_SECURE=true forces it there for HTTPS tests, but nothing can turn it off outside local.
 */
export function cookieFlags(env: Record<string, string | undefined> = process.env) {
  const sameSite = (env.AUTH_COOKIE_SAMESITE ?? "strict").toLowerCase() === "none" ? "none" : "strict";
  const secure = sameSite === "none" || !isLocalOnlyEnvironment(env.NODE_ENV, env) || env.AUTH_COOKIE_SECURE === "true";
  return { sameSite, secure } as const;
}
const flags = cookieFlags;

interface ResponseLike {
  cookie(name: string, value: string, options: Record<string, unknown>): unknown;
  clearCookie(name: string, options: Record<string, unknown>): unknown;
}

export function newCsrfToken(): string {
  return randomBytes(32).toString("hex");
}

/** Sets the three cookies and returns the CSRF value for the response body. */
export function setAuthCookies(
  res: ResponseLike,
  tokens: { accessToken: string; refreshToken: string },
  csrfOverride?: string,
): string {
  // Bound to the session when the access token carries a sid (P2b-S2-17); a plain random value otherwise.
  const sid = sessionIdOfAccessToken(tokens.accessToken);
  const csrf = csrfOverride ?? (sid ? csrfTokenForSession(sid) : newCsrfToken());
  const { sameSite, secure } = flags();
  const base = { httpOnly: true, secure, sameSite };
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    ...base,
    path: "/api",
    maxAge: resolveAccessTokenTtlSeconds() * 1000,
  });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...base,
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_TTL_SECONDS * 1000,
  });
  res.cookie(CSRF_COOKIE, csrf, { ...base, path: "/api", maxAge: REFRESH_TTL_SECONDS * 1000 });
  return csrf;
}

export function clearAuthCookies(res: ResponseLike) {
  const { sameSite, secure } = flags();
  const base = { httpOnly: true, secure, sameSite };
  res.clearCookie(ACCESS_COOKIE, { ...base, path: "/api" });
  res.clearCookie(REFRESH_COOKIE, { ...base, path: REFRESH_COOKIE_PATH });
  res.clearCookie(CSRF_COOKIE, { ...base, path: "/api" });
}

export function sameSecret(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || !a || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
