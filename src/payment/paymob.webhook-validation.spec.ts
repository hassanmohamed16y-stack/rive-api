/**
 * PAY-WH: Paymob webhook validation (C-01) and pending handling (C-01b).
 * Real PaymobService + real OrdersService (pay / cancel / stock restore) over an in-memory
 * database. Synthetic data and a test HMAC secret only; no network, no Paymob account.
 * C-01 (Phase 5B): an order is found ONLY by the signed `obj.order.id` matched to its stored
 * `paymobOrderId`; special_reference / merchant_order_id are unsigned diagnostics (PAY-ASSOC-*).
 */
import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { OrdersService } from "../orders/orders.service";
import { PaymobService } from "./paymob.service";

const SECRET = "test-only-paymob-hmac-secret";
const INTEGRATION = 4242;

type Row = Record<string, any>;
const matches = (row: Row, where: Row = {}) =>
  Object.entries(where).every(([k, v]) =>
    v && typeof v === "object" && !(v instanceof Date) && "not" in v ? row[k] !== v.not : row[k] === v,
  );

function world() {
  const base = {
    userId: null,
    couponId: null,
    status: "PENDING",
    paymentStatus: "PENDING",
    paymobTransactionId: null,
    reservationExpiresAt: new Date(Date.now() + 60_000),
  };
  const orders: Record<string, Row> = {
    "order-A": {
      ...base,
      id: "order-A",
      orderNumber: "RIV-A",
      totalAmount: "100.00",
      paymentMethod: "ONLINE",
      paymentSessionId: "sess-A",
      paymobOrderId: "777001",
    },
    "order-B": {
      ...base,
      id: "order-B",
      orderNumber: "RIV-B",
      totalAmount: "5000.00",
      paymentMethod: "ONLINE",
      paymentSessionId: "sess-B",
      paymobOrderId: "777002",
    },
    // C-01: another PENDING card order with the SAME total as order-A (the substitution target)
    "order-C": {
      ...base,
      id: "order-C",
      orderNumber: "RIV-C",
      totalAmount: "100.00",
      paymentMethod: "ONLINE",
      paymentSessionId: "sess-C",
      paymobOrderId: "777005",
    },
    // the two below can never get a Paymob order id in production; ids are given only to prove the
    // defence in depth (card-only, session required) still holds once an order is found
    "order-T": {
      ...base,
      id: "order-T",
      orderNumber: "RIV-T",
      totalAmount: "100.00",
      paymentMethod: "INSTAPAY",
      paymentSessionId: null,
      paymobOrderId: "777003",
    },
    "order-N": {
      ...base,
      id: "order-N",
      orderNumber: "RIV-N",
      totalAmount: "100.00",
      paymentMethod: "ONLINE",
      paymentSessionId: null,
      paymobOrderId: "777004",
    },
  };
  // one unit of v1 is held by each order; 4 left on the shelf
  const variants: Record<string, Row> = { v1: { id: "v1", stock: 4 } };
  const items = Object.keys(orders).map((orderId) => ({ orderId, productVariantId: "v1", quantity: 1 }));
  const processed = new Map<string, Row>();
  const audit: Row[] = [];
  const events: string[] = [];

  const tx: any = {
    processedPaymobEvent: {
      create: jest.fn(async ({ data }: any) => {
        if (processed.has(data.paymobTransactionId))
          throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
        processed.set(data.paymobTransactionId, data);
        return data;
      }),
    },
    order: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row =
          where.id !== undefined
            ? orders[where.id]
            : Object.values(orders).find((o) => o.paymobOrderId === where.paymobOrderId);
        return row ? { ...row, items: [] } : null;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const refs: string[] = (where.OR ?? []).flatMap((c: Row) => Object.values(c) as string[]);
        const row = Object.values(orders).find((o) => refs.includes(o.id) || refs.includes(o.orderNumber));
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => {
        if (!orders[where.id]) throw new Error("not found");
        return { ...orders[where.id], items: [] };
      }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(orders[where.id], data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = orders[where.id];
        if (!row) return { count: 0 };
        const { id: _i, reservationExpiresAt: _r, ...cond } = where;
        if (!matches(row, cond)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    orderItem: { findMany: jest.fn(async ({ where }: any) => items.filter((i) => i.orderId === where.orderId)) },
    productVariant: {
      update: jest.fn(async ({ where, data }: any) => {
        variants[where.id].stock += data.stock.increment ?? 0;
        return variants[where.id];
      }),
    },
    coupon: { updateMany: jest.fn(async () => ({ count: 0 })) },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        audit.push(data);
        return data;
      }),
      findFirst: jest.fn(
        async ({ where }: any) =>
          audit.find(
            (a) => a.entityType === where.entityType && a.entityId === where.entityId && a.action === where.action,
          ) ?? null,
      ),
    },
  };
  const prisma: any = { $transaction: (fn: any) => fn(tx), order: tx.order, auditLog: tx.auditLog };
  const agentEvents: any = {
    enqueueInTx: jest.fn(async (_tx: unknown, type: string) => {
      events.push(type);
    }),
    enqueueSafe: jest.fn(async (type: string) => {
      events.push(type);
    }),
    kick: jest.fn(),
  };
  const ordersService = new OrdersService(prisma, { record: jest.fn() } as any, undefined, agentEvents);
  const paymob = new PaymobService(prisma, ordersService, undefined, undefined, agentEvents);
  return { paymob, ordersService, orders, variants, processed, audit, events };
}

