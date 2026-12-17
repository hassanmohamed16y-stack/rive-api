import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { RolesService } from "./roles.service";

function build(
  over: { role?: unknown; existingByName?: unknown; perms?: Array<{ id: string; key: string }>; users?: number } = {},
) {
  const tx = {
    role: { create: jest.fn(async ({ data }: { data: { name: string; label: string } }) => ({ id: "new", ...data })) },
    rolePermission: { createMany: jest.fn(), deleteMany: jest.fn() },
  };
  const prisma = {
    role: {
      findUnique: jest.fn(async ({ where }: { where: { id?: string; name?: string } }) => {
        if (where.name !== undefined) return over.existingByName ?? null;
        return over.role === undefined
          ? { id: where.id, name: "staff", label: "Staff", createdAt: new Date(0), permissions: [] }
          : over.role;
      }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: object }) => ({ id: where.id, ...data })),
      delete: jest.fn(),
    },
    permission: {
      // Mimics Prisma: only rows whose key or id is in the requested list come back.
      findMany: jest.fn(async (args?: { where?: { OR: Array<{ key?: { in: string[] }; id?: { in: string[] } }> } }) => {
        const wanted = new Set((args?.where?.OR ?? []).flatMap((c) => [...(c.key?.in ?? []), ...(c.id?.in ?? [])]));
        return (over.perms ?? []).filter((p) => wanted.has(p.key) || wanted.has(p.id));
      }),
    },
    user: {
      count: jest.fn(async () => over.users ?? 0),
      findUnique: jest.fn(async () => ({
        isActive: true,
        isBlocked: false,
        roleRecord: { name: "full_admin", permissions: [] },
      })),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  // In the transaction the role writes go through the same mocks, so the existing assertions on prisma.role.* still hold.
  Object.assign(tx.role, { update: prisma.role.update, delete: prisma.role.delete });
  // recordStrict (RIV-REV-040, same transaction) is the same recorder here: assertions on audit.record cover both paths.
  const record = jest.fn().mockResolvedValue(undefined);
  const audit = { record, recordStrict: record };
  return { service: new RolesService(prisma as never, audit as never), prisma, tx, audit };
}

describe("RolesService.findAllRoles / findRoleById", () => {
  it("formats roles with user counts and permissions", async () => {
    const { service, prisma } = build();
    prisma.role.findMany.mockResolvedValueOnce([
      {
        id: "r",
        name: "n",
        label: "L",
        createdAt: new Date(0),
        _count: { users: 3 },
        permissions: [{ permission: { id: "p", key: "k", label: "K", createdAt: new Date(0) } }],
      },
    ]);
    const [r] = await service.findAllRoles();
    expect(r).toMatchObject({ id: "r", userCount: 3, permissions: [{ id: "p", key: "k" }] });
  });

  it("counts only non-deleted users", async () => {
    const { service, prisma } = build();
    await service.findAllRoles();
    expect(JSON.stringify(prisma.role.findMany.mock.calls[0][0].include._count)).toContain("deletedAt");
  });

  it("404 for an unknown role id", async () => {
    const { service } = build({ role: null });
    await expect(service.findRoleById("x")).rejects.toThrow(NotFoundException);
  });

  it("omits userCount when not loaded and tolerates a role without permissions", async () => {
    const { service } = build({ role: { id: "r", name: "n", label: "L", createdAt: new Date(0) } });
    const r = await service.findRoleById("r");
    expect(r).not.toHaveProperty("userCount");
    expect(r.permissions).toEqual([]);
  });
});

