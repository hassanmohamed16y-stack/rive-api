import { isFirstSeedRun, seedDatabase } from "../../prisma/seed-logic";

/**
 * A prisma stub where any model method that is not explicitly provided throws,
 * so the test fails if the seed touches data it should leave alone.
 */
function prismaStub(roleCount: number) {
  const calls: string[] = [];
  const upsertOk = () => jest.fn(async ({ create }) => ({ id: "x", ...create }));
  const allowed: Record<string, Record<string, jest.Mock>> = {
    role: {
      count: jest.fn().mockResolvedValue(roleCount),
      upsert: jest.fn(async ({ where }) => ({ id: `role-${where.name}` })),
    },
    permission: {
      upsert: jest.fn(async ({ where }) => ({ id: `perm-${where.key}` })),
    },
    rolePermission: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }) => ({ id: "user-1", ...data })),
    },
    siteSettings: { upsert: upsertOk() },
    messageTemplate: { upsert: upsertOk() },
    staticPage: { upsert: upsertOk() },
  };
  const prisma = new Proxy(
    {},
    {
      get(_t, model: string) {
        return new Proxy(
          {},
          {
            get(_m, method: string) {
              calls.push(`${model}.${method}`);
              const fn = allowed[model]?.[method];
              if (!fn) throw new Error(`unexpected call ${model}.${method}`);
              return fn;
            },
          },
        );
      },
    },
  );
  return { prisma: prisma as any, allowed, calls };
}

describe("seed on an existing database", () => {
  const original = process.env.SEED_FORCE;
  afterEach(() => {
    if (original === undefined) delete process.env.SEED_FORCE;
    else process.env.SEED_FORCE = original;
  });

  it("detects a first run only when there are no roles", async () => {
    delete process.env.SEED_FORCE;
    expect(await isFirstSeedRun(prismaStub(0).prisma)).toBe(true);
    expect(await isFirstSeedRun(prismaStub(3).prisma)).toBe(false);
  });

  it("SEED_FORCE=true forces a full seed", async () => {
    process.env.SEED_FORCE = "true";
    expect(await isFirstSeedRun(prismaStub(3).prisma)).toBe(true);
  });

  it("only syncs permissions and full_admin, and never re-inserts deleted data or accounts", async () => {
    delete process.env.SEED_FORCE;
    const { prisma, allowed, calls } = prismaStub(3);

    await seedDatabase(prisma);

    const roleNames = allowed.role.upsert.mock.calls.map(([a]) => a.where.name);
    expect(roleNames).toEqual(["full_admin"]);
    expect(calls.some((c) => c.startsWith("shippingZone."))).toBe(false);
    expect(calls.some((c) => c.startsWith("category."))).toBe(false);
    expect(calls).not.toContain("user.create");
  });
});

describe("seed on a brand-new database", () => {
  const original = process.env.SEED_FORCE;
  beforeEach(() => {
    delete process.env.SEED_FORCE;
    process.env.ADMIN_INITIAL_PASSWORD = "a-strong-test-password";
    process.env.SEED_ADMIN_EMAIL = "Owner@Example.Test";
  });
  afterEach(() => {
    delete process.env.ADMIN_INITIAL_PASSWORD;
    delete process.env.SEED_ADMIN_EMAIL;
    if (original === undefined) delete process.env.SEED_FORCE;
    else process.env.SEED_FORCE = original;
  });

  it("P3-5-S3-007d: refuses to create the admin without ADMIN_INITIAL_PASSWORD (no public default password)", async () => {
    const saved = process.env.ADMIN_INITIAL_PASSWORD;
    try {
      delete process.env.ADMIN_INITIAL_PASSWORD;
      const missing = prismaStub(0);
      await expect(seedDatabase(missing.prisma)).rejects.toThrow(/ADMIN_INITIAL_PASSWORD/);
      expect(missing.allowed.user.create).not.toHaveBeenCalled();
      expect(missing.calls.filter((c) => /\.(upsert|create|createMany|deleteMany)$/.test(c))).toEqual([]);
      process.env.ADMIN_INITIAL_PASSWORD = "short";
      const weak = prismaStub(0);
      await expect(seedDatabase(weak.prisma)).rejects.toThrow(/12/);
      expect(weak.allowed.user.create).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.ADMIN_INITIAL_PASSWORD;
      else process.env.ADMIN_INITIAL_PASSWORD = saved;
    }
  });

  it("A8: refuses to create the admin without SEED_ADMIN_EMAIL (no default address) or with an invalid one", async () => {
    delete process.env.SEED_ADMIN_EMAIL;
    const missing = prismaStub(0);
    await expect(seedDatabase(missing.prisma)).rejects.toThrow(/SEED_ADMIN_EMAIL/);
    expect(missing.allowed.user.create).not.toHaveBeenCalled();
    // Nothing may be written before the refusal, or the next run would think the database is already seeded.
    expect(missing.calls.filter((c) => /\.(upsert|create|createMany|deleteMany)$/.test(c))).toEqual([]);
    for (const bad of ["admin", "a@b", "a b@c.d", "@c.d"]) {
      process.env.SEED_ADMIN_EMAIL = bad;
      const stub = prismaStub(0);
      await expect(seedDatabase(stub.prisma)).rejects.toThrow(/valid email/);
      expect(stub.allowed.user.create).not.toHaveBeenCalled();
    }
  });

  it("A8: the source no longer contains the old default address", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const text = require("fs").readFileSync(require("path").join(__dirname, "../../prisma/seed-logic.ts"), "utf8");
    expect(text).not.toContain("admin@rive.com");
  });

  it("writes only the essentials and no demo data", async () => {
    const { prisma, allowed, calls } = prismaStub(0);

    await seedDatabase(prisma);

    const models = new Set(calls.map((c) => c.split(".")[0]));
    expect([...models].sort()).toEqual(
      ["messageTemplate", "permission", "role", "rolePermission", "siteSettings", "staticPage", "user"].sort(),
    );

    const createdEmails = allowed.user.create.mock.calls.map(([a]) => a.data.email);
    expect(createdEmails).toEqual(["owner@example.test"]);
  });

  it("starts the store closed for maintenance", async () => {
    const { prisma, allowed } = prismaStub(0);

    await seedDatabase(prisma);

    const [args] = allowed.siteSettings.upsert.mock.calls[0];
    expect(args.create.isMaintenanceMode).toBe(true);
    expect(args.update).toEqual({});
  });

  it("creates the four static pages empty and unpublished", async () => {
    const { prisma, allowed } = prismaStub(0);

    await seedDatabase(prisma);

    const pages = allowed.staticPage.upsert.mock.calls.map(([a]) => a.create);
    expect(pages.map((p) => p.slug).sort()).toEqual(["about-us", "faq", "return-policy", "terms"]);
    for (const page of pages) {
      expect(page.isPublished).toBe(false);
      expect(page.contentAr).toBe("");
    }
  });
});
