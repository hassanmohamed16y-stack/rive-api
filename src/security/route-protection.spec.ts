import "reflect-metadata";
import { collectRoutes } from "./route-inventory";

/**
 * Static audit of every HTTP route (no database needed):
 * - every /admin/ route needs a logged-in ADMIN (JwtAuthGuard + RolesGuard + Roles("ADMIN"));
 * - every route with @RequirePermission is behind JwtAuthGuard + PermissionsGuard;
 * - routes reachable without any guard must be listed in PUBLIC_ROUTES below, so a new
 *   public route is always a conscious, reviewed decision.
 */

/**
 * Every route anyone can call, reviewed one by one. Each is public on purpose:
 * - storefront reads (catalog, pages, public settings) and order tracking by number + phone;
 * - login / register / password reset / 2FA step (rate-limited, no data without credentials);
 * - payment, Meta, WhatsApp and Telegram webhooks: each verifies its own signature or secret;
 * - /internal/ cron routes: each checks INTERNAL_CRON_SECRET in the handler (timing-safe).
 * Adding a public route makes this test fail until it is reviewed and listed here.
 */
const PUBLIC_ROUTES = new Set<string>([
  // Uptime probes: liveness returns {status:"ok"} with no DB access; readiness returns ok/503 only.
  "GET /health/live",
  "GET /api/v1/health/live",
  "GET /health/ready",
  "GET /api/v1/health/ready",
  // RIV-REV-090: guest browser sessions. Public on purpose: the bearer is the 256-bit opaque session id (only its SHA-256 is stored),
  // an append additionally needs the order's own access token (verified), and every route is throttled.
  "POST /api/v1/guest-sessions/entries",
  "GET /api/v1/guest-sessions/entries",
  "POST /api/v1/guest-sessions/clear",
  "GET /api/v1/banners",
  "GET /banners",
  "GET /api/v1/bundles",
  "GET /api/v1/bundles/:id",
  "GET /api/v1/categories",
  "GET /api/v1/collections",
  "GET /api/v1/collections/:slug",
  "GET /api/v1/products",
  "GET /api/v1/products/:slug",
  "GET /api/v1/products/redirect/:slug", // A6: old slug -> current slug, public like the product page
  "GET /api/v1/products/:productId/reviews",
  "GET /api/v1/settings/site/public",
  "GET /api/v1/shipping-zones",
  "GET /shipping-zones",
  "GET /api/v1/static-pages/:slug",
  "GET /static-pages/:slug",
  "GET /api/v1/system-lists/:listTypeKey/items",
  "GET /system-lists/:listTypeKey/items",
  "POST /api/v1/coupons/validate",
  // D3: anonymous page-view counter (category words only, throttled, keys are unlinkable daily hashes, always 204)
  "POST /api/v1/visits",
  "POST /api/v1/orders/track",
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/register",
  "POST /api/v1/auth/refresh",
  "POST /api/v1/auth/logout",
  // Dashboard cookie session: they carry their own proof (HttpOnly refresh cookie + CSRF header, see csrf.guard.ts), not a Bearer guard.
  "POST /api/v1/auth/session/refresh",
  "POST /api/v1/auth/session/logout",
  "GET /api/v1/auth/session/csrf",
  "POST /api/v1/auth/forgot-password",
  "POST /api/v1/auth/reset-password",
  "POST /api/v1/auth/verify-email/confirm",
  "POST /api/v1/auth/2fa/verify",
  "POST /api/v1/payments/paymob-webhook",
  "POST /api/v1/payments/webhook",
  "POST /api/v1/payments/stripe-webhook",
  "GET /api/v1/integrations/meta/webhook",
  "GET /api/v1/integrations/whatsapp/webhook",
  "POST /api/v1/telegram/webhook",
  "GET /api/v1/internal/agent-events/dispatch",
  "POST /api/v1/internal/agent-events/dispatch",
  "POST /api/v1/internal/auth/cleanup-login-locks", // same shared-secret check as the other internal jobs
  "POST /api/v1/internal/auth/cleanup-refresh-tokens", // same shared-secret check as the other internal jobs
  "POST /api/v1/internal/cart-sessions/purge", // same shared-secret check as the other internal jobs
  "POST /api/v1/internal/guest-sessions/purge", // same shared-secret check as the other internal jobs
  "POST /api/v1/internal/expire-reservations",
  "POST /api/v1/internal/meta-capi-sweep",
  "POST /api/v1/internal/notifications/dispatch", // same shared-secret check as the other internal jobs
  "POST /api/v1/internal/reconcile-paymob",
  "POST /api/v1/internal/telegram/daily-report",
]);

const routes = collectRoutes();

describe("route protection audit", () => {
  it("finds the application's routes", () => {
    expect(routes.length).toBeGreaterThan(150);
  });

  it("public routes that no longer exist are removed from the list", () => {
    const existing = new Set(routes.map((r) => `${r.method} ${r.path}`));
    expect([...PUBLIC_ROUTES].filter((r) => !existing.has(r))).toEqual([]);
  });

  it("every /admin/ route requires a logged-in ADMIN", () => {
    const offenders = routes
      .filter((r) => /\/admin(\/|$)/.test(r.path))
      .filter(
        (r) => !(r.guards.includes("JwtAuthGuard") && r.guards.includes("RolesGuard") && r.roles.includes("ADMIN")),
      )
      .map((r) => `${r.method} ${r.path} (${r.controller})`);
    expect(offenders).toEqual([]);
  });

  it("every route with a permission check is behind login and the permissions guard", () => {
    const offenders = routes
      .filter((r) => r.permissions.length > 0)
      .filter((r) => !(r.guards.includes("JwtAuthGuard") && r.guards.includes("PermissionsGuard")))
      .map((r) => `${r.method} ${r.path} (${r.controller})`);
    expect(offenders).toEqual([]);
  });

  it("routes without any guard are only the reviewed public ones", () => {
    const unguarded = routes
      .filter((r) => r.guards.length === 0)
      .filter((r) => !PUBLIC_ROUTES.has(`${r.method} ${r.path}`))
      .map((r) => `${r.method} ${r.path} (${r.controller})`);
    expect(unguarded).toEqual([]);
  });
});
