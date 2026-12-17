import { BadRequestException } from "@nestjs/common";
import { PaymentController } from "./payment.controller";

function build() {
  const paymentService = { handleWebhook: jest.fn().mockResolvedValue({ received: true }) };
  const paymobService = {
    createCheckoutSession: jest.fn().mockResolvedValue({ url: "u" }),
    handleWebhook: jest.fn().mockResolvedValue({ ok: true }),
    refundTransaction: jest.fn().mockResolvedValue({ refunded: true }),
    reconcilePayments: jest.fn().mockResolvedValue({ checked: 0 }),
  };
  return {
    controller: new PaymentController(paymentService as never, paymobService as never),
    paymentService,
    paymobService,
  };
}

describe("PaymentController.createCheckoutSession", () => {
  it("forwards the logged-in user and the guest access token", async () => {
    const { controller, paymobService } = build();
    await controller.createCheckoutSession(
      { orderId: "o1" } as never,
      { user: { userId: "u1", role: "CUSTOMER" }, headers: { "x-order-access-token": "tok" } } as never,
    );
    expect(paymobService.createCheckoutSession).toHaveBeenCalledWith("o1", {
      userId: "u1",
      role: "CUSTOMER",
      guestAccessToken: "tok",
    });
  });

  it("works for guests with no user and ignores non-string / repeated header values", async () => {
    const { controller, paymobService } = build();
    await controller.createCheckoutSession(
      { orderId: "o1" } as never,
      { headers: { "x-order-access-token": ["a", "b"] } } as never,
    );
    expect(paymobService.createCheckoutSession).toHaveBeenCalledWith("o1", {
      userId: undefined,
      role: undefined,
      guestAccessToken: undefined,
    });
    await controller.createCheckoutSession({ orderId: "o1" } as never, {} as never);
    expect(paymobService.createCheckoutSession).toHaveBeenCalledTimes(2);
  });
});

describe("PaymentController Paymob webhook", () => {
  it("prefers the query hmac over headers", async () => {
    const { controller, paymobService } = build();
    await controller.handlePaymobWebhook({ body: { a: 1 }, headers: { "x-paymob-hmac": "hdr" } } as never, "qry");
    expect(paymobService.handleWebhook).toHaveBeenCalledWith({ a: 1 }, "qry");
  });
  it("falls back to x-paymob-hmac, then hmac header, then undefined", async () => {
    const { controller, paymobService } = build();
    await controller.handlePaymobWebhook({ body: {}, headers: { "x-paymob-hmac": "h1", hmac: "h2" } } as never);
    await controller.handlePaymobWebhook({ body: {}, headers: { hmac: "h2" } } as never);
    await controller.handlePaymobWebhook({ body: {}, headers: {} } as never);
    expect(paymobService.handleWebhook.mock.calls.map((c) => c[1])).toEqual(["h1", "h2", undefined]);
  });
});

describe.each(["handleWebhook", "handleStripeWebhook"] as const)("PaymentController.%s (Stripe)", (method) => {
  it("passes a raw Buffer body untouched (signature is computed over the exact bytes)", async () => {
    const { controller, paymentService } = build();
    const raw = Buffer.from('{"a": 1}');
    await controller[method]({ body: raw, headers: { "stripe-signature": "sig" } } as never);
    expect(paymentService.handleWebhook).toHaveBeenCalledWith(raw, "sig");
  });
  it("accepts a string body and an empty body", async () => {
    const { controller, paymentService } = build();
    await controller[method]({ body: "text", headers: {} } as never);
    await controller[method]({ body: undefined, headers: {} } as never);
    expect(paymentService.handleWebhook.mock.calls[0][0].toString()).toBe("text");
    expect(paymentService.handleWebhook.mock.calls[1][0].toString()).toBe("{}");
    expect(paymentService.handleWebhook.mock.calls[0][1]).toBeUndefined();
  });
});

describe("PaymentController admin routes", () => {
  it("refund forwards order id and optional partial amount", async () => {
    const { controller, paymobService } = build();
    await controller.refundPayment({ orderId: "order-12345", amount: 50 } as never);
    expect(paymobService.refundTransaction).toHaveBeenCalledWith("order-12345", 50, {
      idempotencyKey: undefined,
      actorUserId: undefined,
    });
  });

  it("refund passes the Idempotency-Key header and the acting admin", async () => {
    const { controller, paymobService } = build();
    await controller.refundPayment({ orderId: "order-12345" } as never, "key-12345678", {
      user: { id: "admin-1" },
    } as never);
    expect(paymobService.refundTransaction).toHaveBeenCalledWith("order-12345", undefined, {
      idempotencyKey: "key-12345678",
      actorUserId: "admin-1",
    });
  });

  it("reconcile defaults to 30 days and audit=false", async () => {
    const { controller, paymobService } = build();
    await controller.reconcilePayments();
    expect(paymobService.reconcilePayments).toHaveBeenCalledWith(30, false, undefined);
  });

  it.each([
    ["true", true],
    ["1", true],
    ["false", false],
    ["yes", false],
    ["TRUE", false],
    ["", false],
  ])("audit=%j -> %s", async (audit, expected) => {
    const { controller, paymobService } = build();
    await controller.reconcilePayments("7", audit);
    expect(paymobService.reconcilePayments).toHaveBeenCalledWith(7, expected, undefined);
  });

  it.each(["0", "31", "-1", "1.5", "abc", "", "NaN", "Infinity"])("reconcile rejects days=%j", async (days) => {
    const { controller, paymobService } = build();
    await expect(controller.reconcilePayments(days)).rejects.toThrow(BadRequestException);
    expect(paymobService.reconcilePayments).not.toHaveBeenCalled();
  });

  it("reconcile accepts the 1 and 30 boundaries", async () => {
    const { controller, paymobService } = build();
    await controller.reconcilePayments("1");
    await controller.reconcilePayments("30");
    expect(paymobService.reconcilePayments.mock.calls.map((c) => c[0])).toEqual([1, 30]);
  });
});
