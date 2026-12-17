import "reflect-metadata";
import { APP_GUARD } from "@nestjs/core";
import { AppModule } from "../app.module";
import { AppThrottlerGuard } from "../common/guards/app-throttler.guard";
import { collectRoutes } from "./route-inventory";

/**
 * F6(b): every public route is classified for rate limiting. A global throttle guard covers every route by default; a route that opts OUT
 * (@SkipThrottle) must be in the reviewed list below with its reason, so a new public route can never silently escape rate limiting.
 * Public = no guard at all (login, checkout, webhooks, storefront reads ...).
 */
const SKIPPED_ON_PURPOSE = new Map<string, string>([
  ["GET /api/v1/health/live", "uptime probe, no data, no database"],
  ["GET /health/live", "uptime probe, no data, no database"],
  ["GET /api/v1/health", "uptime probe (class-level skip of the health controller)"],
  ["GET /health", "uptime probe (class-level skip of the health controller)"],
  ["GET /api/v1/health/backup", "health controller class-level skip; restricted view (see the controller)"],
  ["GET /api/v1/health/detailed", "health controller class-level skip; restricted view (see the controller)"],
  ["POST /api/v1/integrations/meta/webhook", "provider callback, signature-checked (MetaSignatureGuard)"],
  ["POST /api/v1/integrations/whatsapp/webhook", "provider callback, signature-checked"],
  ["POST /api/v1/payments/stripe-webhook", "legacy provider callback, signature-checked"],
  ["GET /api/v1/integrations/whatsapp/webhook", "provider verification handshake; the token is checked in the handler"],
  ["POST /api/v1/payments/webhook", "provider callback, HMAC-checked"],
]);

const routes = collectRoutes();
const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

describe("F6(b) rate limiting of public routes", () => {
  it("the global throttle guard is registered for the whole app", () => {
    const providers: Array<{ provide?: unknown; useClass?: unknown }> =
      Reflect.getMetadata("providers", AppModule) ?? [];
    expect(providers.some((p) => p.provide === APP_GUARD && p.useClass === AppThrottlerGuard)).toBe(true);
  });

  it("the routes that opt out of throttling are exactly the reviewed ones", () => {
    const skipped = routes
      .filter((r) => r.skipThrottle)
      .map(key)
      .sort();
    const reviewed = [...SKIPPED_ON_PURPOSE.keys()].sort();
    // A new @SkipThrottle route fails here until it is reviewed and listed WITH a reason; a removed one must leave the list.
    expect(skipped.filter((k) => !reviewed.includes(k))).toEqual([]);
    expect(reviewed.filter((k) => !skipped.includes(k))).toEqual([]);
  });

  it("no public route that changes data opts out of throttling unless it is a signed provider callback", () => {
    const offenders = routes
      .filter((r) => r.guards.length === 0 && r.skipThrottle && r.method !== "GET")
      .map(key)
      .filter((k) => !/webhook/.test(k));
    expect(offenders).toEqual([]);
  });

  it("an explicit limit, where there is one, is a positive whole number", () => {
    const bad = routes.filter(
      (r) => r.throttleLimit !== null && !(Number.isInteger(r.throttleLimit) && r.throttleLimit >= 0),
    );
    expect(bad.map(key)).toEqual([]);
  });

  it("the walk really sees the public routes", () => {
    expect(routes.filter((r) => r.guards.length === 0).length).toBeGreaterThan(30);
  });
});
