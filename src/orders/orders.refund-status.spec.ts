/**
 * BL-01: a generic order-status change must never "refund" a card payment. The real
 * OrdersService.transitionStatus runs over a small stateful fake database; the refund lifecycle
 * itself is tested in paymob.refund-journal.spec.ts and on PostgreSQL in phase2c.db-refund-lifecycle.
 */
import { ConflictException } from "@nestjs/common";
import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";

type Row = {
  id: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod;
  updatedById?: string | null;
};

function build(rows: Row[]) {
  const orders = new Map(rows.map((r) => [r.id, { ...r }]));
  const matches = (o: any, where: any) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === "object" && "in" in (v as any) ? (v as any).in.includes(o[k]) : o[k] === v,
    );
  const order = {
    findUnique: jest.fn(async ({ where }: any) => (orders.has(where.id) ? { ...orders.get(where.id)! } : null)),
    findUniqueOrThrow: jest.fn(async ({ where }: any) => ({ ...orders.get(where.id)!, items: [] })),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const o = orders.get(where.id);
      if (!o || !matches(o, where)) return { count: 0 };
      Object.assign(o, data);
      return { count: 1 };
    }),
  };
  const tx = { order };
  const prisma: any = { order, $transaction: jest.fn(async (fn: any) => fn(tx)) };
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  };
  const service = new OrdersService(prisma, audit as any);
  return { service, orders, audit, order };
}

const card = (status: OrderStatus, paymentStatus: PaymentStatus = PaymentStatus.PAID): Row => ({
  id: "card-1",
  status,
  paymentStatus,
  paymentMethod: PaymentMethod.ONLINE,
});

describe("BL-01 generic status change to REFUNDED", () => {
  it.each([OrderStatus.PAID, OrderStatus.SHIPPED, OrderStatus.DELIVERED])(
    "a card order in %s cannot be set to REFUNDED; nothing changes and nothing is audited",
    async (status) => {
      const w = build([card(status)]);
      const attempt = w.service.transitionStatus("card-1", OrderStatus.REFUNDED, "admin-1");
      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(w.service.transitionStatus("card-1", OrderStatus.REFUNDED, "admin-1")).rejects.toMatchObject({
        response: { code: "REFUND_REQUIRES_REFUND_ACTION" },
        message: expect.stringMatching(/Refund action/),
      });
      expect(w.orders.get("card-1")).toMatchObject({ status, paymentStatus: PaymentStatus.PAID });
      expect(w.order.updateMany).not.toHaveBeenCalled();
      expect(w.audit.record).not.toHaveBeenCalled();
    },
  );

  it("the rule holds without an acting admin too (system / agent callers)", async () => {
    const w = build([card(OrderStatus.DELIVERED)]);
    await expect(w.service.transitionStatus("card-1", OrderStatus.REFUNDED)).rejects.toMatchObject({
      response: { code: "REFUND_REQUIRES_REFUND_ACTION" },
    });
  });

  it.each([PaymentMethod.COD, PaymentMethod.INSTAPAY, PaymentMethod.VODAFONE_CASH])(
    "a received %s payment can be recorded as refunded: status and paymentStatus change together, audited",
    async (paymentMethod) => {
      const w = build([{ id: "o1", status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID, paymentMethod }]);
      const after = await w.service.transitionStatus("o1", OrderStatus.REFUNDED, "admin-1");
      expect(after).toMatchObject({ status: OrderStatus.REFUNDED, paymentStatus: PaymentStatus.REFUNDED });
      expect(w.orders.get("o1")).toMatchObject({
        status: OrderStatus.REFUNDED,
        paymentStatus: PaymentStatus.REFUNDED,
        updatedById: "admin-1",
      });
      expect(w.audit.recordStrict).toHaveBeenCalledWith(
        expect.objectContaining({ action: "order.status-transition", changes: { from: "DELIVERED", to: "REFUNDED" } }),
        expect.anything(),
      );
      expect(w.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "order.manual-refund-recorded",
          changes: expect.objectContaining({ paymentMethod, paymentStatus: { from: "PAID", to: "REFUNDED" } }),
        }),
      );
    },
  );

  it("a cash-on-delivery order whose cash was never collected cannot be marked refunded", async () => {
    const w = build([
      {
        id: "cod-1",
        status: OrderStatus.SHIPPED,
        paymentStatus: PaymentStatus.PENDING,
        paymentMethod: PaymentMethod.COD,
      },
    ]);
    await expect(w.service.transitionStatus("cod-1", OrderStatus.REFUNDED, "admin-1")).rejects.toMatchObject({
      response: { code: "REFUND_NOT_ALLOWED" },
      message: "Only an order whose payment was received can be marked refunded",
    });
    expect(w.orders.get("cod-1")).toMatchObject({ status: OrderStatus.SHIPPED, paymentStatus: PaymentStatus.PENDING });
  });

  it("an order whose status changed meanwhile is not overwritten (compare-and-set)", async () => {
    const w = build([
      {
        id: "cod-2",
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        paymentMethod: PaymentMethod.COD,
      },
    ]);
    // another admin moves it between the read and the write
    w.order.findUnique.mockImplementationOnce(async () => ({ ...w.orders.get("cod-2")!, status: OrderStatus.SHIPPED }));
    await expect(w.service.transitionStatus("cod-2", OrderStatus.REFUNDED, "admin-1")).rejects.toMatchObject({
      response: { code: "REFUND_NOT_ALLOWED" },
      message: "Order status changed meanwhile; reload and try again",
    });
    expect(w.orders.get("cod-2")).toMatchObject({ status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID });
  });

  it("transitions the map never allowed stay refused (e.g. PENDING -> REFUNDED, REFUNDED -> PAID)", async () => {
    const w = build([
      { id: "p", status: OrderStatus.PENDING, paymentStatus: PaymentStatus.PENDING, paymentMethod: PaymentMethod.COD },
      {
        id: "r",
        status: OrderStatus.REFUNDED,
        paymentStatus: PaymentStatus.REFUNDED,
        paymentMethod: PaymentMethod.ONLINE,
      },
    ]);
    await expect(w.service.transitionStatus("p", OrderStatus.REFUNDED, "admin-1")).rejects.toThrow(
      "Cannot transition order from PENDING to REFUNDED",
    );
    await expect(w.service.transitionStatus("r", OrderStatus.PAID, "admin-1")).rejects.toThrow(
      "Cannot transition order from REFUNDED to PAID",
    );
  });

  it("other status changes of a card order still work (PAID -> SHIPPED -> DELIVERED)", async () => {
    const w = build([card(OrderStatus.PAID)]);
    await expect(w.service.transitionStatus("card-1", OrderStatus.SHIPPED, "admin-1")).resolves.toMatchObject({
      status: OrderStatus.SHIPPED,
    });
    await expect(w.service.transitionStatus("card-1", OrderStatus.DELIVERED, "admin-1")).resolves.toMatchObject({
      status: OrderStatus.DELIVERED,
    });
    expect(w.orders.get("card-1")!.paymentStatus).toBe(PaymentStatus.PAID);
  });
});
