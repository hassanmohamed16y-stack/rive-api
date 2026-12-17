import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PermissionsGuard } from "../auth/permissions.guard";

describe("Admin Permissions Guard Enforcement Unit Tests", () => {
  let guard: PermissionsGuard;
  let reflector: Reflector;

  beforeEach(() => {
    reflector = new Reflector();
    guard = new PermissionsGuard(reflector);
  });

  const createMockContext = (user: any, requiredPermissions: string[] | null) => {
    // keyed: only the permissions metadata is returned, never the @AnyAdmin marker
    jest
      .spyOn(reflector, "getAllAndOverride")
      .mockImplementation((key: unknown) => (key === "permissions" ? requiredPermissions : undefined));

    return {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
    } as unknown as ExecutionContext;
  };

  it("full_admin user passes on every route regardless of permissions", () => {
    const fullAdminUser = {
      id: "admin-1",
      role: "ADMIN",
      roleName: "full_admin",
      permissions: [],
    };

    const routes = [
      ["products.edit"],
      ["orders.refund"],
      ["orders.update_status"],
      ["products.view"],
      ["settings.edit"],
      ["customers.view"],
      ["users.create"],
      ["orders.view"],
    ];

    for (const requiredPerms of routes) {
      const context = createMockContext(fullAdminUser, requiredPerms);
      expect(guard.canActivate(context)).toBe(true);
    }
  });

  it("non-full_admin ADMIN without required permission gets 403 Forbidden", () => {
    const staffUser = {
      id: "staff-1",
      role: "ADMIN",
      roleName: "sales",
      permissions: ["orders.view", "customers.view"],
    };

    const forbiddenRoutes = [
      ["products.edit"],
      ["orders.refund"],
      ["settings.edit"],
      ["users.create"],
      ["orders.update_status"],
    ];

    for (const requiredPerms of forbiddenRoutes) {
      const context = createMockContext(staffUser, requiredPerms);
      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    }
  });

  it("non-full_admin ADMIN with required permission passes", () => {
    const salesUser = {
      id: "staff-1",
      role: "ADMIN",
      roleName: "sales",
      permissions: ["orders.view", "customers.view", "products.view"],
    };

    const allowedRoutes = [["orders.view"], ["customers.view"], ["products.view"]];

    for (const requiredPerms of allowedRoutes) {
      const context = createMockContext(salesUser, requiredPerms);
      expect(guard.canActivate(context)).toBe(true);
    }
  });

  // RIV-REV-009: the guard is fail-closed. A missing permission declaration is refused (even for full_admin: the route
  // must be classified), unless the route says @AnyAdmin(reason).
  it("a route with no declared permission is refused, whatever the user holds", () => {
    expect(() => guard.canActivate(createMockContext({ roleName: "full_admin", permissions: [] }, null))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(createMockContext({ permissions: ["orders.view"] }, []))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(createMockContext(undefined, null))).toThrow(ForbiddenException);
  });
});
