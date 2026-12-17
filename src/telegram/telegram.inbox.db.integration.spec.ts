import { TelegramService } from "./telegram.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-046 on real PostgreSQL: duplicate deliveries and overlapping workers run a command exactly once. */
describeWithDatabase("Telegram inbox (real PostgreSQL, concurrent)", () => {
  const prisma = createPrismaClient();
  const base = 9_000_000_000 + (Date.now() % 1_000_000);
  const env = { ...process.env };
  beforeAll(async () => {
    process.env.TELEGRAM_BOT_TOKEN = "123:abc";
    process.env.TELEGRAM_OWNER_CHAT_ID = "1691833166";
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.telegramInboxUpdate.deleteMany({ where: { updateId: { gte: BigInt(base), lt: BigInt(base + 100) } } });
    process.env = { ...env };
    await prisma.$disconnect();
  });
  it("the same update_id delivered 10 times at once is stored once, and handled once", async () => {
    const svc = new TelegramService(prisma as never);
    const handle = jest.spyOn(svc, "handleUpdate").mockResolvedValue(undefined);
    const u = { update_id: base + 1, message: { text: "x" } };
    const stored = await Promise.all(Array.from({ length: 10 }, () => svc.acceptUpdate(u)));
    expect(stored.filter((s) => s.stored)).toHaveLength(1);
    await Promise.all(Array.from({ length: 5 }, () => svc.processInbox(10, new Date(), base + 1)));
    expect(handle).toHaveBeenCalledTimes(1);
    expect((await prisma.telegramInboxUpdate.findUnique({ where: { updateId: BigInt(base + 1) } }))?.status).toBe(
      "done",
    );
  });
  it("a failing update retries, and is dead-lettered after the maximum attempts", async () => {
    const svc = new TelegramService(prisma as never);
    jest.spyOn(svc, "handleUpdate").mockRejectedValue(new Error("always"));
    await svc.acceptUpdate({ update_id: base + 2 });
    let now = new Date();
    for (let i = 0; i < 6; i++) {
      await svc.processInbox(50, now, base + 2);
      now = new Date(now.getTime() + 60 * 60_000);
    }
    const row = await prisma.telegramInboxUpdate.findUnique({ where: { updateId: BigInt(base + 2) } });
    expect(row?.status).toBe("dead");
    expect(row?.attempts).toBe(5);
  });
});
