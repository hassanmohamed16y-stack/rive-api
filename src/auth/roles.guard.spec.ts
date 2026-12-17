import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { RolesGuard } from "./roles.guard";

function ctx(user: unknown): ExecutionContext {
  return {
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

function guardRequiring(roles: string[] | undefined, allowDuringSetup = false) {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => (key === "roles" ? roles : allowDuringSetup)),
  } as unknown as Reflector;
  return new RolesGuard(reflector);
}

describe("RolesGuard", () => {
  it("lets everyone through when no roles are required", () => {
    expect(guardRequiring(undefined).canActivate(ctx(undefined))).toBe(true);
    expect(guardRequiring([]).canActivate(ctx(undefined))).toBe(true);
  });

  it("allows a user holding a required role", () => {
    expect(guardRequiring(["ADMIN"]).canActivate(ctx({ role: "ADMIN" }))).toBe(true);
  });

  it("allows any one of several roles", () => {
    expect(guardRequiring(["ADMIN", "STAFF"]).canActivate(ctx({ role: "STAFF" }))).toBe(true);
  });

  it("denies a different role", () => {
    expect(() => guardRequiring(["ADMIN"]).canActivate(ctx({ role: "CUSTOMER" }))).toThrow(ForbiddenException);
  });

  it("denies anonymous requests and users without a role", () => {
    expect(() => guardRequiring(["ADMIN"]).canActivate(ctx(undefined))).toThrow(ForbiddenException);
    expect(() => guardRequiring(["ADMIN"]).canActivate(ctx({}))).toThrow(ForbiddenException);
    expect(() => guardRequiring(["ADMIN"]).canActivate(ctx({ role: "" }))).toThrow(ForbiddenException);
  });

  it("is case sensitive (admin != ADMIN)", () => {
    expect(() => guardRequiring(["ADMIN"]).canActivate(ctx({ role: "admin" }))).toThrow(ForbiddenException);
  });

  it("does not leak which role was required in the error", () => {
    try {
      guardRequiring(["ADMIN"]).canActivate(ctx({ role: "CUSTOMER" }));
      fail("should throw");
    } catch (e) {
      expect((e as Error).message).toBe("Access denied");
    }
  });

  it("blocks an admin who still has to set up enforced 2FA", () => {
    expect(() => guardRequiring(["ADMIN"]).canActivate(ctx({ role: "ADMIN", twoFactorSetupRequired: true }))).toThrow(
      "Two-factor authentication setup is required",
    );
  });

  it("lets that admin reach the routes marked for 2FA setup", () => {
    expect(guardRequiring(["ADMIN"], true).canActivate(ctx({ role: "ADMIN", twoFactorSetupRequired: true }))).toBe(
      true,
    );
  });
});
