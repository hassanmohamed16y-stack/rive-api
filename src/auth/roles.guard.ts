import { CanActivate, ExecutionContext, Injectable, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ROLES_KEY, Role } from "./roles.decorator";
import { ALLOW_DURING_2FA_SETUP_KEY, FULL_ADMIN_2FA_RECOVERY_KEY } from "./two-factor-setup.decorator";

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user || !user.role) {
      throw new ForbiddenException("Access denied");
    }

    const hasRole = requiredRoles.includes(user.role);

    if (!hasRole) {
      throw new ForbiddenException("Access denied");
    }

    // "Enforce 2FA" is applied here, not only in the dashboard: an admin without 2FA can only
    // reach the routes that set it up.
    if (user.twoFactorSetupRequired === true) {
      const targets = [context.getHandler(), context.getClass()];
      const setupRoute = this.reflector.getAllAndOverride<boolean>(ALLOW_DURING_2FA_SETUP_KEY, targets);
      // Recovery: only a full_admin reaches the one route marked for it. The handler then allows
      // switching enforcement OFF only while TWO_FACTOR_ENCRYPTION_KEY is missing or invalid
      // (SettingsService.emergencyDisableEnforce2FA, RV-01) and audits every attempt.
      // Other admins stay blocked.
      const recoveryRoute =
        user.roleName === "full_admin" &&
        this.reflector.getAllAndOverride<boolean>(FULL_ADMIN_2FA_RECOVERY_KEY, targets);
      if (!setupRoute && !recoveryRoute) {
        throw new ForbiddenException("Two-factor authentication setup is required");
      }
    }

    return true;
  }
}
