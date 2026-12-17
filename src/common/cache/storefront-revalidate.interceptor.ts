import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from "@nestjs/common";
import { Observable } from "rxjs";
import { tap } from "rxjs/operators";

/** Admin write routes whose result the storefront shows (prices, stock, names, banners, shipping, settings, pages). */
export const STOREFRONT_WRITE_PATH =
  /^\/api\/v1\/(products|categories|collections|banners|bundles|shipping-zones|static-pages|settings\/site)(\/|$)/i;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export const REVALIDATE_DEBOUNCE_MS = 2000;

/**
 * After an ADMIN changes catalog data, tell the storefront to drop its page cache now instead of waiting for the 60 s timer.
 * Configured by STORE_REVALIDATE_URL (e.g. http://store:3000/api/revalidate) and STORE_REVALIDATE_SECRET; both missing = does nothing.
 * Debounced (a burst of edits = one call), time-capped, never throws and never delays the admin's response.
 * Checkout does not pass here: /orders is not in the list, so selling stock never purges the cache.
 */
@Injectable()
export class StorefrontRevalidateInterceptor implements NestInterceptor {
  private readonly logger = new Logger(StorefrontRevalidateInterceptor.name);
  private timer: NodeJS.Timeout | null = null;

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context
      .switchToHttp()
      .getRequest<{ method?: string; originalUrl?: string; url?: string; user?: unknown }>();
    const path = (req.originalUrl ?? req.url ?? "").split("?")[0];
    const relevant = WRITE_METHODS.has(String(req.method)) && STOREFRONT_WRITE_PATH.test(path);
    return next.handle().pipe(tap({ next: () => relevant && req.user && this.schedule() }));
  }

  private schedule() {
    if (!process.env.STORE_REVALIDATE_URL || !process.env.STORE_REVALIDATE_SECRET) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.send(), REVALIDATE_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  private async send() {
    this.timer = null;
    try {
      const res = await fetch(process.env.STORE_REVALIDATE_URL as string, {
        method: "POST",
        headers: { "x-revalidate-secret": process.env.STORE_REVALIDATE_SECRET as string },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok)
        this.logger.warn(`Storefront revalidate answered HTTP ${res.status}; the pages refresh on their own timer`);
    } catch (error) {
      this.logger.warn(
        `Storefront revalidate failed (${error instanceof Error ? error.name : "error"}); the pages refresh on their own timer`,
      );
    }
  }
}
