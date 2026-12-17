import { ExecutionContext, Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";

const PRIVATE_IP = /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * True for calls made from inside the server (the store rendering a page, the
 * cron job), never for visitors: every visitor reaches the backend through the
 * Caddy proxy, which always adds X-Forwarded-For, and the backend port is not
 * published outside the Docker network.
 */
export function isInternalRequest(req: {
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string | null };
}): boolean {
  if (req.headers?.["x-forwarded-for"]) return false;
  const ip = String(req.socket?.remoteAddress ?? "");
  return ip === "::1" || PRIVATE_IP.test(ip);
}

/**
 * Rate limits for visitors only. Without this, every page the store renders for
 * every shopper counted against ONE address (the server's own) and busy moments
 * hit the 120-per-minute limit, so pages failed to load. Switched on in
 * production with THROTTLE_SKIP_INTERNAL=true (off in tests, which call from
 * 127.0.0.1 and must still see the limits).
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (process.env.THROTTLE_SKIP_INTERNAL === "true") {
      const req = context.switchToHttp().getRequest();
      if (isInternalRequest(req)) return true;
    }
    return super.shouldSkip(context);
  }
}
