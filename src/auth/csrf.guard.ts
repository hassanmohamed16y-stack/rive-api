import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import {
  ACCESS_COOKIE,
  CSRF_COOKIE,
  CSRF_HEADER,
  allowedCookieSessionOrigins,
  cookiesOf,
  csrfMatchesSession,
  hasAuthCookie,
  sameSecret,
  sessionIdOfAccessToken,
} from "./auth-cookies";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Public auth routes: they never act on a cookie session, so stale cookies must not block them. */
const PUBLIC_AUTH =
  /^\/api\/v1\/auth\/(login|register|2fa\/verify|forgot-password|reset-password|verify-email\/confirm)\/?$/i;

/**
 * CSRF protection for cookie sessions (ADMIN-TOK-01). A browser attaches cookies to a request that another site makes; it cannot attach
 * a header the attacker does not know. So an unsafe request that is authenticated ONLY by a cookie must carry
 *   1. an Origin that is the DASHBOARD (ADMIN_FRONTEND_URL only: the public store origin is not trusted, P2b-S2-2), and
 *   2. X-CSRF-Token equal to the HttpOnly rive_csrf cookie (constant-time compare), and, when the access cookie names a login session,
 *      signed for THAT session (P2b-S2-17: a value planted from a sibling subdomain is not signed for it).
 * Requests with an Authorization header are not cookie-authenticated and are left alone (a cross-site page cannot set that header
 * without CORS permission, which the allowlist denies), as are requests with no auth cookie at all.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ method?: string; originalUrl?: string; url?: string; headers: Record<string, unknown> }>();
    if (SAFE_METHODS.has(String(req.method).toUpperCase())) return true;
    if (req.headers.authorization || !hasAuthCookie(req)) return true;
    const path = String(req.originalUrl ?? req.url ?? "").split("?")[0];
    if (PUBLIC_AUTH.test(path)) return true;

    const origin = req.headers.origin;
    if (typeof origin !== "string" || !allowedCookieSessionOrigins().includes(origin)) {
      throw new ForbiddenException({ message: "Request origin is not allowed", code: "CSRF_ORIGIN" });
    }
    if (!sameSecret(req.headers[CSRF_HEADER], cookiesOf(req)[CSRF_COOKIE])) {
      throw new ForbiddenException({ message: "CSRF token missing or wrong", code: "CSRF_TOKEN" });
    }
    const sid = sessionIdOfAccessToken(cookiesOf(req)[ACCESS_COOKIE]);
    if (sid && !csrfMatchesSession(req.headers[CSRF_HEADER], sid)) {
      throw new ForbiddenException({ message: "CSRF token missing or wrong", code: "CSRF_TOKEN" });
    }
    return true;
  }
}
