import { ForbiddenException } from "@nestjs/common";
import { FullAdminGuard } from "./full-admin.guard";

const ctx = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;

describe("FullAdminGuard (RIV-REV-072)", () => {
  const guard = new FullAdminGuard();
  it("allows a full_admin with 2FA complete", () => {
    expect(guard.canActivate(ctx({ roleName: "full_admin" }))).toBe(true);
  });
  it("rejects a full_admin whose 2FA setup is still required (403)", () => {
    expect(() => guard.canActivate(ctx({ roleName: "full_admin", twoFactorSetupRequired: true }))).toThrow(
      ForbiddenException,
    );
  });
  it("rejects other roles and anonymous callers", () => {
    expect(() => guard.canActivate(ctx({ roleName: "support" }))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx(undefined))).toThrow(ForbiddenException);
  });
});
