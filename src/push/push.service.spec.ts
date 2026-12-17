import { draftFromEvent, inQuietHours, cairoMinutes } from "./push.format";
import { PushService, kindsForUser, userMayReceive } from "./push.service";

const admin = (overrides: Record<string, unknown> = {}) => ({
  role: "ADMIN",
  isActive: true,
  isBlocked: false,
  deletedAt: null,
  roleRecord: { name: "full_admin", permissions: [] },
  ...overrides,
});

const device = (id: string, user: any, extra: Record<string, unknown> = {}) => ({
  id,
  endpoint: `https://push.example.com/${id}`,
  p256dh: "p",
  auth: "a",
  kinds: [],
  quietStart: null,
  quietEnd: null,
  failureCount: 0,
  user,
  ...extra,
});

describe("push format", () => {
  it("turns a new order event into a notification that opens the order", () => {
    const draft = draftFromEvent({
      type: "order.created",
      data: {
        order: { order_id: "ord_1", order_number: "RIV-1", total_piasters: 150000, payment_method: "COD" },
        lines: [{ name: "Robe", qty: 1 }],
      },
    });
    expect(draft).toMatchObject({
      kind: "order.created",
      permission: "orders.view",
      url: "/dashboard/orders/ord_1",
    });
    expect(draft?.title).toContain("طلب جديد");
    expect(draft?.body).toContain("RIV-1");
  });

  it("D2 privacy: a new-order push carries order number and amount only, never name, phone, city, items, note or campaign", () => {
    const draft = draftFromEvent({
      type: "order.created",
      data: {
        order: {
          order_id: "ord_1",
          order_number: "RIV-1",
          total_piasters: 150000,
          payment_method: "COD",
          phone: "01000000000",
        },
        customer_name: "Sara Example",
        address: { city: "Giza", line1: "1 Example St" },
        lines: [{ name: "Robe Secret", qty: 1 }],
        customer_note: "ring twice",
        coupon_code: "SECRETCODE",
        utm: { source: "ig", campaign: "launch" },
      },
    });
    const all = `${draft?.title}\n${draft?.body}`;
    expect(all).toContain("RIV-1");
    expect(all).toMatch(/1,?500/);
    for (const leak of [
      "Sara",
      "01000000000",
      "Giza",
      "Example St",
      "Robe Secret",
      "ring twice",
      "SECRETCODE",
      "launch",
    ]) {
      expect(all).not.toContain(leak);
    }
  });

  it("only announces stock when a size runs out", () => {
    expect(draftFromEvent({ type: "stock.changed", data: { available: 3, delta: -1 } })).toBeNull();
    expect(draftFromEvent({ type: "stock.changed", data: { available: 0, delta: -1, sku: "S1" } })).toMatchObject({
      kind: "stock.out",
      permission: "products.view",
    });
  });

  it("marks failed admin logins as critical", () => {
    expect(draftFromEvent({ type: "admin.login", data: { success: false, ip: "1.2.3.4" } })).toMatchObject({
      kind: "admin.login_failed",
      level: "critical",
    });
  });

  it("flags logins from a new device", () => {
    const draft = draftFromEvent({ type: "admin.login", data: { success: true, new_device: true, ip: "1.2.3.4" } });
    expect(draft).toMatchObject({ kind: "admin.new_device", level: "critical" });
    expect(draft?.title).toContain("جهاز جديد");
  });

  it("handles quiet hours that wrap past midnight", () => {
    expect(inQuietHours(23 * 60 + 30, 23 * 60, 8 * 60)).toBe(true);
    expect(inQuietHours(7 * 60, 23 * 60, 8 * 60)).toBe(true);
    expect(inQuietHours(12 * 60, 23 * 60, 8 * 60)).toBe(false);
    expect(inQuietHours(12 * 60, null, null)).toBe(false);
  });

  it("computes Cairo minutes", () => {
    const m = cairoMinutes(new Date("2026-11-05T10:15:00Z"));
    expect(m).toBe(12 * 60 + 15);
  });
});

