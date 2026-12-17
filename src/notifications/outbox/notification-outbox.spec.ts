/** Notification outbox (F-04 / N-6): state machine, fencing, window/template policy, provider classification. Mocks only: nothing is sent. */
import {
  NotificationOutboxService,
  OUTBOX_LEASE_MS,
  OUTBOX_MAX_ATTEMPTS,
  PAYMENT_VERIFIED_LATE,
  TEMPLATE_NAME_ENV,
  backoffMs,
  paymentVerifiedTemplate,
} from "./notification-outbox.service";
import { makeOutboxStoreFake } from "./notification-outbox.fake.testing";
import { WhatsAppService, type DeliveryOutcome } from "../whatsapp.service";

const ORDER = {
  orderNumber: "RV-77",
  shippingPhone: "+201012345678",
  customerName: "Sara",
  status: "PAID",
  paymentStatus: "PAID",
};

function make(over: { order?: any; inWindow?: boolean } = {}) {
  const store = makeOutboxStoreFake();
  const deliver = jest.fn<Promise<DeliveryOutcome>, [any]>(async () => ({ outcome: "sent", messageId: "wamid.1" }));
  const prisma: any = {
    order: { findUnique: jest.fn(async () => (over.order === null ? null : { ...ORDER, ...(over.order ?? {}) })) },
    whatsAppMessage: { findFirst: jest.fn(async () => (over.inWindow ? { id: "m" } : null)) },
    auditLog: { create: jest.fn(async () => ({})) },
    notificationOutbox: {
      findUnique: jest.fn(async ({ where }: any) => {
        const r = store.rows.get(where.id);
        return r ? { status: r.status, orderId: r.orderId } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const r = store.rows.get(where.id);
        if (!r || r.status !== where.status) return { count: 0 };
        Object.assign(r, {
          status: data.status,
          lastError: data.lastError ?? r.lastError,
          attempts: data.attempts ?? r.attempts,
        });
        return { count: 1 };
      }),
    },
  };
  const service = new NotificationOutboxService(prisma, { deliver } as unknown as WhatsAppService, store);
  return { store, deliver, prisma, service };
}
const env = (name?: string) => {
  if (name) process.env[TEMPLATE_NAME_ENV] = name;
  else delete process.env[TEMPLATE_NAME_ENV];
};
afterEach(() => env());

describe("outbox: no silent loss, no automatic duplicate", () => {
  it("O-01 a queued row is sent once, with the verified-late wording inside the 24 h window, and only then is it SENT (with the provider id)", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    const s = await h.service.dispatchDue();
    expect(s).toMatchObject({ claimed: 1, sent: 1 });
    expect(row).toMatchObject({ status: "SENT", providerMessageId: "wamid.1", sentAs: "free_text", attempts: 1 });
    const req = h.deliver.mock.calls[0][0];
    expect(req.text).toContain("تم التحقق من دفع طلبك");
    expect(req.template).toBeUndefined();
    expect((await h.service.dispatchDue()).claimed).toBe(0); // never again
    expect(h.deliver).toHaveBeenCalledTimes(1);
  });

  it("O-02 server stops after the row was queued and before sending: the row is still PENDING and the next worker sends it (no loss)", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    expect(row.status).toBe("PENDING"); // the producer committed; nothing else happened
    await h.service.dispatchDue();
    expect(row.status).toBe("SENT");
  });

  it("O-03 server stops right AFTER the provider accepted and before SENT was stored: the lease expires to UNKNOWN and is NOT re-sent", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    const realComplete = h.store.complete.bind(h.store);
    h.store.complete = async () => {
      throw new Error("process killed");
    };
    const s1 = await h.service.dispatchDue();
    expect(s1).toMatchObject({ claimed: 1, sent: 0, lostLease: 1 });
    expect(row.status).toBe("SENDING");
    h.store.complete = realComplete;
    h.store.db.now += OUTBOX_LEASE_MS + 1;
    const s2 = await h.service.dispatchDue();
    expect(s2).toMatchObject({ expiredToUnknown: 1, claimed: 0 });
    expect(row).toMatchObject({ status: "UNKNOWN", lastError: "LEASE_EXPIRED" });
    expect(h.deliver).toHaveBeenCalledTimes(1); // the message was handed to the provider exactly once
  });

  it("O-04 two workers at the same time: each row is claimed by one of them, one send per row", async () => {
    const h = make({ inWindow: true });
    for (let i = 0; i < 6; i++) h.store.add(`o${i}`);
    const [a, b] = await Promise.all([h.service.dispatchDue(3), h.service.dispatchDue(3)]);
    expect(a.claimed + b.claimed).toBe(6);
    expect(h.deliver).toHaveBeenCalledTimes(6);
    expect(new Set([...h.store.rows.values()].map((r) => r.providerMessageId)).size).toBe(1); // (same mock id) every row SENT
    expect([...h.store.rows.values()].every((r) => r.status === "SENT" && r.attempts === 1)).toBe(true);
  });

  it("O-05 queuing the same (order, type) again creates nothing: one row, one message", async () => {
    const h = make();
    h.store.add("o1");
    h.store.add("o1");
    h.store.add("o1", "another_type");
    expect([...h.store.rows.values()].filter((r) => r.type === PAYMENT_VERIFIED_LATE)).toHaveLength(1);
  });

  it("O-06 a worker whose lease already expired and whose row moved on cannot overwrite the newer state", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    h.deliver.mockImplementationOnce(async () => {
      h.store.db.now += OUTBOX_LEASE_MS + 1; // the send was slow: the lease ran out
      await h.store.expireStuck(); // another worker's pass moved the row to UNKNOWN
      return { outcome: "sent", messageId: "wamid.late" };
    });
    const s = await h.service.dispatchDue();
    expect(s).toMatchObject({ sent: 0, lostLease: 1 });
    expect(row.status).toBe("UNKNOWN"); // the late "SENT" did not overwrite it: a person decides
  });
});

