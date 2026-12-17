import { BadRequestException, ConflictException } from "@nestjs/common";
import { PermissionsService } from "./permissions.service";
import { PERMISSION_CATALOG } from "./permission-catalog";

function build(opts: { existing?: Array<{ id: string; key: string }>; fullAdmin?: boolean } = {}) {
  const store = [...(opts.existing ?? [])];
  const prisma = {
    permission: {
      findUnique: jest.fn(
        async ({ where }: { where: { key: string } }) => store.find((p) => p.key === where.key) ?? null,
      ),
      findMany: jest.fn(async () => store.map((p) => ({ ...p, label: p.key, createdAt: new Date(0) }))),
      create: jest.fn(async ({ data }: { data: { key: string; label: string } }) => ({
        id: `id-${data.key}`,
        ...data,
      })),
      createMany: jest.fn(async ({ data }: { data: Array<{ key: string }> }) => {
        for (const d of data) if (!store.some((p) => p.key === d.key)) store.push({ id: `id-${d.key}`, key: d.key });
        return { count: data.length };
      }),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    role: { findUnique: jest.fn(async () => (opts.fullAdmin === false ? null : { id: "role-full" })) },
    rolePermission: {
      create: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return { service: new PermissionsService(prisma as never, audit as never), prisma, audit, store };
}

describe("PermissionsService.createPermission", () => {
  it("creates, assigns to full_admin and writes an audit entry", async () => {
    const { service, prisma, audit } = build();
    const created = await service.createPermission({ key: "  reports.view  ", name: " Reports " } as never, "admin-1");
    expect(prisma.permission.create).toHaveBeenCalledWith({ data: { key: "reports.view", label: "Reports" } });
    expect(prisma.rolePermission.create).toHaveBeenCalledWith({
      data: { roleId: "role-full", permissionId: created.id },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "admin-1", action: "permission.created" }),
    );
  });

  it("accepts label as an alias of name", async () => {
    const { service } = build();
    await expect(service.createPermission({ key: "a.b", label: "L" } as never, "u")).resolves.toMatchObject({
      label: "L",
    });
  });

  it("rejects a blank label", async () => {
    const { service, prisma } = build();
    await expect(service.createPermission({ key: "a.b", name: "   " } as never, "u")).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.createPermission({ key: "a.b" } as never, "u")).rejects.toThrow(BadRequestException);
    expect(prisma.permission.create).not.toHaveBeenCalled();
  });

  it("rejects a duplicate key with 409 and writes nothing", async () => {
    const { service, prisma, audit } = build({ existing: [{ id: "1", key: "a.b" }] });
    await expect(service.createPermission({ key: "a.b", name: "x" } as never, "u")).rejects.toThrow(ConflictException);
    expect(prisma.permission.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("still succeeds when the full_admin link already exists or full_admin is missing", async () => {
    const dup = build();
    dup.prisma.rolePermission.create.mockRejectedValueOnce(new Error("unique"));
    await expect(dup.service.createPermission({ key: "x.y", name: "X" } as never, "u")).resolves.toBeDefined();
    const none = build({ fullAdmin: false });
    await expect(none.service.createPermission({ key: "x.y", name: "X" } as never, "u")).resolves.toBeDefined();
    expect(none.prisma.rolePermission.create).not.toHaveBeenCalled();
  });
});

describe("PermissionsService.syncPermissionCatalog", () => {
  it("inserts every missing catalog permission and grants all to full_admin", async () => {
    const { service, prisma, store } = build();
    expect(await service.syncPermissionCatalog()).toBe(true);
    expect(store.length).toBe(PERMISSION_CATALOG.length);
    const grant = prisma.rolePermission.createMany.mock.calls.at(-1)![0];
    expect(grant.skipDuplicates).toBe(true);
    expect(grant.data).toHaveLength(PERMISSION_CATALOG.length);
    expect(grant.data.every((g: { roleId: string }) => g.roleId === "role-full")).toBe(true);
  });

  it("is a no-op (returns false, writes nothing) when the catalog is already complete", async () => {
    const { service, prisma } = build({ existing: PERMISSION_CATALOG.map((p) => ({ id: `id-${p.key}`, key: p.key })) });
    expect(await service.syncPermissionCatalog()).toBe(false);
    expect(prisma.permission.createMany).not.toHaveBeenCalled();
    expect(prisma.rolePermission.createMany).not.toHaveBeenCalled();
  });

  it("converts legacy coarse permissions to fine-grained ones before deleting them", async () => {
    const existing = [
      ...PERMISSION_CATALOG.map((p) => ({ id: `id-${p.key}`, key: p.key })),
      { id: "legacy-1", key: "automation.manage" },
    ];
    const { service, prisma } = build({ existing });
    prisma.rolePermission.findMany.mockResolvedValueOnce([
      { roleId: "role-staff", permission: { key: "automation.manage" } },
    ]);
    await service.syncPermissionCatalog();
    const grants = prisma.rolePermission.createMany.mock.calls[0][0].data;
    expect(grants).toEqual(
      expect.arrayContaining([
        { roleId: "role-staff", permissionId: "id-automation.view" },
        { roleId: "role-staff", permissionId: "id-automation.edit" },
      ]),
    );
    // grants are created BEFORE the old rows are removed, so nobody loses access in between
    const grantOrder = prisma.rolePermission.createMany.mock.invocationCallOrder[0];
    const deleteOrder = prisma.rolePermission.deleteMany.mock.invocationCallOrder[0];
    expect(grantOrder).toBeLessThan(deleteOrder);
    expect(prisma.permission.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["legacy-1"] } } });
  });

  it("onModuleInit never blocks boot when the sync fails", async () => {
    const { service, prisma } = build();
    prisma.permission.findMany.mockRejectedValueOnce(new Error("db down"));
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });
});

describe("PermissionsService.findAllPermissionsGrouped", () => {
  it("groups by department in catalog order", async () => {
    const { service } = build({ existing: PERMISSION_CATALOG.map((p) => ({ id: p.key, key: p.key })) });
    const grouped = await service.findAllPermissionsGrouped();
    const flat = Object.values(grouped).flat();
    expect(flat).toHaveLength(PERMISSION_CATALOG.length);
    expect(Object.keys(grouped).length).toBeGreaterThan(3);
  });

  it("puts unknown (custom) keys after catalog keys instead of dropping them", async () => {
    const { service } = build({
      existing: [...PERMISSION_CATALOG.map((p) => ({ id: p.key, key: p.key })), { id: "c", key: "zzz.custom" }],
    });
    const flat = Object.values(await service.findAllPermissionsGrouped()).flat();
    expect(flat.at(-1)!.key).toBe("zzz.custom");
  });
});
