import { UsersService } from "./users.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-039: two admins removing each other at the same time can never leave the system with no active Full Admin. */
describeWithDatabase("UsersService last Full Admin invariant (real PostgreSQL, concurrent)", () => {
  const prisma = createPrismaClient();
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  };
  const service = new UsersService(prisma as never, audit as never);
  const tag = `lfa${Date.now()}`;
  let fullAdminRoleId = "";
  let otherRoleId = "";
  let createdFullAdminRole = false;
  let a = "";
  let b = "";
  /** Active full_admin rows left behind by OTHER specs sharing this throwaway database; parked for the run and restored after. */
  let parked: string[] = [];

  async function fullAdmins() {
    return prisma.user.count({
      where: { roleId: fullAdminRoleId, isActive: true },
    });
  }
  async function reset() {
    await prisma.user.updateMany({
      where: { id: { in: [a, b] } },
      data: { isActive: true, roleId: fullAdminRoleId },
    });
    await prisma.user.deleteMany({
      where: { email: { startsWith: `extra-${tag}` } },
    });
  }

  beforeAll(async () => {
    await prisma.$connect();
    const existing = await prisma.role.findUnique({
      where: { name: "full_admin" },
    });
    if (existing) fullAdminRoleId = existing.id;
    else {
      fullAdminRoleId = (
        await prisma.role.create({
          data: { name: "full_admin", label: "Full admin" },
        })
      ).id;
      createdFullAdminRole = true;
    }
    otherRoleId = (
      await prisma.role.create({
        data: { name: `cashier-${tag}`, label: "Cashier" },
      })
    ).id;
    // Isolation: any other active full_admin would hide the race. Other specs (run in band against the same throwaway database)
    // can leave one behind, so park them for the duration of this spec and restore them afterwards.
    parked = (
      await prisma.user.findMany({
        where: { roleId: fullAdminRoleId, isActive: true },
        select: { id: true },
      })
    ).map((u) => u.id);
    if (parked.length)
      await prisma.user.updateMany({
        where: { id: { in: parked } },
        data: { isActive: false },
      });
    expect(
      await prisma.user.count({
        where: { roleId: fullAdminRoleId, isActive: true },
      }),
    ).toBe(0);
    const mk = (n: string) =>
      prisma.user.create({
        data: {
          email: `${n}-${tag}@example.test`,
          fullName: n,
          passwordHash: "x",
          role: "ADMIN",
          roleId: fullAdminRoleId,
          isActive: true,
        },
      });
    a = (await mk("a")).id;
    b = (await mk("b")).id;
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [a, b] } } });
    if (parked.length)
      await prisma.user.updateMany({
        where: { id: { in: parked } },
        data: { isActive: true },
      });
    await prisma.role.delete({ where: { id: otherRoleId } });
    if (createdFullAdminRole) await prisma.role.delete({ where: { id: fullAdminRoleId } });
    await prisma.$disconnect();
  });
  beforeEach(reset);

  const settle = (ps: Promise<unknown>[]) => Promise.allSettled(ps);

  it("two concurrent disables of the only two Full Admins: exactly one succeeds, one stays active", async () => {
    for (let round = 0; round < 15; round++) {
      await reset();
      const r = await settle([service.disableUser(a, { id: b }), service.disableUser(b, { id: a })]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(await fullAdmins()).toBe(1);
    }
  });

  it("two concurrent demotions: exactly one succeeds", async () => {
    for (let round = 0; round < 15; round++) {
      await reset();
      const r = await settle([
        service.updateUser(a, { roleId: otherRoleId } as never, { id: b }),
        service.updateUser(b, { roleId: otherRoleId } as never, { id: a }),
      ]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(await fullAdmins()).toBe(1);
    }
  });

  // RIV-REV-070 (same invariant as 039): the reciprocal mixed case - one demotes the other while that one disables the first.
  it("reciprocal demotion + disable of the two Full Admins: exactly one succeeds, one Full Admin remains", async () => {
    for (let round = 0; round < 15; round++) {
      await reset();
      const r = await settle([
        service.updateUser(a, { roleId: otherRoleId } as never, { id: b }),
        service.disableUser(b, { id: a }),
      ]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(await fullAdmins()).toBe(1);
    }
  });

  it("a concurrent delete and a disable of the two Full Admins: exactly one succeeds", async () => {
    await reset();
    const r = await settle([service.deleteUser(a, { id: b }), service.disableUser(b, { id: a })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await fullAdmins()).toBe(1);
    // restore the deleted one is not possible; recreate for later tests
    if (!(await prisma.user.findUnique({ where: { id: a } }))) {
      a = (
        await prisma.user.create({
          data: {
            email: `a2-${tag}@example.test`,
            fullName: "a2",
            passwordHash: "x",
            role: "ADMIN",
            roleId: fullAdminRoleId,
            isActive: true,
          },
        })
      ).id;
    }
  });

  it("with a third active Full Admin both removals are allowed", async () => {
    await reset();
    const c = await prisma.user.create({
      data: {
        email: `extra-${tag}-c@example.test`,
        fullName: "c",
        passwordHash: "x",
        role: "ADMIN",
        roleId: fullAdminRoleId,
        isActive: true,
      },
    });
    const r = await settle([service.disableUser(a, { id: b }), service.disableUser(b, { id: a })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(2);
    expect(await fullAdmins()).toBe(1);
    await prisma.user.delete({ where: { id: c.id } });
  });

  it("RIV-REV-040: if the audit row cannot be written, the privileged change is rolled back too (no change without a trail)", async () => {
    // a third (non-last) admin so the lock/last-admin path is irrelevant; use the strict audit writing to the real DB and force a failure
    audit.recordStrict.mockRejectedValueOnce(new Error("audit store unavailable"));
    await expect(service.disableUser(a, { id: b })).rejects.toThrow("audit store unavailable");
    const row = await prisma.user.findUnique({ where: { id: a } });
    expect(row?.isActive).toBe(true);
  });
});
