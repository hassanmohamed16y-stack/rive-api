import { UserRole } from "../generated/prisma/client";
import { AuthService } from "./auth.service";
import { createPrismaClient } from "../prisma/client-factory";

/** P3-3: the login-counter cleanup on a real PostgreSQL (throwaway database only). */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("LoginLock cleanup (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AuthService(prisma as any, {} as any, {} as any, {} as any);
  const tag = `ll-${Date.now()}`;
  let userId = "";
  beforeAll(async () => {
    userId = (
      await prisma.user.create({
        data: { email: `${tag}@example.com`, fullName: "LL", passwordHash: "x", role: UserRole.CUSTOMER },
      })
    ).id;
  });
  afterAll(async () => {
    await prisma.user.delete({ where: { id: userId } }); // LoginLock rows go with the user (CASCADE)
    await prisma.$disconnect();
  });

  it("LL-1 deletes old unlocked rows and old expired locks; keeps fresh rows and active locks", async () => {
    const old = new Date(Date.now() - 3 * 86_400_000);
    const mk = (ipKey: string, lockedUntil: Date | null) =>
      prisma.loginLock.create({ data: { userId, ipKey, failedAttempts: 2, lockedUntil } });
    await mk("old-unlocked", null);
    await mk("old-expired-lock", new Date(Date.now() - 86_400_000));
    await mk("old-active-lock", new Date(Date.now() + 600_000));
    await mk("fresh-unlocked", null);
    // updatedAt is set by Prisma on create/update: age the three "old" rows directly
    await prisma.$executeRaw`UPDATE "LoginLock" SET "updatedAt" = ${old} WHERE "userId" = ${userId} AND "ipKey" LIKE 'old-%'`;

    const result = await service.purgeStaleLoginLocks();
    expect(result.deleted).toBeGreaterThanOrEqual(2);
    const left = (await prisma.loginLock.findMany({ where: { userId } })).map((r) => r.ipKey).sort();
    expect(left).toEqual(["fresh-unlocked", "old-active-lock"]);
  });
});