describe("outbox: provider outcomes are states, never swallowed", () => {
  const cases: Array<[string, DeliveryOutcome, string, string]> = [
    ["timeout (ambiguous)", { outcome: "unknown", reason: "TIMEOUT" }, "UNKNOWN", "TIMEOUT"],
    ["2xx without a message id", { outcome: "unknown", reason: "NO_MESSAGE_ID" }, "UNKNOWN", "NO_MESSAGE_ID"],
    ["rate limit", { outcome: "retry", reason: "RATE_LIMITED", retryAfterMs: 5 * 60_000 }, "PENDING", "RATE_LIMITED"],
    ["provider 500", { outcome: "retry", reason: "PROVIDER_500" }, "PENDING", "PROVIDER_500"],
    ["rejected number", { outcome: "failed", reason: "REJECTED_131026" }, "FAILED", "REJECTED_131026"],
    ["invalid token", { outcome: "failed", reason: "TOKEN_INVALID" }, "FAILED", "TOKEN_INVALID"],
  ];
  it.each(cases)("O-07 %s", async (_n, outcome, status, code) => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    h.deliver.mockResolvedValueOnce(outcome);
    await h.service.dispatchDue();
    expect(row.status).toBe(status);
    expect(row.lastError).toBe(code);
    expect(row.providerMessageId).toBeNull(); // never "sent" without provider evidence
    if (status === "PENDING") expect(row.nextAttemptAt).toBeGreaterThan(h.store.db.now);
  });

  it("O-08 a retry waits (exponential backoff, Retry-After honoured, capped) and is sent when due", async () => {
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(3)).toBe(240_000);
    expect(backoffMs(1, 10 * 60_000)).toBe(600_000);
    expect(backoffMs(20)).toBe(3_600_000);
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    h.deliver.mockResolvedValueOnce({ outcome: "retry", reason: "PROVIDER_503" });
    await h.service.dispatchDue();
    expect((await h.service.dispatchDue()).claimed).toBe(0); // not yet
    h.store.db.now += 61_000;
    expect(await h.service.dispatchDue()).toMatchObject({ sent: 1 });
    expect(row).toMatchObject({ status: "SENT", attempts: 2 });
  });

  it("O-09 retries are limited: after the last attempt the row is FAILED (RETRIES_EXHAUSTED), visible, not silently dropped", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    h.deliver.mockResolvedValue({ outcome: "retry", reason: "PROVIDER_500" });
    for (let i = 0; i < OUTBOX_MAX_ATTEMPTS; i++) {
      await h.service.dispatchDue();
      h.store.db.now += 3_600_001;
    }
    expect(row.status).toBe("FAILED");
    expect(row.lastError).toBe("RETRIES_EXHAUSTED:PROVIDER_500");
    expect(h.deliver).toHaveBeenCalledTimes(OUTBOX_MAX_ATTEMPTS);
  });

  it("O-10 a crash inside the attempt (our own error) is UNKNOWN, not retried blindly", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1");
    h.deliver.mockRejectedValueOnce(new Error("boom"));
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "UNKNOWN", lastError: "WORKER_ERROR" });
  });
});

