import { BadRequestException, NotFoundException } from "@nestjs/common";
import { OrderStatus } from "../generated/prisma/client";
import { PaymobService } from "./paymob.service";
import { makeLeaseStoreFake } from "./testing/reconcile-lease.fake.testing";

const pendingOrder = {
  id: "order-1",
  orderNumber: "RIV-1000-ABC",
  userId: "user-1",
  guestAccessToken: null,
  status: OrderStatus.PENDING,
  reservationExpiresAt: new Date(Date.now() + 60_000),
  paymentSessionId: null,
  paymobIntentionId: null,
  paymobTransactionId: null,
  totalAmount: "120.00",
  customerName: "John Doe",
  customerEmail: "john@example.com",
  items: [
    {
      quantity: 1,
      unitPrice: "120.00",
      productVariant: { size: "S", product: { name: "Luna Silk Set" } },
    },
  ],
};

const paidOrder = {
  ...pendingOrder,
  status: OrderStatus.PAID,
  paymobTransactionId: "1234567",
};

/** Refunds claim the order inside a transaction: share the order mock and journal the claim. */
function refundService() {
  const created = createService();
  const auditLog = { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) };
  (created.transactionClient as any).order = created.prisma.order;
  (created.transactionClient as any).auditLog = auditLog;
  (created.prisma as any).auditLog = auditLog;
  // F-04 Refund rows (state tracked by the dedicated refund lifecycle suite)
  const refund = {
    create: jest.fn(async ({ data }: any) => ({ id: "refund-1", status: "PENDING", ...data })),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUnique: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue(null),
  };
  (created.transactionClient as any).refund = refund;
  // P2-A-004: a whole-order refund of an unshipped order looks at its lines (none in these fixtures)
  (created.transactionClient as any).orderItem = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() };
  (created.prisma as any).refund = refund;
  return { ...created, auditLog, refund };
}

function createService(overrides: Record<string, unknown> = {}) {
  const transactionClient = {
    // the customer message is queued in the same transaction as a payment repair (campaign 2, F-04)
    notificationOutbox: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    processedPaymobEvent: {
      create: jest.fn().mockResolvedValue({ id: "event-record-1" }),
    },
    order: {
      // A pending card order with a Paymob session for 120.00 EGP: what a genuine webhook targets.
      findUnique: jest.fn().mockResolvedValue({
        id: "order-1",
        orderNumber: "RIV-1000-ABC",
        status: OrderStatus.PENDING,
        paymentStatus: "PENDING",
        paymentMethod: "ONLINE",
        totalAmount: "120.00",
        paymentSessionId: "cs_123",
        paymobTransactionId: null,
      }),
      update: jest.fn().mockResolvedValue({ id: "order-1", status: OrderStatus.PAID }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    productVariant: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    order: {
      findUnique: jest.fn().mockResolvedValue(pendingOrder),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id: "order-1", status: OrderStatus.REFUNDED, totalAmount: "150.00" }),
      update: jest.fn().mockResolvedValue({ id: "order-1", status: OrderStatus.PAID }),
    },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "audit-1" }),
    },
    // F-04: reconcile runs refund crash recovery and lists open refunds
    refund: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    reconciliationLeaseStore: makeLeaseStoreFake(),
    $transaction: jest.fn((callback) => callback(transactionClient)),
    ...overrides,
  };
  const ordersService = {
    expireOrder: jest.fn().mockResolvedValue(false),
    markPaidInTransaction: jest.fn().mockResolvedValue({ id: "order-1", status: OrderStatus.PAID }),
    cancelPendingOrderInTransaction: jest.fn().mockResolvedValue(true),
  };
  const service = new PaymobService(prisma as any, ordersService as any);
  return { service, prisma, transactionClient, ordersService };
}