describe("recipients", () => {
  it("lets only active admins with the permission receive", () => {
    expect(userMayReceive(admin() as any, "orders.view")).toBe(true);
    const limited = admin({ roleRecord: { name: "support", permissions: [{ permission: { key: "products.view" } }] } });
    expect(userMayReceive(limited as any, "orders.view")).toBe(false);
    expect(userMayReceive(limited as any, "products.view")).toBe(true);
    expect(userMayReceive(admin({ role: "CUSTOMER" }) as any, null)).toBe(false);
    expect(userMayReceive(admin({ isBlocked: true }) as any, null)).toBe(false);
  });

  it("lists only the kinds a user may see", () => {
    const kinds = kindsForUser({ roleName: "support", permissions: ["products.view"] }).map((k) => k.kind);
    expect(kinds).toContain("stock.out");
    expect(kinds).not.toContain("order.created");
    expect(kindsForUser({ roleName: "full_admin" }).length).toBeGreaterThan(5);
  });
});

/** In-memory PushDelivery table (composite key notificationId + subscriptionId). */
function deliveries() {
  const rows = new Map<string, any>();
  return {
    rows,
    findMany: jest.fn(async ({ where }: any) =>
      [...rows.values()].filter((r) => r.notificationId === where.notificationId),
    ),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const k = `${where.notificationId_subscriptionId.notificationId}|${where.notificationId_subscriptionId.subscriptionId}`;
      rows.set(k, rows.has(k) ? { ...rows.get(k), ...update } : { ...create });
      return rows.get(k);
    }),
  };
}