describe("outbox: 24-hour window and templates", () => {
  it("W-01 outside the window a configured approved template is used, with the order number as its only parameter", async () => {
    env("payment_verified_ar");
    const h = make({ inWindow: false });
    const row = h.store.add("o1");
    await h.service.dispatchDue();
    expect(h.deliver.mock.calls[0][0]).toMatchObject({
      template: { name: "payment_verified_ar", language: "ar", bodyParams: ["RV-77"] },
    });
    expect(h.deliver.mock.calls[0][0].text).toBeUndefined();
    expect(row).toMatchObject({ status: "SENT", sentAs: "template" });
  });

  it("W-02 outside the window with NO template configured: FAILED (TEMPLATE_NOT_CONFIGURED), nothing is sent, never reported as sent", async () => {
    env();
    const h = make({ inWindow: false });
    const row = h.store.add("o1");
    const s = await h.service.dispatchDue();
    expect(s).toMatchObject({ failed: 1, sent: 0 });
    expect(row).toMatchObject({ status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" });
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it("W-03 template settings are validated (a malformed name or language is 'not configured', never passed to the provider)", () => {
    expect(
      paymentVerifiedTemplate({ [TEMPLATE_NAME_ENV]: "ok_name", WHATSAPP_TEMPLATE_LANGUAGE: "en_US" } as never),
    ).toEqual({ name: "ok_name", language: "en_US" });
    expect(paymentVerifiedTemplate({ [TEMPLATE_NAME_ENV]: "Bad Name!" } as never)).toBeNull();
    expect(
      paymentVerifiedTemplate({ [TEMPLATE_NAME_ENV]: "ok", WHATSAPP_TEMPLATE_LANGUAGE: "../x" } as never),
    ).toBeNull();
    expect(paymentVerifiedTemplate({} as never)).toBeNull();
  });
});

describe("outbox: the order decides whether the message may go out", () => {
  it.each([
    ["no order", { order: null }, "ORDER_MISSING"],
    ["no phone", { order: { shippingPhone: null } }, "NO_PHONE"],
    ["no longer paid (refunded meanwhile)", { order: { paymentStatus: "REFUNDED" } }, "ORDER_NOT_PAID_ANYMORE"],
  ])("D-01 %s: FAILED with a reason, nothing sent", async (_n, over, code) => {
    const h = make({ inWindow: true, ...(over as object) });
    const row = h.store.add("o1");
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "FAILED", lastError: code });
    expect(h.deliver).not.toHaveBeenCalled();
  });
});

describe("outbox: a person resolves what the worker must not decide", () => {
  it("R-01 UNKNOWN can be queued again only by confirming a duplicate is acceptable; FAILED can be queued after the cause was fixed", async () => {
    const h = make({ inWindow: true });
    const unknown = h.store.add("o1", PAYMENT_VERIFIED_LATE, { status: "UNKNOWN", lastError: "TIMEOUT" });
    await expect(h.service.requeue(unknown.id, { note: "check" })).rejects.toMatchObject({
      response: { code: "OUTBOX_DUPLICATE_RISK" },
    });
    await expect(
      h.service.requeue(unknown.id, { note: "check", acceptPossibleDuplicate: true }, "admin1"),
    ).resolves.toMatchObject({ status: "PENDING" });
    const failed = h.store.add("o2", PAYMENT_VERIFIED_LATE, { status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" });
    await expect(h.service.requeue(failed.id, { note: "template approved" })).resolves.toMatchObject({
      status: "PENDING",
    });
    const sent = h.store.add("o3", PAYMENT_VERIFIED_LATE, { status: "SENT" });
    await expect(h.service.requeue(sent.id, { note: "x" })).rejects.toMatchObject({
      response: { code: "OUTBOX_NOT_REQUEUEABLE" },
    });
  });

  it("R-02 marking delivered needs the WhatsApp message id as evidence, works only for UNKNOWN, and the row then carries that id", async () => {
    const h = make();
    h.prisma.notificationOutbox.updateMany = jest.fn(async ({ where, data }: any) => {
      const r = h.store.rows.get(where.id);
      if (!r || r.status !== where.status) return { count: 0 };
      Object.assign(r, { status: data.status, providerMessageId: data.providerMessageId, sentAs: data.sentAs });
      return { count: 1 };
    });
    const u = h.store.add("o1", PAYMENT_VERIFIED_LATE, { status: "UNKNOWN" });
    for (const bad of ["", "yes it arrived", "wamid.", "id-123"]) {
      await expect(h.service.markDelivered(u.id, { note: "n", providerMessageId: bad })).rejects.toMatchObject({
        response: { code: "OUTBOX_EVIDENCE_REQUIRED" },
      });
    }
    expect(u.status).toBe("UNKNOWN");
    await expect(
      h.service.markDelivered(
        u.id,
        { note: "seen in WhatsApp Manager", providerMessageId: "wamid.HBgMMjAxMDEyMzQ1Njc4FQIAERgS" },
        "admin1",
      ),
    ).resolves.toMatchObject({ status: "SENT" });
    expect(u).toMatchObject({
      status: "SENT",
      providerMessageId: "wamid.HBgMMjAxMDEyMzQ1Njc4FQIAERgS",
      sentAs: "confirmed_by_admin",
    });
    await expect(
      h.service.markDelivered(u.id, { note: "again", providerMessageId: "wamid.HBgMMjAxMDEyMzQ1Njc4FQIAERgS" }),
    ).rejects.toMatchObject({ response: { code: "OUTBOX_NOT_RESOLVABLE" } });
    const failed = h.store.add("o2", PAYMENT_VERIFIED_LATE, { status: "FAILED" });
    await expect(
      h.service.markDelivered(failed.id, { note: "x", providerMessageId: "wamid.HBgMMjAxMDEyMzQ1Njc4FQIAERgS" }),
    ).rejects.toMatchObject({ response: { code: "OUTBOX_NOT_RESOLVABLE" } });
    await expect(h.service.requeue("missing", { note: "x" })).rejects.toThrow("Notification not found");
  });

  it("R-03 every admin action is journaled BEFORE it takes effect (actor, from-state, note; never a phone or the text), and no journal = no action", async () => {
    const h = make();
    const u = h.store.add("o1", PAYMENT_VERIFIED_LATE, { status: "UNKNOWN" });
    await h.service.requeue(u.id, { note: "customer says nothing arrived", acceptPossibleDuplicate: true }, "admin7");
    const entry = h.prisma.auditLog.create.mock.calls[0][0].data;
    expect(entry).toMatchObject({
      action: "notification.outbox_requeued",
      entityType: "NotificationOutbox",
      entityId: u.id,
      userId: "admin7",
    });
    expect(entry.changes).toMatchObject({ from: "UNKNOWN", acceptPossibleDuplicate: true });
    expect(JSON.stringify(entry)).not.toMatch(/2010|\+20/);
    const f = h.store.add("o2", PAYMENT_VERIFIED_LATE, { status: "FAILED" });
    h.prisma.auditLog.create.mockRejectedValueOnce(new Error("audit down"));
    await expect(h.service.requeue(f.id, { note: "x" })).rejects.toThrow("audit down");
    expect(f.status).toBe("FAILED"); // unchanged
  });
});

describe("WhatsAppService.deliver: classification of what the provider / network did (fetch mocked)", () => {
  const svc = () => {
    process.env.WHATSAPP_ACCESS_TOKEN = "test-token-not-real";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "1234567890";
    const prisma: any = { whatsAppMessage: { create: jest.fn(async () => ({})) } };
    return { service: new WhatsAppService(prisma), prisma };
  };
  const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    }) as unknown as Response;
  const real = global.fetch;
  afterEach(() => {
    global.fetch = real;
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  });
  const send = (s: ReturnType<typeof svc>, extra: object = {}) =>
    s.service.deliver({ to: "+201012345678", messageType: "order_update", text: "hello", ...extra });

  it("X-01 2xx with a message id is the only 'sent' (and the inbox copy failing never turns it into a retry)", async () => {
    const s = svc();
    global.fetch = jest.fn(async () => res(200, { messages: [{ id: "wamid.9" }] })) as never;
    expect(await send(s)).toEqual({ outcome: "sent", messageId: "wamid.9" });
    s.prisma.whatsAppMessage.create.mockRejectedValueOnce(new Error("unique"));
    expect(await send(s)).toEqual({ outcome: "sent", messageId: "wamid.9" });
  });

  it("X-02 2xx WITHOUT an id is UNKNOWN (never sent)", async () => {
    const s = svc();
    global.fetch = jest.fn(async () => res(200, {})) as never;
    expect(await send(s)).toEqual({ outcome: "unknown", reason: "NO_MESSAGE_ID" });
  });

  it("X-03 timeout and a cut connection are UNKNOWN; a connection that was never made is a safe retry", async () => {
    const s = svc();
    global.fetch = jest.fn(async () => {
      throw Object.assign(new Error("t"), { name: "TimeoutError" });
    }) as never;
    expect(await send(s)).toEqual({ outcome: "unknown", reason: "TIMEOUT" });
    global.fetch = jest.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }) as never;
    expect(await send(s)).toEqual({ outcome: "unknown", reason: "NETWORK_AMBIGUOUS" });
    global.fetch = jest.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as never;
    expect(await send(s)).toEqual({ outcome: "retry", reason: "NETWORK_ECONNREFUSED" });
  });

  it("X-04 429 / rate-limit codes retry (Retry-After honoured and capped), 5xx retries, auth and window errors fail, other 4xx fail with the code", async () => {
    const s = svc();
    global.fetch = jest.fn(async () => res(429, {}, { "retry-after": "120" })) as never;
    expect(await send(s)).toEqual({ outcome: "retry", reason: "RATE_LIMITED", retryAfterMs: 120_000 });
    global.fetch = jest.fn(async () => res(400, { error: { code: 130429 } })) as never;
    expect(await send(s)).toMatchObject({ outcome: "retry", reason: "RATE_LIMITED" });
    global.fetch = jest.fn(async () => res(503)) as never;
    expect(await send(s)).toEqual({ outcome: "retry", reason: "PROVIDER_503" });
    global.fetch = jest.fn(async () => res(401, { error: { code: 190 } })) as never;
    expect(await send(s)).toEqual({ outcome: "failed", reason: "TOKEN_INVALID" });
    global.fetch = jest.fn(async () => res(400, { error: { code: 131047 } })) as never;
    expect(await send(s)).toEqual({ outcome: "failed", reason: "WINDOW_EXPIRED" });
    global.fetch = jest.fn(async () => res(400, { error: { code: 131026 } })) as never;
    expect(await send(s)).toEqual({ outcome: "failed", reason: "REJECTED_131026" });
  });

  it("X-05 no credentials: a retry reason (never a success); a malformed recipient: failed, and no request is made for it", async () => {
    const s = svc();
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    global.fetch = jest.fn() as never;
    expect(await send(s)).toEqual({ outcome: "retry", reason: "NOT_CONFIGURED" });
    process.env.WHATSAPP_ACCESS_TOKEN = "t";
    expect(await send(s, { to: "not a phone" })).toEqual({ outcome: "failed", reason: "INVALID_RECIPIENT" });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("X-06 every request carries a hard timeout signal, and a template request has the Cloud API shape", async () => {
    const s = svc();
    const f = jest.fn(async () => res(200, { messages: [{ id: "wamid.t" }] }));
    global.fetch = f as never;
    await send(s, { text: undefined, template: { name: "payment_verified_ar", language: "ar", bodyParams: ["RV-1"] } });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("https://graph.facebook.com/v21.0/1234567890/messages");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      type: "template",
      to: "201012345678",
      template: {
        name: "payment_verified_ar",
        language: { code: "ar" },
        components: [{ type: "body", parameters: [{ type: "text", text: "RV-1" }] }],
      },
    });
  });
});
