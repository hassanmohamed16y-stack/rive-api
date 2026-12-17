/** RIV-REV-062 / 073: order confirmations through the outbox (stable keys, window/template policy, retries, dead letter). Mocks only. */
import { EmailProviderError } from "../../email/email.service";
import {
  NotificationOutboxService,
  ORDER_CREATED,
  ORDER_CREATED_EMAIL,
  ORDER_CREATED_TEMPLATE_ENV,
  OUTBOX_MAX_ATTEMPTS,
} from "./notification-outbox.service";
import { makeOutboxStoreFake } from "./notification-outbox.fake.testing";
import type { DeliveryOutcome } from "../whatsapp.service";

const ORDER = {
  orderNumber: "RV-9",
  shippingPhone: "+201012345678",
  customerName: "Sara",
  customerEmail: "s@example.com",
  totalAmount: { toString: () => "250.00" },
  paymentMethod: "COD",
  status: "PENDING",
};

function make(over: { order?: any; inWindow?: boolean; email?: jest.Mock; emailConfigured?: boolean } = {}) {
  const store = makeOutboxStoreFake();
  const deliver = jest.fn<Promise<DeliveryOutcome>, [any]>(async () => ({
    outcome: "sent",
    messageId: "wamid.OK12345678",
  }));
  const sendEmail = over.email ?? jest.fn(async () => undefined);
  const prisma: any = {
    order: { findUnique: jest.fn(async () => (over.order === null ? null : { ...ORDER, ...(over.order ?? {}) })) },
    whatsAppMessage: { findFirst: jest.fn(async () => (over.inWindow ? { id: "m" } : null)) },
  };
  const emailService: any = { sendEmail, isConfigured: () => over.emailConfigured ?? true };
  const templates: any = { renderTemplate: jest.fn(async () => null) };
  const service = new NotificationOutboxService(prisma, { deliver } as any, store, undefined, emailService, templates);
  return { store, deliver, sendEmail, service };
}
afterEach(() => delete process.env[ORDER_CREATED_TEMPLATE_ENV]);

describe("order-created outbox: enqueue", () => {
  it("writes one row per channel with the unique (order,type) key, skipping duplicates", async () => {
    const createMany = jest.fn(async () => ({ count: 1 }));
    await NotificationOutboxService.enqueueOrderCreatedInTx({ notificationOutbox: { createMany } } as any, {
      id: "o1",
      shippingPhone: "+20101",
      customerEmail: "a@b.co",
    });
    const data = createMany.mock.calls.flatMap((c: any[]) => c[0].data);
    expect(data).toEqual([
      { orderId: "o1", type: ORDER_CREATED, channel: "whatsapp" },
      { orderId: "o1", type: ORDER_CREATED_EMAIL, channel: "email" },
    ]);
    expect(createMany.mock.calls.every((c: any[]) => c[0].skipDuplicates === true)).toBe(true);
  });

  it("no phone / no e-mail enqueues nothing for that channel", async () => {
    const createMany = jest.fn(async () => ({ count: 0 }));
    await NotificationOutboxService.enqueueOrderCreatedInTx({ notificationOutbox: { createMany } } as any, {
      id: "o1",
      shippingPhone: null,
      customerEmail: null,
    });
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("order-created WhatsApp", () => {
  it("inside the 24h window: free text, SENT with the provider id, never sent twice", async () => {
    const h = make({ inWindow: true });
    const row = h.store.add("o1", ORDER_CREATED);
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "SENT", sentAs: "free_text", providerMessageId: "wamid.OK12345678" });
    await h.service.dispatchDue();
    expect(h.deliver).toHaveBeenCalledTimes(1);
    expect(h.deliver.mock.calls[0][0].text).toContain("RV-9");
  });

  it("outside the window with no approved template: FAILED (visible), not silently 'sent'", async () => {
    const h = make({ inWindow: false });
    const row = h.store.add("o1", ORDER_CREATED);
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "FAILED", lastError: "TEMPLATE_NOT_CONFIGURED" });
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it("outside the window with a template: sent as a template", async () => {
    process.env[ORDER_CREATED_TEMPLATE_ENV] = "order_received";
    const h = make({ inWindow: false });
    const row = h.store.add("o1", ORDER_CREATED);
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "SENT", sentAs: "template" });
    expect(h.deliver.mock.calls[0][0].template).toMatchObject({ name: "order_received", bodyParams: ["RV-9"] });
  });

  it("a cancelled order is never confirmed", async () => {
    const h = make({ inWindow: true, order: { status: "CANCELLED" } });
    const row = h.store.add("o1", ORDER_CREATED);
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "FAILED", lastError: "ORDER_CANCELLED" });
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it("provider 'retry' backs off and goes to the dead letter (FAILED) after the attempt limit; ambiguous outcome is UNKNOWN", async () => {
    const h = make({ inWindow: true });
    h.deliver.mockResolvedValue({ outcome: "retry", reason: "HTTP_503" } as DeliveryOutcome);
    const row = h.store.add("o1", ORDER_CREATED);
    await h.service.dispatchDue();
    expect(row.status).toBe("PENDING");
    for (let i = 1; i < OUTBOX_MAX_ATTEMPTS; i++) {
      h.store.db.now += 3_700_000;
      await h.service.dispatchDue();
    }
    expect(row.status).toBe("FAILED");
    expect(row.lastError).toMatch(/^RETRIES_EXHAUSTED/);

    const h2 = make({ inWindow: true });
    h2.deliver.mockResolvedValue({ outcome: "unknown", reason: "TIMEOUT" } as DeliveryOutcome);
    const r2 = h2.store.add("o2", ORDER_CREATED);
    await h2.service.dispatchDue();
    expect(r2.status).toBe("UNKNOWN");
    await h2.service.dispatchDue();
    expect(h2.deliver).toHaveBeenCalledTimes(1); // never re-sent automatically
  });
});

describe("order-created e-mail", () => {
  it("is sent with a stable idempotency key and marked SENT", async () => {
    const h = make();
    const row = h.store.add("o1", ORDER_CREATED_EMAIL, {});
    await h.service.dispatchDue();
    expect(row.status).toBe("SENT");
    expect(h.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "s@example.com", idempotencyKey: "order-created-email:o1" }),
    );
  });

  it("a network error / timeout retries with the SAME key (provider de-duplicates), a 4xx is a dead letter", async () => {
    const email = jest.fn().mockRejectedValueOnce(new Error("aborted")).mockResolvedValue(undefined);
    const h = make({ email });
    const row = h.store.add("o1", ORDER_CREATED_EMAIL);
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "PENDING", lastError: "EMAIL_NETWORK" });
    h.store.db.now += 3_700_000;
    await h.service.dispatchDue();
    expect(row.status).toBe("SENT");
    const keys = email.mock.calls.map((c: any[]) => c[0].idempotencyKey);
    expect(new Set(keys).size).toBe(1);

    const h2 = make({ email: jest.fn().mockRejectedValue(new EmailProviderError(422)) });
    const r2 = h2.store.add("o2", ORDER_CREATED_EMAIL);
    await h2.service.dispatchDue();
    expect(r2).toMatchObject({ status: "FAILED", lastError: "HTTP_422" });
  });

  it("no provider configured: FAILED visibly instead of pretending", async () => {
    const h = make({ emailConfigured: false });
    const row = h.store.add("o1", ORDER_CREATED_EMAIL);
    await h.service.dispatchDue();
    expect(row).toMatchObject({ status: "FAILED", lastError: "EMAIL_NOT_CONFIGURED" });
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});
