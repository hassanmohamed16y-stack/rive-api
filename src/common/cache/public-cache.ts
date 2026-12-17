import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from "@nestjs/common";
import { Observable } from "rxjs";
import { tap } from "rxjs/operators";

/** Metadata key: the route is public catalog data that a shared cache (CDN) may keep for a few seconds. */
export const PUBLIC_CACHE_KEY = "rive:public-cache";

export interface PublicCacheOptions {
  /** How long a shared cache may serve it without asking the server (seconds). */
  sMaxAge: number;
  /** After that, how long it may still serve the old copy while it fetches a new one (seconds). */
  staleWhileRevalidate: number;
}

/**
 * Adds `Cache-Control: public, max-age=0, s-maxage=N, stale-while-revalidate=M` to a SUCCESSFUL answer of a public catalog route.
 *
 * Why it is safe (and tested):
 * - only routes without any guard may use it (see public-cache.spec.ts, which scans every controller);
 * - a request that carries credentials (Authorization or Cookie) gets `private, no-store` instead, so a shared cache can never keep or
 *   hand out something that was built for a signed-in user;
 * - errors (4xx/5xx, maintenance 503) never get the header, so a failure is not cached;
 * - `max-age=0` keeps browsers revalidating with the ETag; only a shared cache (CDN) serves it for `s-maxage`.
 * Worst-case staleness a shopper can see through a CDN: s-maxage + stale-while-revalidate (the price charged is always read from the
 * database at checkout, never from a cached page).
 */
@Injectable()
export class PublicCacheInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<{ headers?: Record<string, unknown> }>();
    const response = http.getResponse<{ setHeader(name: string, value: string): void }>();
    const options = Reflect.getMetadata(PUBLIC_CACHE_KEY, context.getHandler()) as PublicCacheOptions | undefined;
    return next.handle().pipe(
      tap(() => {
        if (!options) return;
        const hasCredentials = Boolean(request.headers?.authorization || request.headers?.cookie);
        response.setHeader(
          "Cache-Control",
          hasCredentials
            ? "private, no-store"
            : `public, max-age=0, s-maxage=${options.sMaxAge}, stale-while-revalidate=${options.staleWhileRevalidate}`,
        );
      }),
    );
  }
}

export function PublicCache(sMaxAge = 30, staleWhileRevalidate = 60) {
  return applyDecorators(
    SetMetadata(PUBLIC_CACHE_KEY, { sMaxAge, staleWhileRevalidate } satisfies PublicCacheOptions),
    UseInterceptors(PublicCacheInterceptor),
  );
}
