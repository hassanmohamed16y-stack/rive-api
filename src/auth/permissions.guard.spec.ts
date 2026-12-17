import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { PermissionsGuard } from "./permissions.guard";
import { UsersService } from "./users.service";

describe("PermissionsGuard & UsersService Security Tests", () => {
  describe("PermissionsGuard", () => {
    // RIV-REV-009 replaced the old expectation ("no permission declared => allowed"): the guard is FAIL-CLOSED.
    it("refuses a route that declares no permission and is not marked @AnyAdmin", () => {
      const reflector = {
        getAllAndOverride: jest.fn().mockReturnValue(undefined),
      } as any;
      const guard = new PermissionsGuard(reflector);
      const context = {
        getHandler: jest.fn(),
        getClass: jest.fn(),
        switchToHttp: jest.fn().mockReturnValue({
          getRequest: jest.fn().mockReturnValue({
            user: { permissions: [], roleName: "full_admin" },
          }),
        }),
      } as any;
      expect(() => guard.canActivate(context)).toThrow("no declared permission");
    });

    it("allows a route explicitly marked @AnyAdmin(reason), with no permission", () => {
      const reflector = {
        getAllAndOverride: jest.fn((key: string) =>
          key === "anyAdmin" ? "own devices only, scoped to req.user.id" : undefined,
        ),
      } as any;
      const guard = new PermissionsGuard(reflector);
      const context = {
        getHandler: jest.fn(),
        getClass: jest.fn(),
        switchToHttp: jest.fn().mockReturnValue({
          getRequest: jest.fn().mockReturnValue({ user: { permissions: [] } }),
        }),
      } as any;
      expect(guard.canActivate(context)).toBe(true);
    });

    it("allows access when user possesses required permission", () => {
      const reflector = {
        getAllAndOverride: jest.fn().mockReturnValue(["orders.refund"]),
      } as any;
      const guard = new PermissionsGuard(reflector);

      const context = {
        getHandler: jest.fn(),
        getClass: jest.fn(),
        switchToHttp: jest.fn().mockReturnValue({
          getRequest: jest.fn().mockReturnValue({
            user: { permissions: ["orders.view", "orders.refund"] },
          }),
        }),
      } as any;

      expect(guard.canActivate(context)).toBe(true);
    });

    it("denies access when user lacks required permission", () => {
      const reflector = {
        getAllAndOverride: jest.fn().mockReturnValue(["users.create"]),
      } as any;
      const guard = new PermissionsGuard(reflector);

      const context = {
        getHandler: jest.fn(),
        getClass: jest.fn(),
        switchToHttp: jest.fn().mockReturnValue({
          getRequest: jest.fn().mockReturnValue({
            user: { permissions: ["orders.view"] },
          }),
        }),
      } as any;

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    });
  });

  describe("UsersService Safety Rails", () => {
    let service: UsersService;
    let prismaMock: any;
    let auditLogMock: any;

    beforeEach(() => {
      prismaMock = {
        user: {
          findUnique: jest.fn(),
          count: jest.fn(),
          update: jest.fn(),
          create: jest.fn(),
        },
        role: {
          findUnique: jest.fn(),
          findMany: jest.fn(),
        },
        $executeRaw: jest.fn().mockResolvedValue(1),
        $transaction: jest.fn(async (callback: any) => callback(prismaMock)),
      };
      auditLogMock = {
        record: jest.fn().mockResolvedValue(undefined),
        recordStrict: jest.fn().mockResolvedValue(undefined),
      };
      service = new UsersService(prismaMock, auditLogMock);
    });

    it("prevents self-role modification", async () => {
      prismaMock.user.findUnique.mockResolvedValue({
        id: "admin-1",
        roleId: "role-1",
        roleRecord: { name: "full_admin" },
      });

      await expect(service.updateUser("admin-1", { roleId: "role-2" }, { id: "admin-1" })).rejects.toThrow(
        ForbiddenException,
      );
    });

    it("prevents disabling the last active Full Admin", async () => {
      prismaMock.user.findUnique.mockResolvedValue({
        id: "admin-1",
        roleId: "role-full-admin",
        isActive: true,
        roleRecord: { name: "full_admin" },
      });

      prismaMock.role.findUnique.mockResolvedValue({
        id: "role-full-admin",
        name: "full_admin",
      });

      prismaMock.user.count.mockResolvedValue(0);

      await expect(service.disableUser("admin-1", { id: "admin-2" })).rejects.toThrow(BadRequestException);
    });

    it("allows disabling Full Admin if other active Full Admins remain", async () => {
      prismaMock.user.findUnique.mockResolvedValue({
        id: "admin-1",
        roleId: "role-full-admin",
        isActive: true,
        roleRecord: { name: "full_admin" },
      });

      prismaMock.role.findUnique.mockResolvedValue({
        id: "role-full-admin",
        name: "full_admin",
      });

      prismaMock.user.count.mockResolvedValue(1);

      prismaMock.user.update.mockResolvedValue({
        id: "admin-1",
        isActive: false,
        roleRecord: { name: "full_admin" },
      });

      const result = await service.disableUser("admin-1", { id: "admin-2" });
      expect(result.isActive).toBe(false);
      expect(auditLogMock.recordStrict).toHaveBeenCalled();
    });
  });
});