/** A transaction as Paymob signs it (HMAC over its 20 documented fields). */
function txn(over: Record<string, unknown> = {}) {
  return {
    id: 900001,
    amount_cents: 10000,
    created_at: "2026-11-06T10:00:00",
    currency: "EGP",
    error_occured: false,
    has_parent_transaction: false,
    integration_id: INTEGRATION,
    is_3d_secure: true,
    is_auth: false,
    is_capture: false,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 777001, merchant_order_id: "order-A" },
    owner: 55,
    pending: false,
    source_data: { pan: "2346", sub_type: "MasterCard", type: "card" },
    success: true,
    special_reference: "order-A",
    ...over,
  };
}
const deliver = (w: ReturnType<typeof world>, obj: Row, hmac = w.paymob.calculateHmac({ obj })) =>
  w.paymob.handleWebhook({ type: "TRANSACTION", obj }, hmac);

beforeAll(() => {
  process.env.PAYMOB_HMAC_SECRET = SECRET;
  process.env.PAYMOB_INTEGRATION_ID_CARD = String(INTEGRATION);
  process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true"; // C-01 gate (off by default)
});

describe("Paymob webhook validation (C-01, C-01b)", () => {
  it("PAY-WH-01 a signed transaction with the exact amount and EGP pays the order", async () => {
    const w = world();
    await deliver(w, txn());
    expect(w.orders["order-A"]).toMatchObject({ status: "PAID", paymentStatus: "PAID", paymobTransactionId: "900001" });
    expect(w.variants.v1.stock).toBe(4); // sold unit stays sold
    expect(w.processed.has("900001")).toBe(true);
    expect(w.events).toEqual(expect.arrayContaining(["order.status_changed", "payment.succeeded"]));
  });

  it("PAY-WH-02 a signed transaction for less than the order total does not pay it", async () => {
    const w = world();
    const r = await deliver(w, txn({ amount_cents: 9999 }));
    expect(r).toMatchObject({ rejected: "amount_mismatch" });
    expect(w.orders["order-A"]).toMatchObject({
      status: "PENDING",
      paymentStatus: "PENDING",
      paymobTransactionId: null,
    });
    expect(w.variants.v1.stock).toBe(4);
    expect(w.processed.size).toBe(0);
    expect(w.events).toEqual([]);
    expect(w.audit).toEqual([
      expect.objectContaining({
        action: "payment.paymob_webhook_rejected",
        changes: expect.objectContaining({ reason: "amount_mismatch", expected_amount_cents: 10000 }),
      }),
    ]);
  });

  it("PAY-WH-03 a signed transaction for more than the order total does not pay it", async () => {
    const w = world();
    await expect(deliver(w, txn({ amount_cents: 10001 }))).resolves.toMatchObject({ rejected: "amount_mismatch" });
    expect(w.orders["order-A"].status).toBe("PENDING");
  });

  it("PAY-WH-04 a currency other than EGP does not pay the order", async () => {
    const w = world();
    await expect(deliver(w, txn({ currency: "USD" }))).resolves.toMatchObject({ rejected: "currency_mismatch" });
    expect(w.orders["order-A"].status).toBe("PENDING");
    expect(w.processed.size).toBe(0);
  });

  it("PAY-WH-05 re-pointing a signed small transaction at a bigger order (unsigned reference) does not pay it", async () => {
    const w = world();
    const genuine = txn(); // 100.00 EGP for order A
    const hmac = w.paymob.calculateHmac({ obj: genuine });
    const tampered = {
      ...genuine,
      special_reference: "order-B",
      order: { ...genuine.order, merchant_order_id: "order-B" },
    };
    expect(w.paymob.calculateHmac({ obj: tampered })).toBe(hmac); // the reference really is unsigned
    const r = await deliver(w, tampered, hmac);
    // Phase 5B: the signed order id selects order A, and the tampered reference disagrees with it
    expect(r).toMatchObject({ rejected: "unsigned_reference_mismatch" });
    expect(w.orders["order-B"]).toMatchObject({ status: "PENDING", paymentStatus: "PENDING" });
    // the rejected forgery left no dedup row, so Paymob's genuine delivery still pays order A
    await deliver(w, genuine, hmac);
    expect(w.orders["order-A"].status).toBe("PAID");
  });

  it("PAY-WH-06 an invalid HMAC is refused and nothing is touched", async () => {
    const w = world();
    await expect(deliver(w, txn(), "0".repeat(128))).rejects.toThrow("Webhook verification failed");
    await expect(w.paymob.handleWebhook({ type: "TRANSACTION", obj: txn() }, undefined)).rejects.toThrow(
      "HMAC signature missing",
    );
    expect(w.orders["order-A"].status).toBe("PENDING");
    expect(w.processed.size).toBe(0);
    expect(w.audit).toEqual([]);
  });

  it("PAY-WH-07 a voided transaction marked success does not pay the order", async () => {
    const w = world();
    await expect(deliver(w, txn({ is_voided: true }))).resolves.toMatchObject({
      rejected: "voided_refunded_or_child_transaction",
    });
    expect(w.orders["order-A"].status).toBe("PENDING");
  });

  it("PAY-WH-08 a refund / child transaction never pays or cancels the order", async () => {
    for (const flags of [
      { is_refunded: true },
      { has_parent_transaction: true },
      { is_refunded: true, success: false },
    ]) {
      const w = world();
      await expect(deliver(w, txn(flags))).resolves.toMatchObject({ rejected: "voided_refunded_or_child_transaction" });
      expect(w.orders["order-A"]).toMatchObject({ status: "PENDING", paymentStatus: "PENDING" });
      expect(w.variants.v1.stock).toBe(4);
    }
  });

  it("PAY-WH-09 a pending transaction neither cancels the order nor releases stock, and writes no dedup row", async () => {
    const w = world();
    const r = await deliver(w, txn({ success: false, pending: true }));
    expect(r).toMatchObject({ message: "Payment pending; order unchanged." });
    expect(w.orders["order-A"]).toMatchObject({ status: "PENDING", paymentStatus: "PENDING" });
    expect(w.variants.v1.stock).toBe(4);
    expect(w.processed.size).toBe(0);
    expect(w.events).toEqual([]);
    expect(w.audit).toEqual([expect.objectContaining({ action: "payment.paymob_pending" })]);
  });

  it("PAY-WH-10a the same transaction delivered twice has one effect and one event", async () => {
    const w = world();
    await deliver(w, txn());
    const again = await deliver(w, txn());
    expect(again).toMatchObject({ message: "Webhook already processed." });
    expect(w.events.filter((e) => e === "payment.succeeded")).toHaveLength(1);
  });

  it("PAY-WH-10b two concurrent deliveries of one transaction: exactly one wins", async () => {
    const w = world();
    const results = await Promise.all([deliver(w, txn()), deliver(w, txn())]);
    expect(results.filter((r: any) => r.message === "Webhook already processed.")).toHaveLength(1);
    expect(w.orders["order-A"].status).toBe("PAID");
    expect(w.events.filter((e) => e === "payment.succeeded")).toHaveLength(1);
  });

  it("PAY-WH-10c a different successful transaction for an already-paid order keeps the first and flags it", async () => {
    const w = world();
    await deliver(w, txn());
    const r = await deliver(w, txn({ id: 900002 }));
    expect(r).toMatchObject({ message: "Order already paid; flagged for review." });
    expect(w.orders["order-A"].paymobTransactionId).toBe("900001");
    expect(w.events.filter((e) => e === "payment.succeeded")).toHaveLength(1);
    expect(w.audit).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "payment.additional_success_for_paid_order" })]),
    );
  });

  it("PAY-WH-11 the transaction must belong to a card order we opened a Paymob session for, on our integration", async () => {
    const cases: Array<[Row, string]> = [
      [
        txn({ special_reference: "order-T", order: { id: 777003, merchant_order_id: "order-T" } }),
        "order_not_paid_by_card",
      ],
      [
        txn({ special_reference: "order-N", order: { id: 777004, merchant_order_id: "order-N" } }),
        "no_paymob_session_for_order",
      ],
      [txn({ integration_id: 9999 }), "integration_mismatch"],
    ];
    for (const [obj, reason] of cases) {
      const w = world();
      await expect(deliver(w, obj)).resolves.toMatchObject({ rejected: reason });
      expect(Object.values(w.orders).every((o) => o.status === "PENDING")).toBe(true);
    }
  });

  it("PAY-WH-12 a pending transaction followed by its success pays the order", async () => {
    const w = world();
    await deliver(w, txn({ success: false, pending: true }));
    await deliver(w, txn()); // Paymob re-sends the same transaction id with the final result
    expect(w.orders["order-A"]).toMatchObject({ status: "PAID", paymobTransactionId: "900001" });
    expect(w.variants.v1.stock).toBe(4);
  });

  it("PAY-WH-13 a definitive failure of a matching transaction keeps the order pending and releases nothing (P2-A-001)", async () => {
    const w = world();
    await deliver(w, txn({ success: false, error_occured: true }));
    expect(w.orders["order-A"].status).toBe("PENDING");
    expect(w.variants.v1.stock).toBe(4); // still reserved for the customer's retry
    expect(w.events).toEqual(expect.arrayContaining(["payment.failed"]));
    // the retry on the same session pays the still-pending order
    await deliver(w, txn({ id: 900002 }));
    expect(w.orders["order-A"]).toMatchObject({ status: "PAID", paymobTransactionId: "900002" });
    expect(w.variants.v1.stock).toBe(4);
  });

  it("PAY-WH-14 a failed transaction re-pointed at someone else's order cannot cancel it", async () => {
    const w = world();
    const failedA = txn({ success: false });
    await deliver(
      w,
      { ...failedA, special_reference: "order-B", order: { ...failedA.order, merchant_order_id: "order-B" } },
      w.paymob.calculateHmac({ obj: failedA }),
    );
    expect(w.orders["order-B"].status).toBe("PENDING");
    expect(w.variants.v1.stock).toBe(4);
  });

  it("PAY-WH-15 a failed attempt after the order was paid changes nothing", async () => {
    const w = world();
    await deliver(w, txn());
    const r = await deliver(w, txn({ id: 900003, success: false }));
    expect(r).toMatchObject({ message: "Failed attempt ignored; order is not pending." });
    expect(w.orders["order-A"].status).toBe("PAID");
    expect(w.events.filter((e) => e === "payment.failed")).toHaveLength(0);
  });

  it("PAY-WH-16 money for an expired order is flagged for review, not marked paid", async () => {
    const w = world();
    w.orders["order-A"].status = "EXPIRED";
    const r = await deliver(w, txn());
    expect(r).toMatchObject({ message: "Payment received for a closed order; flagged for manual review." });
    expect(w.orders["order-A"]).toMatchObject({
      status: "EXPIRED",
      paymentStatus: PaymentStatus.PENDING,
      paymobTransactionId: "900001",
    });
    expect(w.audit).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "payment.received_for_closed_order" })]),
    );
    void OrderStatus;
  });
});

