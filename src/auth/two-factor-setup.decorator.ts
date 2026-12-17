import { SetMetadata } from "@nestjs/common";

export const ALLOW_DURING_2FA_SETUP_KEY = "allowDuringTwoFactorSetup";

/**
 * Marks the few admin routes an admin may use while "enforce 2FA" is on and they have not set
 * it up yet (the 2FA setup routes themselves). Every other admin route answers 403 until then.
 */
export const AllowDuringTwoFactorSetup = () => SetMetadata(ALLOW_DURING_2FA_SETUP_KEY, true);

export const FULL_ADMIN_2FA_RECOVERY_KEY = "fullAdminTwoFactorRecovery";

/**
 * Recovery path while "enforce 2FA" blocks admins who have not set it up yet: only a full_admin
 * may reach a route marked with this, and the handler itself limits what can be done there
 * (switching enforcement OFF, and only while TWO_FACTOR_ENCRYPTION_KEY is missing or invalid).
 * Never put it on a business route.
 */
export const AllowFullAdminTwoFactorRecovery = () => SetMetadata(FULL_ADMIN_2FA_RECOVERY_KEY, true);
