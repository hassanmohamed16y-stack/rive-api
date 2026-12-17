import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { verify } from "jsonwebtoken";
import { JWT_ALGORITHM, resolveJwtSecret } from "../auth/jwt-secret.util";
import { SettingsService } from "./settings.service";

/**
 * Path prefixes that stay open while the store is closed:
 * the admin dashboard, internal cron jobs, the token-authenticated agent API (n8n), health checks and API docs.
 */
const OPEN_PREFIXES = [
  "/api/v1/admin/",
  "/api/admin/",
  "/api/v1/internal/",
  // n8n automation (Bearer AGENT_SERVICE_TOKEN guard): must keep working while the store is closed.
  "/api/v1/agent/",
  "/api/v1/health",
  "/health",
  "/api/docs",
];

/**
 * Exact paths that stay open while the store is closed.
 * - The public settings read: the storefront needs it to know it must show the maintenance page.
 * - Payment and messaging webhooks: they are signature-verified callbacks from Paymob/Stripe/Meta,
 *   and dropping them would leave in-flight payments or messages unrecorded.
 */
const OPEN_PATHS = new Set([
  "/api/v1/settings/site/public",
  "/api/v1/payments/paymob-webhook",
  "/api/v1/payments/webhook",
  "/api/v1/payments/stripe-webhook",
  "/api/v1/integrations/whatsapp/webhook",
  "/api/v1/integrations/meta/webhook",
  // Owner's Telegram bot (secret-token verified): must work while the store is closed.
  "/api/v1/telegram/webhook",
]);

/** Auth routes stay open so staff can sign in, except creating new customer accounts. */
const AUTH_PREFIX = "/api/v1/auth/";
const CLOSED_AUTH_PATHS = new Set(["/api/v1/auth/register"]);

export function normalizePath(rawUrl: string): string {
  const path = (rawUrl.split("?")[0] ?? "").split("#")[0] ?? "";
  const lowered = path.toLowerCase().replace(/\/{2,}/g, "/");
  return lowered.length > 1 ? lowered.replace(/\/+$/, "") : lowered;
}

export function isOpenDuringMaintenance(path: string): boolean {
  if (OPEN_PATHS.has(path)) return true;
  if (path.startsWith(AUTH_PREFIX)) return !CLOSED_AUTH_PATHS.has(path);
  return OPEN_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`),
  );
}

@Injectable()
export class MaintenanceGuard implements CanActivate {
  constructor(private readonly settingsService: SettingsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const path = normalizePath(request.originalUrl || request.url || request.path || "");

    if (isOpenDuringMaintenance(path)) {
      return true;
    }

    // Signed-in admins/staff keep full access so the dashboard works while the storefront is closed
    if (this.isStaffRequest(request)) {
      return true;
    }

    const { maintenanceMode } = await this.settingsService.getMaintenanceMode();

    if (maintenanceMode) {
      throw new ServiceUnavailableException("المتجر تحت الصيانة حاليًا");
    }

    return true;
  }

  private isStaffRequest(request: { headers?: Record<string, string | string[] | undefined> }): boolean {
    const header = request.headers?.authorization;
    const value = Array.isArray(header) ? header[0] : header;
    if (!value || !/^Bearer\s+/i.test(value)) {
      return false;
    }
    try {
      const payload = verify(value.replace(/^Bearer\s+/i, "").trim(), resolveJwtSecret(), {
        algorithms: [JWT_ALGORITHM],
      }) as { role?: string; roleId?: string | null; purpose?: string };
      const isAccessToken = !payload.purpose || payload.purpose === "access";
      const isStaff = payload.role === "ADMIN" || Boolean(payload.roleId);
      return isAccessToken && isStaff;
    } catch {
      return false;
    }
  }
}