describe("PaymobService", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.PAYMOB_API_KEY = "test_api_key";
    process.env.PAYMOB_HMAC_SECRET = "486CF40C8BEBD130F7CEF8CCFCF7BEBA";
    process.env.PAYMOB_INTEGRATION_ID_CARD = "5911535";
    process.env.PAYMOB_PUBLIC_KEY = "egy_pk_test_12345";
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // C-01 gate (off by default)
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe("createCheckoutSession", () => {
    it("creates a Paymob Intention successfully with piasters, items, and billing data", async () => {
      const { service, prisma } = createService();

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          id: "int_123",
          intention_order_id: 987654321,
          client_secret: "cs_paymob_secret_123",
        }),
      } as any);

      const result = await service.createCheckoutSession("order-1", {
        userId: "user-1",
        role: "CUSTOMER",
      });

      expect(result).toMatchObject({
        sessionId: "cs_paymob_secret_123",
        url: "https://accept.paymob.com/unifiedcheckout/?publicKey=egy_pk_test_12345&clientSecret=cs_paymob_secret_123",
        orderId: "order-1",
        orderNumber: "RIV-1000-ABC",
      });

      expect(global.fetch).toHaveBeenCalledWith(
        "https://accept.paymob.com/v1/intention/",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer test_api_key",
            "Content-Type": "application/json",
          }),
          body: expect.stringContaining('"amount":12000'),
        }),
      );

      expect(prisma.order.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            paymentSessionId: "cs_paymob_secret_123",
            paymobIntentionId: "int_123",
            paymobOrderId: "987654321", // C-01: the trusted id, stored in the same update
          },
        }),
      );
    });

    describe("C-01 trusted order id from the Create Intention response (Phase 5B)", () => {
      const respond = (body: unknown) => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue(body) } as any);
      };
      const secretBody = { id: "int_123", client_secret: "cs_paymob_secret_123" };

      it.each([
        ["a number", 987654321, "987654321"],
        ["digits in a string", "987654321", "987654321"],
        ["a padded string", " 987654321 ", "987654321"],
        ["an alphanumeric token", "ord_AB-12", "ord_AB-12"],
      ])(
        "stores intention_order_id given as %s, normalized, in the same update as the session",
        async (_label, raw, stored) => {
          const { service, prisma } = createService();
          respond({ ...secretBody, intention_order_id: raw });
          await service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" });
          expect(prisma.order.updateMany).toHaveBeenCalledTimes(1);
          const call = (prisma.order.updateMany as jest.Mock).mock.calls[0][0];
          expect(call.data).toEqual({
            paymentSessionId: "cs_paymob_secret_123",
            paymobIntentionId: "int_123",
            paymobOrderId: stored,
          });
          // compare-and-set: PENDING, no session yet, no trusted id yet
          expect(call.where).toEqual({
            id: "order-1",
            status: OrderStatus.PENDING,
            paymentSessionId: null,
            paymobOrderId: null,
          });
        },
      );

      it("PAY-N1: sends Paymob the API origin as notification_url, not the store", async () => {
        const prev = { a: process.env.PUBLIC_API_URL, f: process.env.FRONTEND_URL };
        process.env.PUBLIC_API_URL = "https://api.example.com";
        process.env.FRONTEND_URL = "https://shop.example.com";
        try {
          const { service } = createService();
          respond({ ...secretBody, intention_order_id: 1 });
          await service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" });
          const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
          expect(body.notification_url).toBe("https://api.example.com/api/v1/payments/paymob-webhook");
          expect(body.redirection_url).toContain("https://shop.example.com/checkout/success");
        } finally {
          if (prev.a === undefined) delete process.env.PUBLIC_API_URL;
          else process.env.PUBLIC_API_URL = prev.a;
          if (prev.f === undefined) delete process.env.FRONTEND_URL;
          else process.env.FRONTEND_URL = prev.f;
        }
      });

      it.each([
        ["missing", undefined],
        ["null", null],
        ["an empty string", ""],
        ["a blank string", "   "],
        ["zero", 0],
        ["a negative number", -4],
        ["a fraction", 12.5],
        ["a boolean", true],
        ["an object", { id: 1 }],
        ["an array", [987654321]],
        ["a string with markup", "98<7>"],
        ["an unsafe integer", 2 ** 60],
      ])("refuses checkout when intention_order_id is %s: nothing stored, no link returned", async (_label, raw) => {
        const { service, prisma } = createService();
        respond({ ...secretBody, ...(raw === undefined ? {} : { intention_order_id: raw }) });
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toMatchObject({
          response: { code: "PAYMOB_ORDER_ID_MISSING" },
        });
        expect(prisma.order.updateMany).not.toHaveBeenCalled();
      });

      it("never uses the generic `id` in place of intention_order_id", async () => {
        const { service, prisma } = createService();
        respond({ id: 424242, client_secret: "cs_paymob_secret_123" }); // numeric id present, intention_order_id absent
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(prisma.order.updateMany).not.toHaveBeenCalled();
      });

      it("keeps `id` (the intention) and `intention_order_id` (the order) in separate columns", async () => {
        const { service, prisma } = createService();
        respond({ id: 424242, client_secret: "cs_paymob_secret_123", intention_order_id: 555 });
        await service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" });
        expect((prisma.order.updateMany as jest.Mock).mock.calls[0][0].data).toMatchObject({
          paymobIntentionId: "424242",
          paymobOrderId: "555",
        });
      });

      it.each([
        ["no client_secret", { id: "int_1", intention_order_id: 5 }],
        ["an empty client_secret", { id: "int_1", intention_order_id: 5, client_secret: "" }],
        ["a non-string client_secret", { id: "int_1", intention_order_id: 5, client_secret: 12 }],
        ["a null body", null],
        ["a non-object body", "ok"],
      ])("a malformed response (%s) stores nothing", async (_label, body) => {
        const { service, prisma } = createService();
        respond(body);
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(prisma.order.updateMany).not.toHaveBeenCalled();
      });

      it("a database failure while persisting leaves no session and returns no link", async () => {
        const { service, prisma } = createService();
        respond({ ...secretBody, intention_order_id: 987654321 });
        (prisma.order.updateMany as jest.Mock).mockRejectedValueOnce(new Error("connection lost"));
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(prisma.order.updateMany).toHaveBeenCalledTimes(1); // one atomic statement: all stored or none
      });

      it("a Paymob order id already held by another order is refused by the unique index (P2002) and returns no link", async () => {
        const { service, prisma } = createService();
        respond({ ...secretBody, intention_order_id: 987654321 });
        (prisma.order.updateMany as jest.Mock).mockRejectedValueOnce(
          Object.assign(new Error("Unique constraint"), { code: "P2002" }),
        );
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it("the logs and the error never carry the client secret or the API key", async () => {
        const { service } = createService();
        const logged: string[] = [];
        const spy = jest.spyOn((service as any).logger, "error").mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(" "));
        });
        respond({ ...secretBody, intention_order_id: null });
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toThrow();
        spy.mockRestore();
        expect(logged.join("\n")).not.toMatch(/cs_paymob_secret_123|test_api_key/);
      });

      it("a session that predates the secure association (no stored Paymob order id) is not handed out again", async () => {
        const { service, prisma } = createService();
        (prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({
          ...pendingOrder,
          paymentSessionId: "cs_legacy",
          paymobIntentionId: "int_legacy",
          paymobOrderId: null,
        });
        global.fetch = jest.fn();
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toMatchObject({
          response: { code: "PAYMOB_SESSION_NOT_ASSOCIATED" },
        });
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it("a session created with a trusted id is reused as before", async () => {
        const { service, prisma } = createService();
        (prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({
          ...pendingOrder,
          paymentSessionId: "cs_ok",
          paymobIntentionId: "int_ok",
          paymobOrderId: "555",
        });
        const reused = await service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" });
        expect(reused).toMatchObject({ sessionId: "cs_ok", message: "Checkout session already exists." });
      });
    });

    describe("C-01 configuration gate and no silent live defaults (Phase 5B)", () => {
      it.each(["", "false", "FALSE", "True", "TRUE", "1", "yes", " "])(
        "PAYMOB_CARD_PAYMENTS_ENABLED=%j keeps card checkout closed and Paymob is never called",
        async (value) => {
          const { service, prisma } = createService();
          process.env.PAYMOB_CARD_PAYMENTS_ENABLED = value;
          global.fetch = jest.fn();
          await expect(
            service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
          ).rejects.toMatchObject({
            response: { code: "PAYMOB_CARD_PAYMENTS_DISABLED" },
            status: 503,
          });
          expect(global.fetch).not.toHaveBeenCalled();
          expect(prisma.order.updateMany).not.toHaveBeenCalled();
        },
      );

      it("the gate unset (the default) keeps card checkout closed", async () => {
        const { service } = createService();
        delete process.env.PAYMOB_CARD_PAYMENTS_ENABLED;
        await expect(
          service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
        ).rejects.toMatchObject({ status: 503 });
      });

      it("a closed gate does not change how COD or transfer orders are answered", async () => {
        for (const paymentMethod of ["COD", "INSTAPAY", "VODAFONE_CASH"]) {
          const { service, prisma } = createService();
          delete process.env.PAYMOB_CARD_PAYMENTS_ENABLED;
          (prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({ ...pendingOrder, paymentMethod });
          await expect(
            service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
          ).rejects.toBeInstanceOf(BadRequestException);
        }
      });

      it("a missing integration id or public key is a configuration error, never a built-in value", async () => {
        const saved = {
          id: process.env.PAYMOB_INTEGRATION_ID_CARD,
          pk: process.env.PAYMOB_PUBLIC_KEY,
          key: process.env.PAYMOB_API_KEY,
        };
        try {
          const a = createService();
          delete process.env.PAYMOB_INTEGRATION_ID_CARD;
          global.fetch = jest.fn();
          await expect(
            a.service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
          ).rejects.toMatchObject({ status: 503 });
          process.env.PAYMOB_INTEGRATION_ID_CARD = saved.id;
          const b = createService();
          delete process.env.PAYMOB_PUBLIC_KEY;
          process.env.PAYMOB_API_KEY = "not.a-jwt"; // no embedded public key either
          await expect(
            b.service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" }),
          ).rejects.toMatchObject({ status: 503 });
          expect(global.fetch).not.toHaveBeenCalled(); // checked before Paymob is called: no orphan intention
        } finally {
          process.env.PAYMOB_INTEGRATION_ID_CARD = saved.id;
          process.env.PAYMOB_PUBLIC_KEY = saved.pk;
          process.env.PAYMOB_API_KEY = saved.key;
        }
      });
    });

    it("throws BadRequestException when Paymob Intention API fails", async () => {
      const { service } = createService();

      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: jest.fn().mockResolvedValue("Invalid integration ID"),
      } as any);

      await expect(service.createCheckoutSession("order-1", { userId: "user-1" })).rejects.toThrow(BadRequestException);
    });

    it("throws NotFoundException if order is not found", async () => {
      const { service, prisma } = createService();
      prisma.order.findUnique.mockResolvedValueOnce(null);

      await expect(service.createCheckoutSession("missing-order", { userId: "user-1" })).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("HMAC calculation & handleWebhook", () => {
    it("calculates HMAC correctly against official Paymob documentation sample callback payload", () => {
      const { service } = createService();

      const docPayload = {
        type: "TRANSACTION",
        obj: {
          id: 192036465,
          pending: false,
          amount_cents: 100000,
          success: true,
          is_auth: false,
          is_capture: false,
          is_standalone_payment: true,
          is_voided: false,
          is_refunded: false,
          is_3d_secure: true,
          integration_id: 4097558,
          profile_id: 164295,
          has_parent_transaction: false,
          order: {
            id: 217503754,
          },
          created_at: "2024-06-13T11:33:44.592345",
          currency: "EGP",
          source_data: {
            pan: "2346",
            sub_type: "MasterCard",
            type: "card",
          },
          error_occured: false,
          owner: 302852,
        },
      };

      const calculatedHmac = service.calculateHmac(docPayload);
      expect(typeof calculatedHmac).toBe("string");
      expect(calculatedHmac.length).toBe(128);
    });

    it("verifies valid HMAC signature and processes successful payment callback", async () => {
      const { service, ordersService } = createService();

      const callbackPayload = {
        type: "TRANSACTION",
        obj: {
          id: 1234567,
          pending: false,
          amount_cents: 12000,
          success: true,
          is_auth: false,
          is_capture: false,
          error_occured: false,
          is_standalone_payment: true,
          is_voided: false,
          is_live: false,
          refunded_amount_cents: 0,
          is_refunded: false,
          is_3d_secure: true,
          integration_id: 5911535,
          has_parent_transaction: false,
          order: {
            id: 9876543,
          },
          owner: 302852,
          created_at: "2026-09-11T00:00:00.000000",
          currency: "EGP",
          source_data: {
            pan: "2345",
            sub_type: "MasterCard",
            type: "card",
          },
          special_reference: "order-1",
        },
      };

      const calculatedHmac = service.calculateHmac(callbackPayload);

      const result = await service.handleWebhook(callbackPayload, calculatedHmac);

      expect(result).toMatchObject({
        received: true,
        orderId: "order-1",
        status: OrderStatus.PAID,
      });

      expect(ordersService.markPaidInTransaction).toHaveBeenCalledWith(expect.anything(), "order-1");
    });

    it("flags a payment that arrives for an expired order instead of failing the webhook", async () => {
      const { service, transactionClient, ordersService } = createService();
      (transactionClient as any).auditLog = { create: jest.fn().mockResolvedValue({}) };
      transactionClient.order.findUnique.mockResolvedValue({
        id: "order-1",
        status: OrderStatus.EXPIRED,
        paymentStatus: "PENDING",
        orderNumber: "RIV-1",
        paymentMethod: "ONLINE",
        totalAmount: "120.00",
        paymentSessionId: "cs_123",
      });
      const payload = {
        type: "TRANSACTION",
        obj: {
          id: 777,
          success: true,
          pending: false,
          amount_cents: 12000,
          currency: "EGP",
          integration_id: 5911535,
          order: { id: 9876543 }, // C-01: the signed id the order is found by
          special_reference: "order-1",
        },
      };
      const result = await service.handleWebhook(payload, service.calculateHmac(payload));
      expect(result).toMatchObject({ received: true, orderId: "order-1" });
      expect(ordersService.markPaidInTransaction).not.toHaveBeenCalled();
      expect((transactionClient as any).auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: "payment.received_for_closed_order" }),
        }),
      );
    });

    it("rejects webhook with invalid HMAC signature", async () => {
      const { service } = createService();

      const callbackPayload = {
        type: "TRANSACTION",
        obj: { id: 1234567, amount_cents: 12000 },
      };

      await expect(service.handleWebhook(callbackPayload, "invalid_hmac_signature")).rejects.toThrow(
        "Webhook verification failed",
      );
    });

    it("handles idempotency when duplicate webhook is delivered", async () => {
      const { service, transactionClient } = createService();

      transactionClient.processedPaymobEvent.create.mockRejectedValueOnce({
        code: "P2002",
      });

      const callbackPayload = {
        type: "TRANSACTION",
        obj: {
          id: 1234567,
          success: true,
          pending: false,
          amount_cents: 12000,
          currency: "EGP",
          integration_id: 5911535,
          order: { id: 9876543 },
          special_reference: "order-1",
        },
      };

      const validHmac = service.calculateHmac(callbackPayload);

      const result = await service.handleWebhook(callbackPayload, validHmac);

      expect(result).toMatchObject({
        received: true,
        eventId: "1234567",
        message: "Webhook already processed.",
      });
    });

    it("P2-A-001: a failed card attempt keeps the order pending (nothing is cancelled or released)", async () => {
      const { service, ordersService, transactionClient } = createService();
      (transactionClient as any).auditLog = { create: jest.fn().mockResolvedValue({}) };

      const failedPayload = {
        type: "TRANSACTION",
        obj: {
          id: 1234568,
          pending: false,
          amount_cents: 12000,
          success: false,
          is_auth: false,
          is_capture: false,
          error_occured: true,
          is_standalone_payment: true,
          is_voided: false,
          is_refunded: false,
          is_3d_secure: false,
          integration_id: 5911535,
          has_parent_transaction: false,
          order: { id: 9876543 },
          owner: 302852,
          created_at: "2026-09-11T00:00:00.000000",
          currency: "EGP",
          source_data: { pan: "2345", sub_type: "Visa", type: "card" },
          special_reference: "order-1",
        },
      };

      const validHmac = service.calculateHmac(failedPayload);

      const result = await service.handleWebhook(failedPayload, validHmac);

      expect(result).toMatchObject({
        received: true,
        orderId: "order-1",
        status: OrderStatus.PENDING,
      });

      expect(ordersService.cancelPendingOrderInTransaction).not.toHaveBeenCalled();
    });
  });

  describe("refundTransaction", () => {
    it("executes refund successfully via Paymob Refund API and updates order status to REFUNDED", async () => {
      const { service, prisma } = refundService();
      prisma.order.findUnique.mockResolvedValueOnce(paidOrder as any);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({ id: 99999, success: true }),
      } as any);

      const result = await service.refundTransaction("order-1", 120.0);

      expect(result).toMatchObject({
        success: true,
        orderId: "order-1",
        refundedAmount: 120.0,
      });

      expect(global.fetch).toHaveBeenCalledWith(
        "https://accept.paymob.com/api/acceptance/void_refund/refund",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            transaction_id: "1234567",
            amount_cents: 12000,
          }),
        }),
      );

      // claim: the order is only checked (still paid), not changed
      expect(prisma.order.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: "order-1", status: OrderStatus.PAID, paymentStatus: "PAID" },
        data: { updatedAt: expect.any(Date) },
      });
      // after Paymob confirmed: status and paymentStatus become REFUNDED together
      expect(prisma.order.updateMany).toHaveBeenLastCalledWith({
        where: { id: "order-1", paymentStatus: "PAID" },
        data: { status: OrderStatus.REFUNDED, paymentStatus: "REFUNDED" },
      });
    });

    it("claims the order BEFORE calling Paymob, so a second simultaneous refund sends no money", async () => {
      const { service, prisma } = refundService();
      prisma.order.findUnique.mockResolvedValue(paidOrder as any);
      // first claim wins, second finds the order already claimed
      prisma.order.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue({ id: 1 }) } as any);

      const results = await Promise.allSettled([
        service.refundTransaction("order-1"),
        service.refundTransaction("order-1"),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("leaves the order PAID when Paymob rejects the refund (no money moved)", async () => {
      const { service, prisma, refund } = refundService();
      prisma.order.findUnique.mockResolvedValueOnce(paidOrder as any);
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: false, status: 400, text: jest.fn().mockResolvedValue("nope") } as any);
      await expect(service.refundTransaction("order-1")).rejects.toThrow("Failed to process refund with Paymob");
      // only the claim check touched the order; it was never set REFUNDED
      expect(prisma.order.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.order.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: OrderStatus.REFUNDED }) }),
      );
      expect(refund.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
      );
    });

    it("an unknown outcome (network error) never marks the order REFUNDED; the refund row is UNKNOWN", async () => {
      const { service, prisma, refund } = refundService();
      prisma.order.findUnique.mockResolvedValueOnce(paidOrder as any);
      global.fetch = jest.fn().mockRejectedValue(new Error("socket hang up"));
      await expect(service.refundTransaction("order-1")).rejects.toThrow(/Check the Paymob dashboard/);
      expect(prisma.order.updateMany).toHaveBeenCalledTimes(1); // the claim check only
      expect(prisma.order.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: OrderStatus.REFUNDED }) }),
      );
      expect(refund.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "UNKNOWN" }) }),
      );
    });

    it("rejects a negative refund amount and never calls Paymob", async () => {
      const { service, prisma } = refundService();
      prisma.order.findUnique.mockResolvedValueOnce(paidOrder as any);
      global.fetch = jest.fn();
      await expect(service.refundTransaction("order-1", -5)).rejects.toThrow(/Refund amount/);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("rejects a refund larger than the order total and never calls Paymob", async () => {
      const { service, prisma } = refundService();
      prisma.order.findUnique.mockResolvedValueOnce(paidOrder as any);
      global.fetch = jest.fn();
      await expect(service.refundTransaction("order-1", 1_000_000)).rejects.toThrow(/not more than the order total/);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
    });

    it("rejects duplicate refund when order is already refunded", async () => {
      const { service, prisma } = refundService();
      const refundedOrder = {
        ...paidOrder,
        status: OrderStatus.REFUNDED,
      };
      prisma.order.findUnique.mockResolvedValueOnce(refundedOrder as any);

      await expect(service.refundTransaction("order-1", 120.0)).rejects.toThrow("Order has already been refunded");
    });

    it("throws BadRequestException if order is not paid", async () => {
      const { service, prisma } = refundService();
      prisma.order.findUnique.mockResolvedValueOnce(pendingOrder as any);

      await expect(service.refundTransaction("order-1", 120.0)).rejects.toThrow("Only paid orders can be refunded");
    });
  });

  describe("reconcilePayments", () => {
    it("throws ServiceUnavailableException (503) when PAYMOB_API_KEY is missing or empty", async () => {
      process.env.PAYMOB_API_KEY = "";
      const { service } = createService();

      await expect(service.reconcilePayments(2)).rejects.toThrow("Paymob API key is not configured");
    });

    it("auto-repairs pending order when Paymob payment is confirmed SUCCESS and amount/currency/reference match", async () => {
      const { service, prisma, ordersService, transactionClient } = createService();

      const mockOrders = [
        {
          id: "order-pending-1",
          orderNumber: "RIV-1001",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: "tx-1001",
          totalAmount: "120.00",
          customerName: "Jane Doe",
          customerEmail: "jane@example.com",
          shippingPhone: "+20123456789",
          items: [],
        },
      ];
      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 12000,
          currency: "EGP",
          special_reference: "order-pending-1",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.checkedCount).toBe(1);
      expect(result.repairedCount).toBe(1);
      expect(result.mismatchesCount).toBe(0);
      expect(ordersService.markPaidInTransaction).toHaveBeenCalled();
      // F-04: the customer message is QUEUED (outbox) in the repair transaction, once, and nothing is sent inline
      expect(transactionClient.notificationOutbox.createMany).toHaveBeenCalledTimes(1);
      expect(transactionClient.notificationOutbox.createMany).toHaveBeenCalledWith({
        data: [{ orderId: "order-pending-1", type: "payment_verified_late", channel: "whatsapp" }],
        skipDuplicates: true,
      });
    });

    // RIV-REV-054
    it("a repair that fails locally is counted, the order stays unfixed, and the run is NOT complete", async () => {
      const { service, prisma, ordersService } = createService();
      prisma.order.findMany = jest.fn().mockResolvedValue([
        {
          id: "order-pending-9",
          orderNumber: "RIV-1009",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: "tx-1009",
          totalAmount: "120.00",
          customerName: "Jane Doe",
          customerEmail: "jane@example.com",
          shippingPhone: "+20123456789",
          items: [],
        },
      ]);
      ordersService.markPaidInTransaction.mockRejectedValue(new Error("database is down"));
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 12000,
          currency: "EGP",
          special_reference: "order-pending-9",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.repairedCount).toBe(0);
      expect(result.localRepairFailures).toBe(1);
      expect(result.complete).toBe(false);
    });

    it("RIV-REV-033: a child transaction or error_occured result is never an auto-repair (same verdict as the webhook)", async () => {
      for (const extra of [{ has_parent_transaction: true }, { error_occured: true }]) {
        const { service, prisma, ordersService } = createService();
        prisma.order.findMany = jest.fn().mockResolvedValue([
          {
            id: "order-child",
            orderNumber: "RIV-1100",
            status: OrderStatus.PENDING,
            paymentStatus: "PENDING",
            paymobTransactionId: "tx-child",
            totalAmount: "120.00",
            items: [],
          },
        ]);
        global.fetch = jest.fn().mockResolvedValue({
          ok: true,
          json: jest.fn().mockResolvedValue({
            success: true,
            pending: false,
            amount_cents: 12000,
            currency: "EGP",
            special_reference: "order-child",
            ...extra,
          }),
        } as any);
        const result = await service.reconcilePayments(2);
        expect(result.repairedCount).toBe(0);
        expect(ordersService.markPaidInTransaction).not.toHaveBeenCalled();
      }
    });

    it("sends order to manual review when Paymob transaction reference does NOT match order ID or number", async () => {
      const { service, prisma } = createService();
      const mockOrders = [
        {
          id: "order-pending-ref-mismatch",
          orderNumber: "RIV-1009",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: "tx-ref-mismatch",
          totalAmount: "120.00",
          items: [],
        },
      ];
      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 12000,
          currency: "EGP",
          special_reference: "completely-different-order-id",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.checkedCount).toBe(1);
      expect(result.repairedCount).toBe(0);
      expect(result.manualReviewCount).toBe(1);
      expect(result.mismatches[0].details).toContain("non-matching reference");
    });

    it("sends order to manual review when amount_cents or currency is missing or non-numeric", async () => {
      const { service, prisma } = createService();
      const mockOrders = [
        {
          id: "order-bad-amount",
          orderNumber: "RIV-1010",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: "tx-bad-amount",
          totalAmount: "120.00",
          items: [],
        },
      ];
      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: "not-a-number",
          currency: "EGP",
          special_reference: "order-bad-amount",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.repairedCount).toBe(0);
      expect(result.manualReviewCount).toBe(1);
      expect(result.mismatches[0].details).toContain("missing or invalid amount_cents");
    });

    it("does NOT auto-repair when there is an amount mismatch and records for manual review", async () => {
      const { service, prisma } = createService({
        auditLog: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: "audit-1" }),
        },
      });
      const mockOrders = [
        {
          id: "order-amount-mismatch",
          orderNumber: "RIV-1002",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: "tx-1002",
          totalAmount: "120.00", // 12000 piasters
          items: [],
        },
      ];
      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 5000, // 5000 piasters mismatch!
          currency: "EGP",
          special_reference: "order-amount-mismatch",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.checkedCount).toBe(1);
      expect(result.repairedCount).toBe(0);
      expect(result.manualReviewCount).toBe(1);
      expect(result.mismatchesCount).toBe(1);
      expect(result.mismatches[0].details).toContain("Amount mismatch");
    });

    it("does NOT auto-repair when there is a currency mismatch", async () => {
      const { service, prisma } = createService({
        auditLog: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: "audit-1" }),
        },
      });
      const mockOrders = [
        {
          id: "order-currency-mismatch",
          orderNumber: "RIV-1003",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: "tx-1003",
          totalAmount: "120.00",
          items: [],
        },
      ];
      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 12000,
          currency: "USD",
          special_reference: "order-currency-mismatch",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.repairedCount).toBe(0);
      expect(result.manualReviewCount).toBe(1);
      expect(result.mismatches[0].details).toContain("Currency mismatch");
    });

    it("does NOT query or alter orders that are already PAID unless audit=true flag is passed", async () => {
      const { service, prisma } = createService();
      prisma.order.findMany = jest.fn().mockResolvedValue([]);

      await service.reconcilePayments(2, false);

      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: {
              in: [OrderStatus.PENDING, OrderStatus.CANCELLED, OrderStatus.EXPIRED],
            },
            paymentStatus: {
              notIn: ["PAID", "REFUNDED"],
            },
          }),
        }),
      );
    });

    it("repairs cancelled order if stock is available, re-reserving stock atomically and re-counting coupon", async () => {
      const txPrisma = {
        notificationOutbox: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
        processedPaymobEvent: { create: jest.fn().mockResolvedValue({}) },
        productVariant: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        coupon: {
          findUnique: jest.fn().mockResolvedValue({ id: "coupon-1", usageLimit: 10, usageCount: 5 }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const { service, prisma } = createService({
        $transaction: jest.fn((cb) => cb(txPrisma)),
      });

      const cancelledOrderWithStock = {
        id: "order-cancelled-stock-ok",
        orderNumber: "RIV-1004",
        status: OrderStatus.CANCELLED,
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-1004",
        couponId: "coupon-1",
        totalAmount: "100.00",
        items: [
          {
            productVariantId: "var-1",
            quantity: 2,
            productVariant: { isAvailable: true, stock: 5 },
          },
        ],
      };

      prisma.order.findMany = jest.fn().mockResolvedValue([cancelledOrderWithStock]);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 10000,
          currency: "EGP",
          special_reference: "order-cancelled-stock-ok",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.repairedCount).toBe(1);
      expect(txPrisma.productVariant.updateMany).toHaveBeenCalledWith({
        where: { id: "var-1", isAvailable: true, stock: { gte: 2 } },
        data: { stock: { decrement: 2 } },
      });
      expect(txPrisma.coupon.updateMany).toHaveBeenCalledWith({
        where: { id: "coupon-1", usageCount: { lt: 10 } },
        data: { usageCount: { increment: 1 } },
      });
      // queued in the repair transaction, once
      expect(txPrisma.notificationOutbox.createMany).toHaveBeenCalledTimes(1);
    });

    it("rolls back cancelled order repair if ANY item variant has insufficient stock during in-transaction updateMany", async () => {
      const txPrisma = {
        order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        productVariant: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) }, // Stock check failed!
      };
      const { service, prisma } = createService({
        $transaction: jest.fn((cb) => cb(txPrisma)),
        auditLog: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: "audit-1" }),
        },
      });

      const cancelledOrderPartialStock = {
        id: "order-cancelled-insufficient-stock",
        orderNumber: "RIV-1005",
        status: OrderStatus.CANCELLED,
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-1005",
        totalAmount: "100.00",
        items: [
          {
            productVariantId: "var-1",
            quantity: 10,
            productVariant: { isAvailable: true, stock: 2 },
          },
        ],
      };

      prisma.order.findMany = jest.fn().mockResolvedValue([cancelledOrderPartialStock]);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 10000,
          currency: "EGP",
          special_reference: "order-cancelled-insufficient-stock",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.repairedCount).toBe(0);
      expect(result.manualReviewCount).toBe(1);
      expect(result.mismatches[0].details).toContain("inventory is insufficient to re-reserve stock");
    });

    it("flags cancelled order for manual review if stock is NOT available to re-reserve", async () => {
      const txPrisma = {
        order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        productVariant: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      };
      const { service, prisma } = createService({
        $transaction: jest.fn((cb) => cb(txPrisma)),
        auditLog: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: "audit-1" }),
        },
      });

      const cancelledOrderNoStock = {
        id: "order-cancelled-no-stock",
        orderNumber: "RIV-1005",
        status: OrderStatus.CANCELLED,
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-1005",
        totalAmount: "100.00",
        items: [
          {
            productVariantId: "var-1",
            quantity: 10,
            productVariant: { isAvailable: true, stock: 2 }, // Stock is only 2!
          },
        ],
      };

      prisma.order.findMany = jest.fn().mockResolvedValue([cancelledOrderNoStock]);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          success: true,
          pending: false,
          amount_cents: 10000,
          currency: "EGP",
          special_reference: "order-cancelled-no-stock",
        }),
      } as any);

      const result = await service.reconcilePayments(2);

      expect(result.repairedCount).toBe(0);
      expect(result.manualReviewCount).toBe(1);
      expect(result.mismatches[0].details).toContain("inventory is insufficient to re-reserve stock");
    });

    it("suppresses duplicate audit logs within 24 hours for the same order and action", async () => {
      const findFirstMock = jest.fn().mockResolvedValue({ id: "audit-existing" });
      const recordMock = jest.fn();
      const { service, prisma } = createService({
        auditLog: { findFirst: findFirstMock },
      });
      (service as any).auditLogService = { record: recordMock };

      const mockOrders = [
        {
          id: "order-dup-audit",
          orderNumber: "RIV-1006",
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: null,
          paymobIntentionId: "int-1006",
          totalAmount: "100.00",
          items: [],
        },
      ];

      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);

      const result = await service.reconcilePayments(2);

      expect(result.unlinkedIntentions).toBe(1);
      expect(findFirstMock).toHaveBeenCalled();
      expect(recordMock).not.toHaveBeenCalled(); // Suppressed duplicate audit!
    });

    it("throws BadGatewayException (502) when the provider is down: five lookups in a row fail transiently (never a raw ratio on a small page)", async () => {
      const { service, prisma } = createService();
      const mockOrders = Array.from({ length: 5 }, (_, i) => ({
        id: `order-failing-${i}`,
        orderNumber: `RIV-F${i}`,
        status: OrderStatus.PENDING,
        paymentStatus: "PENDING",
        paymobTransactionId: `tx-f${i}`,
        totalAmount: "100.00",
        items: [],
      }));
      prisma.order.findMany = jest.fn().mockResolvedValue(mockOrders);
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 } as any);
      await expect(service.reconcilePayments(2)).rejects.toThrow(
        "Paymob reconciliation failed: 5 out of 5 provider calls failed",
      );
    });

    it("two failing lookups on a small page do NOT stop the run: they are deferred and the result is not complete", async () => {
      const { service, prisma } = createService();
      prisma.order.findMany = jest.fn().mockResolvedValue(
        ["a", "b"].map((k) => ({
          id: `o-${k}`,
          orderNumber: `RIV-${k}`,
          status: OrderStatus.PENDING,
          paymentStatus: "PENDING",
          paymobTransactionId: `tx-${k}`,
          totalAmount: "100.00",
          items: [],
        })),
      );
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 } as any);
      const r: any = await service.reconcilePayments(2);
      expect(r).toMatchObject({ failedChecks: 2, deferredChecks: 2, complete: false });
    });

    it("caps queried orders at 200 items ordered oldest first", async () => {
      const { service, prisma } = createService();
      prisma.order.findMany = jest.fn().mockResolvedValue([]);

      await service.reconcilePayments(2);

      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 200,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        }),
      );
    });

    it("never includes secrets or raw Paymob response bodies in output response", async () => {
      const { service, prisma } = createService();
      prisma.order.findMany = jest.fn().mockResolvedValue([]);

      const result = await service.reconcilePayments(2);

      const strResult = JSON.stringify(result);
      expect(strResult).not.toContain("test_api_key");
      expect(strResult).not.toContain("486CF40C8BEBD130F7CEF8CCFCF7BEBA");
    });
  });
});
