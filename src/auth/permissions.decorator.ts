import { SetMetadata } from "@nestjs/common";

export const PERMISSIONS_KEY = "permissions";

/**
 * Decorator to enforce permission requirements on controller methods or classes.
 * Usage: `@RequirePermission('orders.refund')` or `@RequirePermission('orders.view', 'orders.refund')`
 */
export const RequirePermission = (...permissions: string[]) => SetMetadata(PERMISSIONS_KEY, permissions);

// Alias for flexibility
export const Permissions = RequirePermission;

export const ANY_ADMIN_KEY = "anyAdmin";

/**
 * Explicit, documented exception to "every admin route declares a permission" (RIV-REV-009). The reason is mandatory and
 * is the evidence that the route only touches the signed-in admin's own data (own devices, own inbox, own 2FA).
 * PermissionsGuard is FAIL-CLOSED: a route with neither @RequirePermission nor @AnyAdmin(reason) is refused.
 */
export const AnyAdmin = (reason: string) => {
  if (!reason || reason.trim().length < 10) {
    throw new Error("@AnyAdmin needs a written reason (at least 10 characters)");
  }
  return SetMetadata(ANY_ADMIN_KEY, reason);
};
