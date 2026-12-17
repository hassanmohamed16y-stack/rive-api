import { ForbiddenException } from "@nestjs/common";
import { UsersService } from "./users.service";
import { RolesService } from "./roles.service";

/** RIV-REV-069: staff holding only users.create / users.edit / roles.edit must not reach full_admin. */
type Row = {
  id: string;
  isActive: boolean;
  isBlocked: boolean;
  role?: string;
  roleId?: string;
  roleRecord: { name: string; permissions: Array<{ permission: { key: string } }> };
};
const keys = (...k: string[]) => k.map((key) => ({ permission: { key } }));
const FA: Row = {
  role: "ADMIN",
  roleId: "fa",
  id: "fa",
  isActive: true,
  isBlocked: false,
  roleRecord: { name: "full_admin", permissions: [] },
};
const STAFF: Row = {
  role: "ADMIN",
  roleId: "hr",
  id: "staff",
  isActive: true,
  isBlocked: false,
  roleRecord: { name: "hr", permissions: keys("users.create", "users.edit", "roles.edit", "users.delete") },
};
const FA2: Row = { ...FA, id: "fa2" };

function users(
  rows: Row[],
  roles: Record<string, { id: string; name: string; permissions: Array<{ permission: { key: string } }> }>,
) {
  const prisma = {
    user: {
      findUnique: jest.fn(
        async ({ where }: { where: { id?: string; email?: string; username?: string } }) =>
          rows.find((r) => r.id === where.id) ?? null,
      ),
      count: jest.fn(async () => 2),
      create: jest.fn(async ({ data }: { data: object }) => ({ id: "new", ...data })),
      update: jest.fn(async ({ data }: { data: object }) => data),
    },
    role: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => roles[where.id] ?? null) },
    $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(prisma)),
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(async () => []),
  };
  const audit = { record: jest.fn(), recordStrict: jest.fn() };
  return { service: new UsersService(prisma as never, audit as never), prisma };
}
const ROLES = {
  fa: { id: "fa", name: "full_admin", permissions: [] },
  cashier: { id: "cashier", name: "cashier", permissions: keys("orders.view") },
  big: { id: "big", name: "big", permissions: keys("orders.view", "finance.view") },
};
const dto = { name: "X", username: "newuser", password: "Passw0rd!" };

describe("RIV-REV-069 UsersService privilege rules", () => {
  it("users.create-only staff cannot create a full_admin account", async () => {
    const { service, prisma } = users([STAFF], ROLES);
    await expect(service.createUser({ ...dto, roleId: "fa" }, "staff")).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });
  it("cannot create an account with permissions beyond their own", async () => {
    const { service, prisma } = users([STAFF], ROLES);
    await expect(service.createUser({ ...dto, roleId: "big" }, "staff")).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });
  it("can still create an account whose role is within their own permissions", async () => {
    const staff = { ...STAFF, roleRecord: { name: "hr", permissions: keys("users.create", "orders.view") } };
    const { service, prisma } = users([staff], ROLES);
    await service.createUser({ ...dto, roleId: "cashier" }, "staff");
    expect(prisma.user.create).toHaveBeenCalled();
  });
  it("a spoofed/unknown or blocked acting account is rejected at service level", async () => {
    const { service } = users([{ ...FA, id: "blocked", isBlocked: true }], ROLES);
    await expect(service.createUser({ ...dto, roleId: "cashier" }, "ghost")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.createUser({ ...dto, roleId: "cashier" }, "blocked")).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it("full_admin may still create a full_admin", async () => {
    const { service, prisma } = users([FA], ROLES);
    await service.createUser({ ...dto, roleId: "fa" }, "fa");
    expect(prisma.user.create).toHaveBeenCalled();
  });
  it("users.edit-only staff cannot promote anyone to full_admin", async () => {
    const target: Row = {
      role: "ADMIN",
      roleId: "cashier",
      id: "t",
      isActive: true,
      isBlocked: false,
      roleRecord: ROLES.cashier,
    };
    const { service, prisma } = users([STAFF, target], ROLES);
    await expect(service.updateUser("t", { roleId: "fa" }, { id: "staff" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
  it("non-full_admin cannot edit, disable or delete a full_admin account", async () => {
    const { service, prisma } = users([STAFF, FA2], ROLES);
    await expect(service.updateUser("fa2", { name: "x" }, { id: "staff" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.disableUser("fa2", { id: "staff" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.deleteUser("fa2", { id: "staff" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe("RIV-REV-069 RolesService privilege rules", () => {
  function roles(actor: Row) {
    const tx = {
      role: {
        findUnique: jest.fn(async () => ({ id: "r", name: "full_admin" })),
        create: jest.fn(),
        update: jest.fn(),
      },
      rolePermission: { deleteMany: jest.fn(), createMany: jest.fn() },
      permission: { findMany: jest.fn(async () => [{ id: "p", key: "finance.view" }]) },
    };
    const prisma = {
      ...tx,
      user: { findUnique: jest.fn(async () => actor), count: jest.fn(async () => 1) },
      $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    const audit = { record: jest.fn(), recordStrict: jest.fn() };
    return { service: new RolesService(prisma as never, audit as never), tx };
  }
  it("roles.edit staff cannot rewrite the full_admin role", async () => {
    const { service, tx } = roles(STAFF);
    await expect(
      service.setRolePermissions("r", { permissionKeys: ["finance.view"] } as never, "staff"),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
  });
});
