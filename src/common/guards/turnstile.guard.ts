import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from "@nestjs/common";

export const TURNSTILE_HEADER = "x-turnstile-token";
const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Public, anonymous routes a bot would hit: sign-in, sign-up, password reset, coupon guessing, order tracking, checkout. */
export const TURNSTILE_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/api\/v1\/auth\/(register|forgot-password)\/?$/i },
  { method: "POST", path: /^\/api\/v1\/coupons\/validate\/?$/i },
  { method: "POST", path: /^\/api\/v1\/orders\/track\/?$/i },
  { method: "POST", path: /^\/api\/v1\/orders\/?$/i },
];
/** Staff sign-in is only checked when the dashboard shows the widget too (TURNSTILE_PROTECT_LOGIN=true). */
const LOGIN = { method: "POST", path: /^\/api\/v1\/auth\/login\/?$/i };

/**
 * Cloudflare Turnstile bot check. OFF unless TURNSTILE_SECRET is set (nothing changes by default). When on, the listed routes need the
 * header `X-Turnstile-Token` (the widget's response); Cloudflare's siteverify decides.
 *
 * Availability first: if Cloudflare cannot be reached (network error, timeout, 5xx) the request is let through with a warning, because
 * a bot check must never stop real customers from buying. An explicit "not a human" answer, a missing token or a reused/expired token is
 * refused (403 TURNSTILE_FAILED). The other defences (rate limits, account lockout, idempotency) stay in force either way.
 * Agent/n8n/webhook/internal routes are not in the list and are never affected.
 */
@Injectable()
export class TurnstileGuard implements CanActivate {
  private readonly logger = new Logger(TurnstileGuard.name);

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const secret = process.env.TURNSTILE_SECRET;
    if (!secret) return true;
    const req = context.switchToHttp().getRequest<{
      method?: string;
      originalUrl?: string;
      url?: string;
      ip?: string;
      headers: Record<string, unknown>;
    }>();
    const path = String(req.originalUrl ?? req.url ?? "").split("?")[0];
    const method = String(req.method).toUpperCase();
    const routes = process.env.TURNSTILE_PROTECT_LOGIN === "true" ? [...TURNSTILE_ROUTES, LOGIN] : TURNSTILE_ROUTES;
    if (!routes.some((r) => r.method === method && r.path.test(path))) return true;

    const token = req.headers[TURNSTILE_HEADER];
    if (typeof token !== "string" || token.length < 10 || token.length > 2048) {
      throw new ForbiddenException({ message: "Bot check required", code: "TURNSTILE_FAILED" });
    }
    let outcome: boolean | "unreachable";
    try {
      const res = await fetch(VERIFY_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret, response: token, ...(req.ip ? { remoteip: req.ip } : {}) }).toString(),
        signal: AbortSignal.timeout(3000),
      });
      outcome = res.ok ? ((await res.json()) as { success?: boolean }).success === true : "unreachable";
    } catch {
      outcome = "unreachable";
    }
    if (outcome === "unreachable") {
      this.logger.warn("Turnstile could not be reached; the request was let through");
      return true;
    }
    if (!outcome) throw new ForbiddenException({ message: "Bot check failed", code: "TURNSTILE_FAILED" });
    return true;
  }
}