describe("PushService.dispatchPending", () => {
  const now = new Date("2026-11-05T10:00:00Z"); // 12:00 Cairo

  beforeEach(() => {
    process.env.WEB_PUSH_PUBLIC_KEY = "pub";
    process.env.WEB_PUSH_PRIVATE_KEY = "priv";
  });
  afterEach(() => {
    delete process.env.WEB_PUSH_PUBLIC_KEY;
    delete process.env.WEB_PUSH_PRIVATE_KEY;
  });

  function setup(devices: any[], row: Record<string, unknown>) {
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      adminNotification: {
        findMany: jest.fn().mockResolvedValue([{ id: "n1" }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: "n1",
          kind: "order.created",
          level: "info",
          title: "🛍️ طلب جديد",
          body: "RIV-1",
          url: "/dashboard/orders/o1",
          permission: "orders.view",
          pushAttempts: 1,
          createdAt: now,
          ...row,
        }),
        update: jest.fn().mockResolvedValue({}),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      pushDelivery: deliveries(),
      pushSubscription: {
        findMany: jest.fn().mockResolvedValue(devices),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      order: { count: jest.fn().mockResolvedValue(4), findMany: jest.fn().mockResolvedValue([]) },
      alertSettings: { findUnique: jest.fn().mockResolvedValue({ pendingReminderMinutes: 15 }) },
      adminInboxState: { findUnique: jest.fn(), upsert: jest.fn() },
    };
    const service = new PushService(prisma);
    const sender = jest.fn().mockResolvedValue({});
    service.setSender(sender);
    return { prisma, service, sender };
  }

  it("sends to allowed devices with the pending-orders badge", async () => {
    const limited = admin({ roleRecord: { name: "support", permissions: [{ permission: { key: "products.view" } }] } });
    const { prisma, service, sender } = setup([device("d1", admin()), device("d2", limited)], {});
    const summary = await service.dispatchPending(10, now);
    expect(summary).toMatchObject({ enabled: true, sent: 1 });
    expect(sender).toHaveBeenCalledTimes(1);
    const [sub, payload, options] = sender.mock.calls[0];
    expect(sub.endpoint).toContain("d1");
    expect(JSON.parse(payload)).toMatchObject({ url: "/dashboard/orders/o1", badge: 4 });
    expect(options.urgency).toBe("high");
    expect(prisma.adminNotification.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ pushStatus: "sent" }) }),
    );
  });

  it("respects kinds and quiet hours, but critical passes", async () => {
    const quiet = device("d1", admin(), { quietStart: 11 * 60, quietEnd: 13 * 60 });
    const optedOut = device("d2", admin(), { kinds: ["stock.out"] });
    const { service, sender } = setup([quiet, optedOut], {});
    expect((await service.dispatchPending(10, now)).skipped).toBe(1);
    expect(sender).not.toHaveBeenCalled();

    const critical = setup([quiet], { kind: "admin.login_failed", level: "critical", permission: "users.view" });
    await critical.service.dispatchPending(10, now);
    expect(critical.sender).toHaveBeenCalledTimes(1);
  });

  it("removes devices that unsubscribed and retries transient failures", async () => {
    const { prisma, service, sender } = setup([device("d1", admin())], {});
    sender.mockRejectedValueOnce(Object.assign(new Error("gone"), { statusCode: 410 }));
    expect((await service.dispatchPending(10, now)).sent).toBe(1);
    expect(prisma.pushSubscription.delete).toHaveBeenCalledWith({ where: { id: "d1" } });

    const flaky = setup([device("d1", admin())], {});
    flaky.sender.mockRejectedValueOnce(Object.assign(new Error("boom"), { statusCode: 500 }));
    expect((await flaky.service.dispatchPending(10, now)).retried).toBe(1);
  });

  // RIV-REV-048
  it("a partial failure is retried for the failed device only; the device that already received it is never sent again", async () => {
    const { prisma, service, sender } = setup([device("d1", admin()), device("d2", admin())], {});
    sender.mockImplementation(async (sub: { endpoint: string }) => {
      if (sub.endpoint.includes("d2") && sender.mock.calls.length <= 2)
        throw Object.assign(new Error("boom"), { statusCode: 500 });
      return {};
    });
    const first = await service.dispatchPending(10, now);
    expect(first.retried).toBe(1);
    expect(prisma.adminNotification.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ pushStatus: "retry" }) }),
    );
    expect(prisma.pushDelivery.rows.get("n1|d1").status).toBe("sent");
    expect(prisma.pushDelivery.rows.get("n1|d2").status).toBe("retry");
    sender.mockClear();
    sender.mockResolvedValue({});
    const second = await service.dispatchPending(10, new Date(now.getTime() + 10 * 60_000));
    expect(second.sent).toBe(1);
    expect(sender).toHaveBeenCalledTimes(1); // d2 only
    expect(sender.mock.calls[0][0].endpoint).toContain("d2");
    expect(prisma.pushDelivery.rows.get("n1|d2").status).toBe("sent");
  });

  it("a device that keeps failing is marked failed on the last attempt, and the notification is not silently 'sent' when nobody got it", async () => {
    const { prisma, service, sender } = setup([device("d1", admin())], { pushAttempts: 5 });
    sender.mockRejectedValue(Object.assign(new Error("boom"), { statusCode: 500 }));
    const s = await service.dispatchPending(10, now);
    expect(s.failed).toBe(1);
    expect(prisma.pushDelivery.rows.get("n1|d1").status).toBe("failed");
  });

  it("does nothing but collect when push is not configured", async () => {
    delete process.env.WEB_PUSH_PUBLIC_KEY;
    const prev = process.env.TWO_FACTOR_ENCRYPTION_KEY;
    delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    const { service, sender } = setup([device("d1", admin())], {});
    expect((await service.dispatchPending(10, now)).enabled).toBe(false);
    expect(sender).not.toHaveBeenCalled();
    if (prev !== undefined) process.env.TWO_FACTOR_ENCRYPTION_KEY = prev;
  });

  it("creates each notification once", async () => {
    const { prisma, service } = setup([], {});
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "e1", type: "order.created", payload: { type: "order.created", data: { order: { order_id: "o1" } } } },
    ]);
    expect(await service.collect(now)).toBe(1);
    expect(prisma.adminNotification.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true, data: [expect.objectContaining({ sourceKey: "evt:e1" })] }),
    );
  });
});

