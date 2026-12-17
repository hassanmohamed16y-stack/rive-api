import { PaymentMethod } from "../../generated/prisma/client";
import { NotificationOutboxService, OUTBOX_LEASE_MS, PAYMENT_VERIFIED_LATE } from "./notification-outbox.service";
import { PrismaNotificationOutboxStore } from "./notification-outbox.store";
import { createPrismaClient } from "../../prisma/client-factory";

/**
 * The outbox store on a real PostgreSQL (a THROWAWAY database only): claim with SKIP LOCKED, fenced completion, lease expiry to UNKNOWN,
 * the unique (orderId, type) index, and enqueue inside a transaction that rolls back. No message is sent (the provider is a stub).
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("notification outbox (real PostgreSQL)", () => {
  const db = createPrismaClient();
  const store = new PrismaNotificationOutboxStore(db as never);
  const tag = `obdb${Date.now()}`;
  const ids: string[] = [];

  const makeOrder = async (i: number) => {
    const o = await db.order.create({
      data: {
        orderNumber: `${tag}-${i}`,
        totalAmount: 10,
        paymentMethod: PaymentMethod.ONLINE,
        paymentStatus: "PAID",
        shippingPhone: "+201012345678",
      } as never,
    });
    ids.push(o.id);
    return o.id;
  };

  beforeAll(async () => db.$connect());
  afterEach(async () => {
    await db.notificationOutbox.deleteMany({ where: { orderId: { in: ids } } });
    await db.order.deleteMany({ where: { id: { in: ids } } });
    ids.length = 0;
  });
  afterAll(async () => db.$disconnect());

  it("B-01 enqueue is idempotent (ON CONFLICT DO NOTHING) and rolls back with its transaction", async () => {
    const orderId = await makeOrder(1);
    await db.$transaction(async (tx) => {
      await NotificationOutboxService.enqueueInTx(tx as never, orderId);
      await NotificationOutboxService.enqueueInTx(tx as never, orderId); // a repeated repair: no error, no second row
    });
    expect(await db.notificationOutbox.count({ where: { orderId } })).toBe(1);
    const o2 = await makeOrder(2);
    await expect(
      db.$transaction(async (tx) => {
        await NotificationOutboxService.enqueueInTx(tx as never, o2);
        throw new Error("repair failed after queuing");
      }),
    ).rejects.toThrow();
    expect(await db.notificationOutbox.count({ where: { orderId: o2 } })).toBe(0); // no repair, no message
  });

  it("B-02 two workers claim DIFFERENT rows (SKIP LOCKED); a row is claimed once", async () => {
    for (let i = 0; i < 8; i++) await NotificationOutboxService.enqueueInTx(db as never, await makeOrder(10 + i));
    const [a, b] = await Promise.all([
      store.claimDue(5, OUTBOX_LEASE_MS, "wA"),
      store.claimDue(5, OUTBOX_LEASE_MS, "wB"),
    ]);
    const all = [...a, ...b].map((r) => r.id);
    expect(all).toHaveLength(8);
    expect(new Set(all).size).toBe(8);
    expect(await store.claimDue(5, OUTBOX_LEASE_MS, "wC")).toHaveLength(0);
  });

  it("B-03 completion is fenced on the lease token and on SENDING; the lease expiring on the DATABASE clock makes the row UNKNOWN, never PENDING", async () => {
    const orderId = await makeOrder(30);
    await NotificationOutboxService.enqueueInTx(db as never, orderId);
    const [row] = await store.claimDue(1, OUTBOX_LEASE_MS, "w1");
    expect(row.attempts).toBe(1);
    expect(
      await store.complete(
        { ...row, leaseToken: "someone-else" },
        { status: "SENT", providerMessageId: "x", sentAs: "free_text" },
      ),
    ).toBe(false);
    await db.$executeRaw`UPDATE "NotificationOutbox" SET "leaseUntil" = timezone('UTC', now()) - interval '1 second' WHERE "id" = ${row.id}`;
    expect(await store.expireStuck()).toBe(1);
    const after = await db.notificationOutbox.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "UNKNOWN", lastError: "LEASE_EXPIRED" });
    // the slow worker finishes late: its result is refused, the row stays for a person
    expect(await store.complete(row, { status: "SENT", providerMessageId: "late", sentAs: "free_text" })).toBe(false);
    expect((await db.notificationOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("UNKNOWN");
    expect(await store.claimDue(5, OUTBOX_LEASE_MS, "w2")).toHaveLength(0); // UNKNOWN is never claimed automatically
  });

  it("B-04 every outcome is stored with the right fields: SENT keeps the provider id, retry waits, FAILED / UNKNOWN keep a short code", async () => {
    const o = [await makeOrder(40), await makeOrder(41), await makeOrder(42), await makeOrder(43)];
    for (const id of o) await NotificationOutboxService.enqueueInTx(db as never, id);
    const rows = await store.claimDue(10, OUTBOX_LEASE_MS, "w1");
    const by = (orderId: string) => rows.find((r) => r.orderId === orderId)!;
    expect(await store.complete(by(o[0]), { status: "SENT", providerMessageId: "wamid.1", sentAs: "template" })).toBe(
      true,
    );
    expect(await store.complete(by(o[1]), { status: "PENDING", retryInMs: 120_000, lastError: "RATE_LIMITED" })).toBe(
      true,
    );
    expect(await store.complete(by(o[2]), { status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" })).toBe(true);
    expect(await store.complete(by(o[3]), { status: "UNKNOWN", lastError: "TIMEOUT" })).toBe(true);
    const got = await db.notificationOutbox.findMany({ where: { orderId: { in: o } } });
    const g = (id: string) => got.find((r) => r.orderId === id)!;
    expect(g(o[0])).toMatchObject({
      status: "SENT",
      providerMessageId: "wamid.1",
      sentAs: "template",
      leaseToken: null,
    });
    expect(g(o[1]).status).toBe("PENDING");
    expect(g(o[1]).nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(g(o[2])).toMatchObject({ status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" });
    expect(g(o[3])).toMatchObject({ status: "UNKNOWN", lastError: "TIMEOUT" });
    expect(await store.claimDue(10, OUTBOX_LEASE_MS, "w2")).toHaveLength(0); // the retry is not due yet
    void PAYMENT_VERIFIED_LATE;
  });
});
