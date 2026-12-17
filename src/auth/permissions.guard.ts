import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ANY_ADMIN_KEY, PERMISSIONS_KEY } from "./permissions.decorator";

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredPermissions || requiredPermissions.length === 0) {
      // FAIL-CLOSED (RIV-REV-009): a missing declaration never means "allowed". Only a route that explicitly says it
      // is for any signed-in admin (@AnyAdmin(reason): own devices / own inbox) passes without a permission.
      const anyAdmin = this.reflector.getAllAndOverride<string | undefined>(ANY_ADMIN_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (anyAdmin) return true;
      throw new ForbiddenException("This route has no declared permission");
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException("Access denied");
    }

    if (user.roleName === "full_admin") {
      return true;
    }

    // Check permissions array or role permissions attached to user context
    const userPermissions: string[] = user.permissions ?? [];

    const hasAllPermissions = requiredPermissions.every((perm) => userPermissions.includes(perm));

    if (!hasAllPermissions) {
      throw new ForbiddenException("Insufficient permissions to perform this action");
    }

    return true;
  }
}