/** The same signed payload as `txn()` with only the UNSIGNED references changed (the HMAC stays valid). */
const retargeted = (base: Row, ref: string) => ({
  ...base,
  special_reference: ref,
  order: { ...base.order, merchant_order_id: ref },
});
const untouched = (w: ReturnType<typeof world>, ...ids: string[]) =>
  ids.forEach((id) =>
    expect(w.orders[id]).toMatchObject({ status: "PENDING", paymentStatus: "PENDING", paymobTransactionId: null }),
  );

describe("Paymob order association (C-01, Phase 5B): the signed order id decides, references only cross-check", () => {
  it("PAY-ASSOC-A same-total SUCCESS re-pointed at another pending order pays neither order, and the genuine delivery still pays only its own", async () => {
    const w = world();
    const genuine = txn(); // 100.00 EGP for order-A (Paymob order 777001)
    const hmac = w.paymob.calculateHmac({ obj: genuine });
    const forged = retargeted(genuine, "order-C"); // order-C has the SAME total (100.00) and its own Paymob order id
    expect(w.paymob.calculateHmac({ obj: forged })).toBe(hmac); // the reference is really unsigned
    const r = await deliver(w, forged, hmac);
    expect(r).toMatchObject({ rejected: "unsigned_reference_mismatch", orderId: "order-A" });
    untouched(w, "order-A", "order-C"); // nothing paid, nothing marked
    expect(w.processed.size).toBe(0); // the forgery did not consume the transaction id
    expect(w.events).toEqual([]);
    expect(w.audit).toEqual([
      expect.objectContaining({
        action: "payment.paymob_webhook_rejected",
        entityId: "order-A",
        changes: expect.objectContaining({ reason: "unsigned_reference_mismatch" }),
      }),
    ]);
    // the legitimate association is recoverable: Paymob's own delivery pays order-A, and only order-A
    await deliver(w, genuine, hmac);
    expect(w.orders["order-A"]).toMatchObject({ status: "PAID", paymobTransactionId: "900001" });
    untouched(w, "order-C");
  });

  it("PAY-ASSOC-A2 each unsigned field on its own (special_reference, order.merchant_order_id, merchant_order_id) cannot redirect the payment", async () => {
    const genuine = txn({ special_reference: undefined, order: { id: 777001 } });
    for (const forged of [
      { ...genuine, special_reference: "order-C" },
      { ...genuine, order: { id: 777001, merchant_order_id: "order-C" } },
      { ...genuine, merchant_order_id: "order-C" },
      { ...genuine, special_reference: "order-A", merchant_order_id: "order-C" }, // one honest, one hostile
    ]) {
      const w = world();
      const r = await deliver(w, forged, w.paymob.calculateHmac({ obj: genuine }));
      expect(r).toMatchObject({ rejected: "unsigned_reference_mismatch" });
      untouched(w, "order-A", "order-C");
    }
  });

  it("PAY-ASSOC-A3 a reference may name the order by id or by order number, or be absent (the signed id still decides)", async () => {
    for (const obj of [
      txn({ special_reference: "RIV-A", order: { id: 777001, merchant_order_id: "RIV-A" } }),
      txn({ special_reference: undefined, order: { id: 777001 } }),
    ]) {
      const w = world();
      await deliver(w, obj);
      expect(w.orders["order-A"].status).toBe("PAID");
      untouched(w, "order-C");
    }
  });

  it("PAY-ASSOC-B same-total FAILED transaction re-pointed at another pending order cancels neither and releases no stock", async () => {
    const w = world();
    const failedA = txn({ success: false, error_occured: true });
    const hmac = w.paymob.calculateHmac({ obj: failedA });
    const r = await deliver(w, retargeted(failedA, "order-C"), hmac);
    expect(r).toMatchObject({ rejected: "unsigned_reference_mismatch" });
    untouched(w, "order-A", "order-C");
    expect(w.variants.v1.stock).toBe(4);
    expect(w.events).toEqual([]);
    expect(w.processed.size).toBe(0);
    // the genuine failure is recorded for order-A alone (P2-A-001: it stays pending for a retry)
    await deliver(w, failedA, hmac);
    expect(w.events).toEqual(["payment.failed"]);
    expect(w.orders["order-A"].status).toBe("PENDING");
    expect(w.orders["order-C"].status).toBe("PENDING");
    expect(w.variants.v1.stock).toBe(4);
  });

  it("PAY-ASSOC-C a validly signed payload whose order id matches no stored Paymob order id changes nothing, with no fallback to the reference", async () => {
    const w = world();
    const stranger = txn({ order: { id: 999999, merchant_order_id: "order-A" }, special_reference: "order-A" });
    const r = await deliver(w, stranger);
    expect(r).toMatchObject({ rejected: "signed_order_not_associated", eventType: "TRANSACTION" });
    untouched(w, "order-A", "order-B", "order-C");
    expect(w.processed.size).toBe(0);
    expect(w.events).toEqual([]);
    expect(w.variants.v1.stock).toBe(4);
    expect(w.audit).toEqual([
      expect.objectContaining({
        action: "payment.paymob_callback_unassociated",
        entityType: "PaymobTransaction",
        entityId: "900001",
        changes: expect.objectContaining({
          reason: "signed_order_not_associated",
          signedOrderId: "999999",
          transactionId: "900001",
        }),
      }),
    ]);
    // a failed transaction in the same situation does not cancel the referenced order either
    const f = world();
    await deliver(f, txn({ success: false, error_occured: true, order: { id: 999999, merchant_order_id: "order-A" } }));
    untouched(f, "order-A");
    expect(f.variants.v1.stock).toBe(4);
  });

  it.each([
    ["no order at all", undefined],
    ["an empty order object", {}],
    ["a null id", { id: null }],
    ["an empty id", { id: "" }],
    ["a blank id", { id: "   " }],
    ["a zero id", { id: 0 }],
    ["a negative id", { id: -5 }],
    ["a fractional id", { id: 7.5 }],
    ["an unsafe integer", { id: 2 ** 60 }],
    ["a boolean id", { id: true }],
    ["an object id", { id: { a: 1 } }],
    ["an array id", { id: [777001] }],
    ["an id with markup", { id: "77<7>" }],
    ["an over-long id", { id: "9".repeat(65) }],
  ])(
    "PAY-ASSOC-D a validly signed payload with %s is unusable: nothing changes, no fallback to the reference",
    async (_label, order) => {
      const w = world();
      const r = await deliver(w, txn({ order, special_reference: "order-A" }));
      expect(r).toMatchObject({ rejected: "signed_order_id_invalid" });
      untouched(w, "order-A", "order-B", "order-C");
      expect(w.processed.size).toBe(0);
      expect(w.events).toEqual([]);
      expect(w.variants.v1.stock).toBe(4);
    },
  );

  it("PAY-ASSOC-D2 the signed id may arrive as a number or as digits in a string; both mean the same stored id", async () => {
    for (const id of [777001, "777001", " 777001 "]) {
      const w = world();
      await deliver(w, txn({ order: { id } }));
      expect(w.orders["order-A"].status).toBe("PAID");
    }
  });

  it("PAY-ASSOC-E a legacy order (no stored Paymob order id) is never paid or cancelled through its unsigned reference; it is flagged for a person", async () => {
    const w = world();
    w.orders["order-A"].paymobOrderId = null; // created before the secure association
    const paid = await deliver(w, txn());
    expect(paid).toMatchObject({ rejected: "signed_order_not_associated" });
    untouched(w, "order-A", "order-C");
    expect(w.processed.size).toBe(0);
    expect(w.events).toEqual([]);
    expect(w.audit).toEqual([
      expect.objectContaining({
        action: "payment.paymob_callback_unassociated",
        entityType: "PaymobTransaction",
        changes: expect.objectContaining({
          legacyCandidate: { orderId: "order-A", orderNumber: "RIV-A", status: "PENDING" },
        }),
      }),
      expect.objectContaining({
        action: "payment.paymob_callback_needs_manual_review",
        entityType: "Order",
        entityId: "order-A",
        changes: expect.objectContaining({ reason: "legacy_order_without_paymob_order_id", transactionId: "900001" }),
      }),
    ]);
    // Paymob retries the same delivery: no second entry for the same transaction or order
    await deliver(w, txn());
    expect(w.audit).toHaveLength(2);
    // a failure for the legacy order does not cancel it or release its stock
    const f = world();
    f.orders["order-A"].paymobOrderId = null;
    await deliver(f, txn({ success: false, error_occured: true }));
    untouched(f, "order-A");
    expect(f.variants.v1.stock).toBe(4);
    expect(f.audit.map((a) => a.action)).toEqual(["payment.paymob_callback_unassociated"]); // no order flag for a failure
  });

  it("PAY-ASSOC-E2 a payload that does not fit the legacy order (amount) is not even flagged on that order", async () => {
    const w = world();
    w.orders["order-A"].paymobOrderId = null;
    await deliver(w, txn({ amount_cents: 7777 }));
    expect(w.audit.map((a) => a.action)).toEqual(["payment.paymob_callback_unassociated"]);
    untouched(w, "order-A");
  });

  it("PAY-ASSOC-F an unassociated delivery never blocks the later genuine one once the association exists", async () => {
    const w = world();
    w.orders["order-A"].paymobOrderId = null;
    await deliver(w, txn());
    expect(w.processed.size).toBe(0);
    w.orders["order-A"].paymobOrderId = "777001"; // the association is corrected
    await deliver(w, txn());
    expect(w.orders["order-A"]).toMatchObject({ status: "PAID", paymobTransactionId: "900001" });
  });

  it("PAY-ASSOC-G a genuine delivery racing hostile copies with other references: one payment, no other order touched, one event", async () => {
    const w = world();
    const genuine = txn();
    const hmac = w.paymob.calculateHmac({ obj: genuine });
    const results = await Promise.all([
      deliver(w, genuine, hmac),
      deliver(w, retargeted(genuine, "order-C"), hmac),
      deliver(w, retargeted(genuine, "order-B"), hmac),
      deliver(w, genuine, hmac),
      deliver(w, retargeted(genuine, "order-C"), hmac),
    ]);
    expect(w.orders["order-A"]).toMatchObject({ status: "PAID", paymobTransactionId: "900001" });
    untouched(w, "order-B", "order-C");
    expect(w.events.filter((e) => e === "payment.succeeded")).toHaveLength(1);
    expect(results.filter((r: any) => r.rejected === "unsigned_reference_mismatch")).toHaveLength(3); // the three hostile copies
    expect(w.processed.size).toBe(1);
  });

  it("PAY-ASSOC-G2 the same transaction cannot pay two orders: after order-A is paid, a copy aimed at order-C changes nothing", async () => {
    const w = world();
    const genuine = txn();
    const hmac = w.paymob.calculateHmac({ obj: genuine });
    await deliver(w, genuine, hmac);
    await deliver(w, retargeted(genuine, "order-C"), hmac);
    untouched(w, "order-C");
    expect(w.events.filter((e) => e === "payment.succeeded")).toHaveLength(1);
  });

  it("PAY-ASSOC-H cancelled and expired orders found by their signed id are only flagged, never paid; a mismatching reference is refused first", async () => {
    for (const status of ["CANCELLED", "EXPIRED"]) {
      const w = world();
      w.orders["order-A"].status = status;
      const r = await deliver(w, txn());
      expect(r).toMatchObject({ message: "Payment received for a closed order; flagged for manual review." });
      expect(w.orders["order-A"]).toMatchObject({ status, paymentStatus: "PENDING" });
      const w2 = world();
      w2.orders["order-A"].status = status;
      expect(await deliver(w2, retargeted(txn(), "order-C"))).toMatchObject({
        rejected: "unsigned_reference_mismatch",
      });
      expect(w2.orders["order-A"].paymobTransactionId).toBeNull();
    }
  });

  it.each(["", "false", "FALSE", "True", "TRUE", "1", "yes", "on", " "])(
    "PAY-ASSOC-I the gate is closed for PAYMOB_CARD_PAYMENTS_ENABLED=%j: a signed delivery is refused with 503 and nothing is read or written",
    async (value) => {
      const w = world();
      process.env.PAYMOB_CARD_PAYMENTS_ENABLED = value;
      try {
        await expect(deliver(w, txn())).rejects.toMatchObject({
          response: { code: "PAYMOB_CARD_PAYMENTS_DISABLED" },
          status: 503,
        });
      } finally {
        process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
      }
      untouched(w, "order-A");
      expect(w.processed.size).toBe(0);
      expect(w.audit).toEqual([]);
      expect(w.events).toEqual([]);
    },
  );

  it("PAY-ASSOC-I2 with the gate unset the webhook is still refused; an invalid signature is refused first (400, not 503)", async () => {
    const w = world();
    delete process.env.PAYMOB_CARD_PAYMENTS_ENABLED;
    try {
      await expect(deliver(w, txn())).rejects.toMatchObject({ status: 503 });
      await expect(deliver(w, txn(), "0".repeat(128))).rejects.toThrow("Webhook verification failed");
    } finally {
      process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
    }
  });
});