describe("RolesService.createRole", () => {
  it("trims, creates in a transaction with the resolved permissions, and audits", async () => {
    const { service, tx, audit } = build({ perms: [{ id: "p1", key: "a.b" }] });
    await service.createRole({ name: " support ", label: " Support ", permissionKeys: ["a.b"] } as never, "admin");
    expect(tx.role.create).toHaveBeenCalledWith({ data: { name: "support", label: "Support" } });
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
      data: [{ roleId: "new", permissionId: "p1" }],
      skipDuplicates: true,
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "role.created", userId: "admin" }), tx); // written in the same transaction (RIV-REV-040)
  });

  it("409 on a duplicate name and creates nothing", async () => {
    const { service, prisma } = build({ existingByName: { id: "x" } });
    await expect(service.createRole({ name: "dup", label: "D" } as never, "a")).rejects.toThrow(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("works with no permissions and skips the lookup", async () => {
    const { service, prisma, tx } = build();
    await service.createRole({ name: "empty", label: "E" } as never, "a");
    expect(prisma.permission.findMany).not.toHaveBeenCalled();
    expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
  });

  it("rejects unknown permission keys, like setRolePermissions, and creates nothing", async () => {
    const { service, prisma } = build({ perms: [{ id: "p1", key: "a.b" }] });
    await expect(
      service.createRole({ name: "n", label: "L", permissionKeys: ["a.b", "does.not.exist"] } as never, "a"),
    ).rejects.toThrow(/does\.not\.exist/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("accepts a permission given both as key and as id without counting it twice", async () => {
    const { service, tx } = build({ perms: [{ id: "p1", key: "a.b" }] });
    await service.createRole({ name: "n", label: "L", permissionKeys: ["a.b"], permissionIds: ["p1"] } as never, "a");
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
      data: [{ roleId: "new", permissionId: "p1" }],
      skipDuplicates: true,
    });
  });
});

describe("RolesService.updateRole", () => {
  it("404 for an unknown role", async () => {
    const { service } = build({ role: null });
    await expect(service.updateRole("x", {} as never, "a")).rejects.toThrow(NotFoundException);
  });

  it("protects the full_admin name", async () => {
    const { service, prisma } = build({ role: { id: "r", name: "full_admin", label: "F" } });
    await expect(service.updateRole("r", { name: "renamed" } as never, "a")).rejects.toThrow(BadRequestException);
    expect(prisma.role.update).not.toHaveBeenCalled();
  });

  it("lets full_admin keep its name and change its label", async () => {
    const { service, prisma } = build({ role: { id: "r", name: "full_admin", label: "F" } });
    await service.updateRole("r", { name: "full_admin", label: " Boss " } as never, "a");
    expect(prisma.role.update).toHaveBeenCalledWith({ where: { id: "r" }, data: { label: "Boss" } });
  });

  it("409 when renaming onto an existing role", async () => {
    const { service } = build({ existingByName: { id: "other" } });
    await expect(service.updateRole("r", { name: "taken" } as never, "a")).rejects.toThrow(ConflictException);
  });

  it("does not touch the name when unchanged", async () => {
    const { service, prisma } = build();
    await service.updateRole("r", { name: "staff" } as never, "a");
    expect(prisma.role.update).toHaveBeenCalledWith({ where: { id: "r" }, data: {} });
  });
});

describe("RolesService.deleteRole", () => {
  it("deletes an unused role and audits", async () => {
    const { service, prisma, audit } = build();
    await expect(service.deleteRole("r", "a")).resolves.toEqual({ message: "Role deleted successfully", id: "r" });
    expect(prisma.role.delete).toHaveBeenCalledWith({ where: { id: "r" } });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "role.deleted" }), expect.anything());
  });

  it("counts only active users (soft-deleted ones don't block the delete)", async () => {
    const { service, prisma } = build();
    await service.deleteRole("r", "a");
    expect(prisma.user.count).toHaveBeenCalledWith({ where: { roleId: "r", deletedAt: null } });
  });

  it("never deletes full_admin", async () => {
    const { service, prisma } = build({ role: { id: "r", name: "full_admin" } });
    await expect(service.deleteRole("r", "a")).rejects.toThrow("Cannot delete full_admin role");
    expect(prisma.role.delete).not.toHaveBeenCalled();
  });

  it("refuses while users are assigned, naming how many", async () => {
    const { service, prisma } = build({ users: 2 });
    await expect(service.deleteRole("r", "a")).rejects.toThrow(/2 user\(s\)/);
    expect(prisma.role.delete).not.toHaveBeenCalled();
  });

  it("404 for an unknown role", async () => {
    const { service } = build({ role: null });
    await expect(service.deleteRole("x", "a")).rejects.toThrow(NotFoundException);
  });
});

describe("RolesService.setRolePermissions", () => {
  const perms = [
    { id: "p1", key: "a.b" },
    { id: "p2", key: "c.d" },
  ];

  it("replaces the set atomically (delete then create inside one transaction)", async () => {
    const { service, tx, prisma } = build({ perms });
    await service.setRolePermissions("r", { permissionKeys: ["a.b", "c.d"] } as never, "a");
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.rolePermission.deleteMany).toHaveBeenCalledWith({ where: { roleId: "r" } });
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
      data: [
        { roleId: "r", permissionId: "p1" },
        { roleId: "r", permissionId: "p2" },
      ],
    });
  });

  it("accepts ids and keys mixed, and dedupes", async () => {
    const { service, prisma } = build({ perms });
    await service.setRolePermissions(
      "r",
      { permissions: ["a.b"], permissionKeys: ["a.b"], permissionIds: ["p2"] } as never,
      "a",
    );
    expect(prisma.permission.findMany.mock.calls[0][0]!.where!.OR[0].key!.in).toEqual(["a.b", "p2"]);
  });

  it("rejects unknown permissions by name and changes nothing", async () => {
    const { service, prisma } = build({ perms });
    await expect(service.setRolePermissions("r", { permissionKeys: ["a.b", "nope"] } as never, "a")).rejects.toThrow(
      /nope/,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("an empty list clears all permissions", async () => {
    const { service, tx } = build();
    await service.setRolePermissions("r", {} as never, "a");
    expect(tx.rolePermission.deleteMany).toHaveBeenCalled();
    expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
  });

  it("404 for an unknown role and audits the count otherwise", async () => {
    const missing = build({ role: null });
    await expect(missing.service.setRolePermissions("x", {} as never, "a")).rejects.toThrow(NotFoundException);
    const ok = build({ perms });
    await ok.service.setRolePermissions("r", { permissionKeys: ["a.b"] } as never, "a");
    expect(ok.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { permissionIdsCount: 1 } }),
      expect.anything(),
    );
  });
});
