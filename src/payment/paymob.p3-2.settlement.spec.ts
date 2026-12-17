/**
 * P2b-S1-002: a card payment whose confirmation message was lost is settled
 *   - automatically: reconcile asks Paymob (fake fetch here) for the transaction of an order that has a
 *     Paymob order id but no transaction id, and repairs it through the normal verified path;
 *   - by hand: staff with orders.refund can settle one order after Paymob's own answer is verified.
 * No network: global.fetch is replaced.
 */
import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { PERMISSIONS_KEY } from "../auth/permissions.decorator";
import { AdminOrdersController } from "../orders/admin-orders.controller";
import { PaymobService } from "./paymob.service";
import { makeLeaseStoreFake } from "./testing/reconcile-lease.fake.testing";

const PAYMOB_ORDER = "5550001";
const orderRow = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  orderNumber: "RIV-1",
  createdAt: new Date(),
  status: OrderStatus.PENDING,
  paymentStatus: PaymentStatus.PENDING,
  paymentMethod: PaymentMethod.ONLINE,
  totalAmount: "120.00",
  paymentSessionId: "cs_1",
  paymobIntentionId: "int_1",
  paymobOrderId: PAYMOB_ORDER,
  paymobTransactionId: null,
  couponId: null,
  items: [],
  ...over,
});
const goodTxn = (over: Record<string, unknown> = {}) => ({
  id: 8800123,
  pending: false,
  success: true,
  error_occured: false,
  is_voided: false,
  is_refunded: false,
  has_parent_transaction: false,
  amount_cents: 12000,
  currency: "EGP",
  integration_id: 5911535,
  order: { id: Number(PAYMOB_ORDER), merchant_order_id: "order-1" },
  special_reference: "order-1",
  ...over,
});

function make(order = orderRow()) {
  const tx = {
    processedPaymobEvent: { create: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    order: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    notificationOutbox: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma: any = {
    order: { findMany: jest.fn().mockResolvedValue([order]), findUnique: jest.fn().mockResolvedValue(order) },
    refund: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
    },
    reconciliationLeaseStore: makeLeaseStoreFake(),
    $transaction: jest.fn((cb: any) => cb(tx)),
  };
  const ordersService = {
    expireOrder: jest.fn(),
    markPaidInTransaction: jest.fn().mockResolvedValue({ id: "order-1", status: OrderStatus.PAID }),
  };
  const service = new PaymobService(prisma, ordersService as any);
  return { service, prisma, tx, ordersService };
}

/** Fake Paymob: the order inquiry and the transaction lookup answer with `txn` (or a status). */
function fakePaymob(txn: unknown, status = 200) {
  const urls: string[] = [];
  global.fetch = jest.fn(async (url: any) => {
    urls.push(String(url));
    return { ok: status === 200, status, json: async () => txn } as any;
  }) as any;
  return urls;
}

beforeEach(() => {
  process.env.PAYMOB_API_KEY = "test-api-key-not-real";
  process.env.PAYMOB_HMAC_SECRET = "486CF40C8BEBD130F7CEF8CCFCF7BEBA";
  process.env.PAYMOB_INTEGRATION_ID_CARD = "5911535";
  process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // fake provider only; the real flag stays false
});

describe("P2b-S1-002 reconcile settles an order that has an intention but no transaction id", () => {
  it("asks Paymob for the transaction of the order and pays the order when it is a verified success", async () => {
    const { service, ordersService, tx } = make();
    const urls = fakePaymob(goodTxn());
    const r: any = await service.reconcilePayments(2);
    expect(urls.some((u) => u.includes("transaction_inquiry"))).toBe(true);
    expect(ordersService.markPaidInTransaction).toHaveBeenCalledWith(expect.anything(), "order-1");
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: { paymobTransactionId: "8800123" } }));
    expect(r.repaired ?? r.repairedCount).toBeGreaterThanOrEqual(1);
  });

  it("does not pay when the transaction names a different order or a different amount", async () => {
    const wrongRef = make();
    fakePaymob(goodTxn({ special_reference: "someone-else", order: { id: 1, merchant_order_id: "someone-else" } }));
    await wrongRef.service.reconcilePayments(2);
    expect(wrongRef.ordersService.markPaidInTransaction).not.toHaveBeenCalled();

    const wrongAmount = make();
    fakePaymob(goodTxn({ amount_cents: 100 }));
    await wrongAmount.service.reconcilePayments(2);
    expect(wrongAmount.ordersService.markPaidInTransaction).not.toHaveBeenCalled();
  });

  it("an intention with no Paymob order id still cannot be repaired (nothing to ask Paymob about)", async () => {
    const { service, ordersService } = make(orderRow({ paymobOrderId: null }));
    const urls = fakePaymob(goodTxn());
    await service.reconcilePayments(2);
    expect(urls).toHaveLength(0);
    expect(ordersService.markPaidInTransaction).not.toHaveBeenCalled();
  });
});

describe("P2b-S1-002 manual settlement by staff (orders.refund)", () => {
  it("is guarded by orders.refund", () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, AdminOrdersController.prototype.settleCardPayment)).toEqual([
      "orders.refund",
    ]);
  });

  it("verifies Paymob's answer, then pays a pending order and records who did it", async () => {
    const { service, ordersService, tx } = make();
    fakePaymob(goodTxn());
    const r = await service.settleCardPayment("order-1", { actorUserId: "staff-1" });
    expect(r).toMatchObject({ settled: true, orderId: "order-1", paymobTransactionId: "8800123" });
    expect(ordersService.markPaidInTransaction).toHaveBeenCalled();
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "payment.manual_settlement", userId: "staff-1" }),
      }),
    );
  });

  it("for an order that was already closed it records the transaction (so it can be refunded) and does not reopen it", async () => {
    const { service, ordersService, tx } = make(orderRow({ status: OrderStatus.EXPIRED }));
    fakePaymob(goodTxn());
    const r = await service.settleCardPayment("order-1", { actorUserId: "staff-1" });
    expect(r).toMatchObject({ settled: true, closedOrder: true });
    expect(ordersService.markPaidInTransaction).not.toHaveBeenCalled();
    expect(tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { paymobTransactionId: "8800123", paymentStatus: PaymentStatus.PAID } }),
    );
  });

  it.each([
    ["a failed transaction", goodTxn({ success: false, error_occured: true })],
    ["another amount", goodTxn({ amount_cents: 5 })],
    ["another order's Paymob id", goodTxn({ order: { id: 999, merchant_order_id: "order-1" } })],
    [
      "another order's reference",
      goodTxn({ special_reference: "x", order: { id: Number(PAYMOB_ORDER), merchant_order_id: "x" } }),
    ],
  ])("refuses %s and changes nothing", async (_l, txn) => {
    const { service, ordersService, tx } = make();
    fakePaymob(txn);
    await expect(service.settleCardPayment("order-1", { actorUserId: "s" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(ordersService.markPaidInTransaction).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it("refuses an order that is already paid, and a closed card gate", async () => {
    const paid = make(orderRow({ paymentStatus: PaymentStatus.PAID }));
    fakePaymob(goodTxn());
    await expect(paid.service.settleCardPayment("order-1", { actorUserId: "s" })).rejects.toBeInstanceOf(
      ConflictException,
    );
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "false";
    const closed = make();
    await expect(closed.service.settleCardPayment("order-1", { actorUserId: "s" })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
