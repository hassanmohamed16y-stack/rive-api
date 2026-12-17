import { ReferralsService } from "./referrals.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-052 on real PostgreSQL: a customer gets exactly one referral code however many requests race. */
describeWithDatabase("ReferralsService.getMyCode (real PostgreSQL, concurrent)", () => {
  const prisma = createPrismaClient();
  const service = new ReferralsService(prisma as never);
  const tag = `ref${Date.now()}`;
  const users: string[] = [];
  beforeAll(async () => {
    await prisma.$connect();
    for (let i = 0; i < 5; i++)
      users.push(
        (
          await prisma.user.create({
            data: { email: `${tag}-${i}@example.test`, fullName: "r", passwordHash: "x", role: "CUSTOMER" },
          })
        ).id,
      );
  });
  afterAll(async () => {
    await prisma.referralCode.deleteMany({ where: { customerId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  it("20 simultaneous calls for one customer return the same single code", async () => {
    for (const userId of users) {
      const results = await Promise.all(Array.from({ length: 20 }, () => service.getMyCode(userId)));
      expect(new Set(results.map((r) => r.code)).size).toBe(1);
      expect(await prisma.referralCode.count({ where: { customerId: userId } })).toBe(1);
    }
  });
  it("the database itself refuses a second code for the same customer", async () => {
    await expect(
      prisma.referralCode.create({ data: { customerId: users[0], code: `X-${tag}` } }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
  it("codes without a customer (system codes) are not constrained", async () => {
    const a = await prisma.referralCode.create({ data: { code: `S1-${tag}` } });
    const b = await prisma.referralCode.create({ data: { code: `S2-${tag}` } });
    await prisma.referralCode.deleteMany({ where: { id: { in: [a.id, b.id] } } });
  });
});
