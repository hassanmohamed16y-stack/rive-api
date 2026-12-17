import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";

@Injectable()
export class FullAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user || user.roleName !== "full_admin") {
      throw new ForbiddenException("Only full_admin can perform this action");
    }

    // RIV-REV-072: a full_admin who still has to finish 2FA setup reaches nothing guarded only by
    // this guard (e.g. the detailed health route, which has no RolesGuard).
    if (user.twoFactorSetupRequired === true) {
      throw new ForbiddenException("Finish two-factor authentication setup first");
    }

    return true;
  }
}
