import { Prisma } from "../generated/prisma/client";
import { TelegramService } from "./telegram.service";

/** RIV-REV-046: inbound Telegram updates are stored before they are acknowledged, deduplicated, retried and dead-lettered. */
type Row = {
  updateId: bigint;
  payload: unknown;
  status: string;
  attempts: number;
  nextTryAt: Date;
  lastError?: string | null;
  processedAt?: Date | null;
};

function fakePrisma() {
  const rows = new Map<bigint, Row>();
  const t = {
    create: jest.fn(async ({ data }: { data: { updateId: bigint; payload: unknown } }) => {
      if (rows.has(data.updateId))
        throw new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" });
      rows.set(data.updateId, { ...data, status: "pending", attempts: 0, nextTryAt: new Date(0) });
      return rows.get(data.updateId);
    }),
    findMany: jest.fn(async ({ where, take }: any) =>
      [...rows.values()]
        .filter(
          (r) =>
            where.status.in.includes(r.status) &&
            r.nextTryAt <= where.nextTryAt.lte &&
            (where.updateId === undefined || r.updateId === where.updateId),
        )
        .slice(0, take),
    ),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const r = rows.get(where.updateId);
      if (!r || !where.status.in.includes(r.status) || r.nextTryAt > where.nextTryAt.lte) return { count: 0 };
      r.status = data.status;
      r.attempts += data.attempts.increment;
      r.nextTryAt = data.nextTryAt;
      return { count: 1 };
    }),
    findUnique: jest.fn(async ({ where }: any) => rows.get(where.updateId) ?? null),
    update: jest.fn(async ({ where, data }: any) => Object.assign(rows.get(where.updateId)!, data)),
    count: jest.fn(
      async ({ where }: any) =>
        [...rows.values()].filter((r) =>
          where.status.in ? where.status.in.includes(r.status) : r.status === where.status,
        ).length,
    ),
    deleteMany: jest.fn(async () => ({ count: 0 })),
  };
  return { rows, prisma: { telegramInboxUpdate: t } };
}

describe("TelegramService durable inbox", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = "123:abc";
    process.env.TELEGRAM_OWNER_CHAT_ID = "1691833166";
  });
  afterEach(() => {
    process.env = { ...env };
  });
  const update = (id: number) => ({
    update_id: id,
    message: { from: { id: 1691833166 }, chat: { id: 1691833166 }, text: "x" },
  });

  it("stores an update before anything is processed, and a redelivery is a no-op", async () => {
    const { prisma, rows } = fakePrisma();
    const svc = new TelegramService(prisma as never);
    expect(await svc.acceptUpdate(update(10))).toMatchObject({ stored: true, duplicate: false });
    expect(await svc.acceptUpdate(update(10))).toMatchObject({ stored: false, duplicate: true });
    expect(rows.size).toBe(1);
  });
  it("ignores bodies without a valid update_id", async () => {
    const { prisma, rows } = fakePrisma();
    const svc = new TelegramService(prisma as never);
    for (const bad of [null, {}, { update_id: "5" }, { update_id: -1 }, { update_id: 1.5 }]) {
      expect(await svc.acceptUpdate(bad)).toMatchObject({ stored: false, duplicate: false });
    }
    expect(rows.size).toBe(0);
  });
  it("a storage failure is thrown (so the webhook answers 5xx and Telegram redelivers)", async () => {
    const { prisma } = fakePrisma();
    prisma.telegramInboxUpdate.create.mockRejectedValueOnce(new Error("db down"));
    await expect(new TelegramService(prisma as never).acceptUpdate(update(1))).rejects.toThrow("db down");
  });
  it("a processed update becomes done and is not run again", async () => {
    const { prisma, rows } = fakePrisma();
    const svc = new TelegramService(prisma as never);
    const handle = jest.spyOn(svc, "handleUpdate").mockResolvedValue(undefined);
    await svc.acceptUpdate(update(5));
    expect(await svc.processInbox()).toMatchObject({ processed: 1, failed: 0 });
    expect(await svc.processInbox()).toMatchObject({ processed: 0 });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(rows.get(5n)?.status).toBe("done");
  });
  it("a failing handler schedules a retry; a later success completes it; the same update is never double-claimed", async () => {
    const { prisma, rows } = fakePrisma();
    const svc = new TelegramService(prisma as never);
    const handle = jest
      .spyOn(svc, "handleUpdate")
      .mockRejectedValueOnce(new Error("telegram 500"))
      .mockResolvedValue(undefined);
    await svc.acceptUpdate(update(6));
    const t0 = new Date();
    expect(await svc.processInbox(10, t0)).toMatchObject({ failed: 1, dead: 0 });
    expect(rows.get(6n)).toMatchObject({ status: "retry", attempts: 1, lastError: "telegram 500" });
    expect(await svc.processInbox(10, t0)).toMatchObject({ processed: 0, failed: 0 }); // not due yet
    expect(await svc.processInbox(10, new Date(t0.getTime() + 10 * 60_000))).toMatchObject({ processed: 1 });
    expect(rows.get(6n)?.status).toBe("done");
    expect(handle).toHaveBeenCalledTimes(2);
  });
  it("after the maximum attempts the update is dead-lettered and reported by the backlog", async () => {
    const { prisma, rows } = fakePrisma();
    const svc = new TelegramService(prisma as never);
    jest.spyOn(svc, "handleUpdate").mockRejectedValue(new Error("always"));
    await svc.acceptUpdate(update(7));
    let now = new Date();
    for (let i = 0; i < 5; i++) {
      await svc.processInbox(10, now);
      now = new Date(now.getTime() + 60 * 60_000);
    }
    expect(rows.get(7n)?.status).toBe("dead");
    expect(await svc.processInbox(10, new Date(now.getTime() + 24 * 3_600_000))).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(await svc.inboxBacklog()).toEqual({ retry: 0, dead: 1 });
  });
  it("a crashed worker's stale lease is taken over after it expires", async () => {
    const { prisma, rows } = fakePrisma();
    const svc = new TelegramService(prisma as never);
    jest.spyOn(svc, "handleUpdate").mockResolvedValue(undefined);
    await svc.acceptUpdate(update(8));
    Object.assign(rows.get(8n)!, { status: "processing", attempts: 1, nextTryAt: new Date(Date.now() - 1000) });
    expect(await svc.processInbox()).toMatchObject({ processed: 1 });
  });
});

describe("TelegramService.dayStats uses the shared financial policy (RIV-REV-047)", () => {
  it("keeps active value, paid revenue, COD collected/uncollected and pending payment apart", async () => {
    const mk = (status: string, paymentMethod: string, paymentStatus: string, totalAmount: string) => ({
      status,
      paymentMethod,
      paymentStatus,
      totalAmount,
      items: [],
    });
    const prisma = {
      order: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            mk("PAID", "ONLINE", "PAID", "400.00"),
            mk("DELIVERED", "COD", "PAID", "100.00"),
            mk("SHIPPED", "COD", "PENDING", "300.00"),
            mk("PENDING", "ONLINE", "PENDING", "50.00"),
            mk("EXPIRED", "ONLINE", "PENDING", "70.00"),
          ]),
      },
    };
    const s = await new TelegramService(prisma as never).dayStats("2026-11-05");
    expect(s).toMatchObject({
      orders: 5,
      cancelled: 1,
      activeOrderValuePiasters: 85000,
      paidRevenuePiasters: 50000,
      codCollectedPiasters: 10000,
      codUncollectedPiasters: 30000,
      pendingPaymentPiasters: 5000,
    });
  });
});
