/**
 * Phase 3 batch 3.2 (money) - card flow findings, with a fake Paymob (no network):
 *   P2-A-001  one failed card attempt does not cancel the order or release stock / coupon; a later
 *             successful attempt pays the still-pending order
 *   P2-A-005  create-checkout-session checks who is asking BEFORE it changes the order (expiry)
 *   P2-A-006  the Paymob item lines add up to the amount; billing data is the customer's own
 */
import { ForbiddenException } from "@nestjs/common";
import { OrderStatus } from "../generated/prisma/client";
import { PaymobService } from "./paymob.service";
import { makeLeaseStoreFake } from "./testing/reconcile-lease.fake.testing";

const pendingRow = {
  id: "order-1",
  orderNumber: "RIV-1000-ABC",
  status: OrderStatus.PENDING,
  paymentStatus: "PENDING",
  paymentMethod: "ONLINE",
  totalAmount: "120.00",
  paymentSessionId: "cs_123",
  paymobTransactionId: null,
};

function make(orderRow: Record<string, unknown> = {}) {
  const tx = {
    notificationOutbox: { createMany: jest.fn() },
    processedPaymobEvent: { create: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    order: {
      findUnique: jest.fn().mockResolvedValue({ ...pendingRow, ...orderRow }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma: any = {
    order: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    auditLog: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
    reconciliationLeaseStore: makeLeaseStoreFake(),
    $transaction: jest.fn((cb: any) => cb(tx)),
  };
  const ordersService = {
    expireOrder: jest.fn().mockResolvedValue(false),
    markPaidInTransaction: jest.fn().mockResolvedValue({ id: "order-1", status: OrderStatus.PAID }),
    cancelPendingOrderInTransaction: jest.fn().mockResolvedValue(true),
  };
  const service = new PaymobService(prisma, ordersService as any);
  return { service, prisma, tx, ordersService };
}

const txnPayload = (id: number, success: boolean) => ({
  type: "TRANSACTION",
  obj: {
    id,
    pending: false,
    amount_cents: 12000,
    success,
    is_auth: false,
    is_capture: false,
    error_occured: !success,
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
});

beforeEach(() => {
  process.env.PAYMOB_API_KEY = "test_api_key";
  process.env.PAYMOB_HMAC_SECRET = "486CF40C8BEBD130F7CEF8CCFCF7BEBA";
  process.env.PAYMOB_INTEGRATION_ID_CARD = "5911535";
  process.env.PAYMOB_PUBLIC_KEY = "egy_pk_test_12345";
  process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // test double only; the real flag stays false
});

describe("P2-A-001 a failed card attempt is not the end of the order", () => {
  it("keeps the order PENDING, releases nothing, and records the failed attempt", async () => {
    const { service, tx, ordersService } = make();
    const p = txnPayload(5001, false);
    const result = await service.handleWebhook(p, service.calculateHmac(p));
    expect(ordersService.cancelPendingOrderInTransaction).not.toHaveBeenCalled();
    expect(result).toMatchObject({ received: true, orderId: "order-1", status: OrderStatus.PENDING });
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "payment.attempt_failed", entityId: "order-1" }),
      }),
    );
  });

  it("a successful retry after the failed attempt pays the order", async () => {
    const { service, ordersService } = make();
    const failed = txnPayload(5001, false);
    await service.handleWebhook(failed, service.calculateHmac(failed));
    const ok = txnPayload(5002, true);
    const result = await service.handleWebhook(ok, service.calculateHmac(ok));
    expect(ordersService.markPaidInTransaction).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: OrderStatus.PAID });
  });
});

describe("P2-A-005 checkout session: identity before any state change", () => {
  it("does not expire (or otherwise touch) someone else's order for a stranger", async () => {
    const { service, prisma, ordersService } = make();
    prisma.order.findUnique.mockResolvedValue({
      id: "order-1",
      userId: "owner-1",
      guestAccessToken: null,
      status: OrderStatus.PENDING,
      paymentMethod: "ONLINE",
      reservationExpiresAt: new Date(Date.now() - 1000), // already past: expireOrder would cancel it
      items: [],
    });
    await expect(
      service.createCheckoutSession("order-1", { userId: "stranger", role: "CUSTOMER" }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ordersService.expireOrder).not.toHaveBeenCalled();
  });

  it("an anonymous caller without the guest token cannot trigger expiry either", async () => {
    const { service, prisma, ordersService } = make();
    prisma.order.findUnique.mockResolvedValue({
      id: "order-1",
      userId: null,
      guestAccessToken: "secret",
      status: OrderStatus.PENDING,
      paymentMethod: "ONLINE",
      reservationExpiresAt: new Date(Date.now() - 1000),
      items: [],
    });
    await expect(service.createCheckoutSession("order-1", undefined)).rejects.toBeInstanceOf(ForbiddenException);
    expect(ordersService.expireOrder).not.toHaveBeenCalled();
  });
});

describe("P2-A-006 Paymob items add up to the amount, billing is the customer's", () => {
  const order = (over: Record<string, unknown> = {}) => ({
    id: "order-1",
    orderNumber: "RIV-1000-ABC",
    userId: "user-1",
    guestAccessToken: null,
    status: OrderStatus.PENDING,
    paymentMethod: "ONLINE",
    reservationExpiresAt: new Date(Date.now() + 60_000),
    paymentSessionId: null,
    paymobIntentionId: null,
    paymobOrderId: null,
    customerName: "Mona Ali Hassan",
    customerEmail: "mona@example.com",
    shippingPhone: "01012345678",
    shippingAddress: "5 Nile St",
    shippingCity: "Cairo",
    shippingCountry: "EG",
    subtotal: "200.00",
    shippingFee: "50.00",
    codFee: "0.00",
    discount: "0.00",
    totalAmount: "250.00",
    items: [{ quantity: 2, unitPrice: "100.00", productVariant: { size: "S", product: { name: "Luna Set" } } }],
    ...over,
  });
  const sent = async (o: Record<string, unknown>) => {
    const { service, prisma } = make();
    prisma.order.findUnique.mockResolvedValue(o);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "i1", client_secret: "cs_1", intention_order_id: 777 }),
    } as any);
    await service.createCheckoutSession("order-1", { userId: "user-1", role: "CUSTOMER" });
    return JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
  };
  const lines = (b: any) => b.items.reduce((s: number, i: any) => s + i.amount * i.quantity, 0);

  it("adds shipping as a line so the lines equal the amount", async () => {
    const body = await sent(order());
    expect(body.amount).toBe(25000);
    expect(lines(body)).toBe(body.amount);
  });

  it("with a discount the lines still equal the amount (no negative or missing lines)", async () => {
    const body = await sent(order({ discount: "30.00", totalAmount: "220.00" }));
    expect(body.amount).toBe(22000);
    expect(lines(body)).toBe(body.amount);
    expect(body.items.every((i: any) => i.amount > 0)).toBe(true);
  });

  it("billing data carries the order's own phone, address and city, not a placeholder phone", async () => {
    const body = await sent(order());
    expect(body.billing_data).toMatchObject({
      first_name: "Mona",
      last_name: "Ali Hassan",
      email: "mona@example.com",
      phone_number: "01012345678",
      street: "5 Nile St",
      city: "Cairo",
      country: "EG",
    });
    expect(body.billing_data.phone_number).not.toBe("+201000000000");
  });
});
