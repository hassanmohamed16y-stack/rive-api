/**
 * F2 / NEW-5 inside the reconciliation run (flag PAYMOB_PARTIAL_REFUND_RECONCILE): in-memory fakes, no database, no network.
 * UNCONFIRMED against the real provider: the answers below follow the documented transaction object (is_refunded, refunded_amount_cents).
 */
import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { PaymobService } from "./paymob.service";
import { makeLeaseStoreFake } from "./testing/reconcile-lease.fake.testing";

process.env.PAYMOB_API_KEY = "test-api-key-not-real";

function run(opts: {
  paymentStatus: PaymentStatus;
  status?: OrderStatus;
  confirmedRefunds: number[];
  tx: Record<string, unknown>;
}) {
  const order = {
    id: "o000001",
    orderNumber: "RV-000001",
    createdAt: new Date(),
    status: opts.status ?? OrderStatus.DELIVERED,
    paymentStatus: opts.paymentStatus,
    paymentMethod: PaymentMethod.ONLINE,
    paymobTransactionId: "tx000001",
    paymobIntentionId: "int000001",
    totalAmount: "100.00",
    items: [],
  };
  const audit: Array<{ action: string; changes?: any }> = [];
  const prisma: any = {
    order: { findMany: jest.fn(async () => [order]) },
    refund: {
      findMany: jest.fn(async () => opts.confirmedRefunds.map((amountCents) => ({ amountCents }))),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        audit.push({ action: data.action, changes: data.changes });
        return {};
      }),
      findMany: jest.fn(async () => []),
    },
    reconciliationLeaseStore: makeLeaseStoreFake(),
    $transaction: jest.fn(async (cb: any) => cb({})),
  };
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      pending: false,
      is_refunded: true,
      special_reference: "o000001",
      amount_cents: 10000,
      currency: "EGP",
      ...opts.tx,
    }),
  })) as never;
  const service = new PaymobService(prisma, { expireOrder: jest.fn() } as never, undefined, undefined);
  return { service, audit, prisma };
}

describe("F2 NEW-5 reconcile partial card refunds", () => {
  const saved = process.env.PAYMOB_PARTIAL_REFUND_RECONCILE;
  afterEach(() => {
    if (saved === undefined) delete process.env.PAYMOB_PARTIAL_REFUND_RECONCILE;
    else process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = saved;
  });

  it("flag OFF (default): a partial refund that both sides know is still reported as a mismatch (the old behaviour, unchanged)", async () => {
    delete process.env.PAYMOB_PARTIAL_REFUND_RECONCILE;
    const h = run({ paymentStatus: PaymentStatus.PAID, confirmedRefunds: [3000], tx: { refunded_amount_cents: 3000 } });
    const r = await h.service.reconcilePayments(2);
    expect(r.mismatchesCount).toBe(1);
    expect(h.audit.map((a) => a.action)).toEqual(["payment.reconciliation_mismatch"]);
  });

  it("flag ON: the same partial refund is consistent, nothing is reported", async () => {
    process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = "true";
    const h = run({ paymentStatus: PaymentStatus.PAID, confirmedRefunds: [3000], tx: { refunded_amount_cents: 3000 } });
    const r = await h.service.reconcilePayments(2);
    expect(r.mismatchesCount).toBe(0);
    expect(h.audit).toEqual([]);
  });

  it("flag ON: partial then full refund: the order is REFUNDED and Paymob agrees", async () => {
    process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = "true";
    const h = run({
      paymentStatus: PaymentStatus.REFUNDED,
      status: OrderStatus.REFUNDED,
      confirmedRefunds: [3000, 7000],
      tx: { refunded_amount_cents: 10000 },
    });
    expect((await h.service.reconcilePayments(2)).mismatchesCount).toBe(0);
  });

  it("flag ON: Paymob refunded money that was not recorded: reported for a person, and NO refund is created or changed", async () => {
    process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = "true";
    const h = run({ paymentStatus: PaymentStatus.PAID, confirmedRefunds: [3000], tx: { refunded_amount_cents: 5000 } });
    const r = await h.service.reconcilePayments(2);
    expect(r.mismatchesCount).toBe(1);
    expect(r.manualReviewCount).toBe(1);
    expect(h.audit[0].action).toBe("payment.reconciliation_needs_manual_review");
    expect(h.prisma.refund.updateMany).not.toHaveBeenCalled();
    expect(h.prisma.refund.findMany).toHaveBeenCalled(); // it only READS the recorded refunds
    expect(h.audit).toHaveLength(1); // the one review entry is the only write
  });

  it("flag ON: a full refund at Paymob while the order is still PAID is reported", async () => {
    process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = "true";
    const h = run({ paymentStatus: PaymentStatus.PAID, confirmedRefunds: [], tx: { refunded_amount_cents: 10000 } });
    expect((await h.service.reconcilePayments(2)).mismatchesCount).toBe(1);
  });

  it("flag ON: a refunded transaction with no readable amount is never guessed", async () => {
    process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = "true";
    const h = run({ paymentStatus: PaymentStatus.PAID, confirmedRefunds: [3000], tx: {} });
    const r = await h.service.reconcilePayments(2);
    expect(r.manualReviewCount).toBe(1);
    expect(h.audit[0].action).toBe("payment.reconciliation_needs_manual_review");
  });

  it("flag ON: running the reconciliation twice gives the same answer (no state is kept between runs)", async () => {
    process.env.PAYMOB_PARTIAL_REFUND_RECONCILE = "true";
    const h = run({ paymentStatus: PaymentStatus.PAID, confirmedRefunds: [3000], tx: { refunded_amount_cents: 3000 } });
    expect((await h.service.reconcilePayments(2)).mismatchesCount).toBe(0);
    expect((await h.service.reconcilePayments(2)).mismatchesCount).toBe(0);
  });
});