describe("PushService reminders, alerts and inbox", () => {
  const now = new Date("2026-11-05T10:00:00Z");

  function prismaMock() {
    return {
      adminNotification: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: "a",
            kind: "order.created",
            level: "info",
            title: "t",
            body: "",
            url: null,
            createdAt: new Date("2026-11-05T09:00:00Z"),
          },
          {
            id: "b",
            kind: "order.created",
            level: "info",
            title: "t",
            body: "",
            url: null,
            createdAt: new Date("2026-11-05T07:00:00Z"),
          },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
      alertSettings: { findUnique: jest.fn().mockResolvedValue({ pendingReminderMinutes: 15 }) },
      order: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "o1",
            orderNumber: "RIV-9",
            totalAmount: "450.00",
            customerName: "Mona",
            createdAt: new Date("2026-11-05T09:20:00Z"),
          },
        ]),
      },
      adminInboxState: {
        findUnique: jest.fn().mockResolvedValue({ lastReadAt: new Date("2026-11-05T08:00:00Z") }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    } as any;
  }

  it("reminds once about unconfirmed cash orders", async () => {
    const prisma = prismaMock();
    const service = new PushService(prisma);
    expect(await service.checkReminders(now)).toBe(1);
    const where = prisma.order.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ status: "PENDING", paymentMethod: "COD" });
    const row = prisma.adminNotification.createMany.mock.calls[0][0].data[0];
    expect(row).toMatchObject({ sourceKey: "remind:o1", kind: "order.reminder", url: "/dashboard/orders/o1" });
    expect(row.title).toContain("40");
    expect(row.body).toContain("RIV-9");
  });

  it("does not remind when switched off", async () => {
    const prisma = prismaMock();
    prisma.alertSettings.findUnique.mockResolvedValue({ pendingReminderMinutes: 0 });
    expect(await new PushService(prisma).checkReminders(now)).toBe(0);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it("turns n8n alerts into notifications with a stable key", async () => {
    const prisma = prismaMock();
    const service = new PushService(prisma);
    await service.raiseAlert({ level: "RED", code: "SITE_DOWN", detail: "HTTP 502", dedupeKey: "site-down-1" });
    const row = prisma.adminNotification.createMany.mock.calls[0][0].data[0];
    expect(row).toMatchObject({
      sourceKey: "alert:site-down-1",
      kind: "system.alert_critical",
      level: "critical",
      permission: "settings.view",
    });
    expect(row.title).toContain("SITE_DOWN");
  });

  it("filters the inbox by permission and marks unread items", async () => {
    const prisma = prismaMock();
    const service = new PushService(prisma);
    const result = await service.inbox({ id: "u1", roleName: "support", permissions: ["orders.view"] });
    expect(prisma.adminNotification.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ permission: null }, { permission: { in: ["orders.view"] } }],
    });
    expect(result.items.map((i: any) => i.unread)).toEqual([true, false]);
    expect(result.unread).toBe(1);

    await service.inbox({ id: "u2", roleName: "full_admin" });
    expect(prisma.adminNotification.findMany.mock.calls[1][0].where).toEqual({});
  });
});

describe("repeat customers", () => {
  it("marks a new order from a returning phone number", async () => {
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          id: "e9",
          type: "order.created",
          payload: {
            type: "order.created",
            data: { order: { order_id: "o9", order_number: "RIV-9", phone: "+201012345678" } },
          },
        },
      ]),
      adminNotification: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      order: { count: jest.fn().mockResolvedValue(2) },
    };
    const service = new PushService(prisma);
    await service.collect(new Date("2026-11-05T10:00:00Z"));
    expect(prisma.order.count.mock.calls[0][0].where).toMatchObject({
      id: { not: "o9" },
      shippingPhone: { contains: "1012345678" },
    });
    expect(prisma.adminNotification.createMany.mock.calls[0][0].data[0].body).toContain("رقم 3");
  });
});

describe("VAPID subject", () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
  });

  it("uses the first origin when FRONTEND_URL lists several", () => {
    delete process.env.WEB_PUSH_SUBJECT;
    process.env.FRONTEND_URL = "https://riveeg.com/, https://www.riveeg.com";
    expect(new PushService({} as any).subject()).toBe("https://riveeg.com");
  });

  it("prefers WEB_PUSH_SUBJECT and falls back to a safe default", () => {
    process.env.WEB_PUSH_SUBJECT = "mailto:owner@example.com";
    expect(new PushService({} as any).subject()).toBe("mailto:owner@example.com");
    delete process.env.WEB_PUSH_SUBJECT;
    process.env.FRONTEND_URL = "http://localhost:3000";
    expect(new PushService({} as any).subject()).toBe("https://riveeg.com");
  });
});
