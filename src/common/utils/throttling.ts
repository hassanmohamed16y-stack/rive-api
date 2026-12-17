import type { ExecutionContext } from "@nestjs/common";
import { ROLES_KEY } from "../../auth/roles.decorator";

export function getPublicReadThrottleLimit(): number {
  const envVal = process.env.PUBLIC_READ_THROTTLE_LIMIT;
  if (!envVal || envVal.trim() === "") {
    return 120;
  }
  const trimmed = envVal.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 120;
  }
  const parsed = parseInt(trimmed, 10);
  if (isNaN(parsed) || parsed < 0) {
    return 120;
  }
  return parsed;
}

/**
 * Per-minute, per-IP ceiling of the Paymob callback route (PAYMOB_WEBHOOK_THROTTLE_LIMIT, default 120).
 * Only a positive whole number is accepted: 0 would refuse every provider callback, so it (and anything
 * unreadable) falls back to the default.
 */
export function getPaymobWebhookThrottleLimit(): number {
  const trimmed = (process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT ?? "").trim();
  if (!/^\d{1,6}$/.test(trimmed)) return 120;
  const parsed = parseInt(trimmed, 10);
  return parsed >= 1 ? parsed : 120;
}

/**
 * P2-A-002: minutes a guest (no account) cash-on-delivery order holds its stock before the expiry job
 * releases it (GUEST_COD_RESERVATION_MINUTES, default 60). A whole number from 1 to 10080 (a week); anything
 * else falls back to 60 so a typo can neither disable the hold nor make it endless.
 */
export function getGuestCodReservationMinutes(): number {
  const trimmed = (process.env.GUEST_COD_RESERVATION_MINUTES ?? "").trim();
  if (!/^\d{1,5}$/.test(trimmed)) return 60;
  const parsed = parseInt(trimmed, 10);
  return parsed >= 1 && parsed <= 10080 ? parsed : 60;
}

export function getAdminThrottleLimit(): number {
  const envVal = process.env.ADMIN_THROTTLE_LIMIT;
  if (!envVal || envVal.trim() === "") {
    return 120;
  }
  const trimmed = envVal.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 120;
  }
  const parsed = parseInt(trimmed, 10);
  if (isNaN(parsed) || parsed < 0) {
    return 120;
  }
  return parsed;
}

/** Default limit for routes that have no explicit @Throttle (public / customer). */
export const DEFAULT_THROTTLE_LIMIT = 10;

/**
 * Limit used by the global throttler when a route has no @Throttle of its own.
 * Routes that require the ADMIN role get the admin limit, so ordinary use of
 * the dashboard is not blocked; everything else keeps the strict default.
 */
export function resolveDefaultThrottleLimit(context: ExecutionContext): number {
  const roles =
    (Reflect.getMetadata(ROLES_KEY, context.getHandler()) as string[] | undefined) ??
    (Reflect.getMetadata(ROLES_KEY, context.getClass()) as string[] | undefined);
  return roles?.includes("ADMIN") ? getAdminThrottleLimit() : DEFAULT_THROTTLE_LIMIT;
}
