import { BadRequestException } from "@nestjs/common";
import { OrderStatus, PaymentStatus, ProductStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";

describe("OrdersService.createManual", () => {
  let service: OrdersService;
  let prisma: any;
  let audit: any;

  const variant = {
    id: "variant_00001",
    price: "300",
    isAvailable: true,
    product: { status: ProductStatus.ACTIVE, deletedAt: null },
  };

  const base = {
    channel: "WHATSAPP" as const,
    customerName: "منى أحمد",
    shippingPhone: "01012345678",
    items: [{ productVariantId: "variant_00001", quantity: 2 }],
  };

  beforeEach(() => {
    prisma = {
      order: {
        create: jest.fn().mockImplementation(async ({ data }) => ({
          id: "o1",
          items: [],
          ...data,
        })),
      },
      productVariant: {
        findMany: jest.fn().mockResolvedValue([variant]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn((cb) => cb(prisma)),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined), recordStrict: jest.fn().mockResolvedValue(undefined) };
    service = new OrdersService(prisma, audit, undefined as any);
  });

  it("creates a confirmed unpaid order with staff shipping fee and discount", async () => {
    const order: any = await service.createManual({ ...base, shippingFee: 50, discount: 100 }, "admin1");
    const data = prisma.order.create.mock.calls[0][0].data;
    expect(data.subtotal).toBe("600");
    expect(data.discount).toBe("100");
    expect(data.totalAmount).toBe("550");
    expect(data.status).toBe(OrderStatus.CONFIRMED);
    expect(data.paymentStatus).toBe(PaymentStatus.PENDING);
    expect(data.channel).toBe("WHATSAPP");
    expect(data.shippingPhone).toBe("+201012345678");
    expect(order.orderNumber).toMatch(/^RIV-/);
    // RIV-REV-028: the audit entry is complete and is written inside the order's transaction
    expect(audit.recordStrict).toHaveBeenCalledTimes(1);
    const [entry, db] = audit.recordStrict.mock.calls[0];
    expect(db).toBe(prisma);
    expect(entry).toMatchObject({
      userId: "admin1",
      action: "order.create_manual",
      entityType: "Order",
      changes: {
        channel: "WHATSAPP",
        status: OrderStatus.CONFIRMED,
        paymentMethod: "COD",
        paymentStatus: PaymentStatus.PENDING,
        recordedAsPaid: false,
        subtotal: "600",
        discount: "100",
        shippingFee: "50",
        totalAmount: "550",
        customer: { name: expect.any(String), phoneLast4: "5678", hasEmail: expect.any(Boolean) },
      },
    });
    expect(entry.changes.items.length).toBeGreaterThan(0);
    expect(entry.changes.stockDecremented.length).toBe(entry.changes.items.length);
    expect(JSON.stringify(entry)).not.toContain("+201012345678"); // the full phone number is not copied into the audit log
  });

  it("RIV-REV-028: an audit write failure rolls the whole manual order back (no unaudited order, no stock taken)", async () => {
    audit.recordStrict.mockRejectedValueOnce(new Error("audit store unavailable"));
    await expect(service.createManual(base, "admin1")).rejects.toThrow("audit store unavailable");
  });

  it("records the paid flag in the audit entry", async () => {
    await service.createManual({ ...base, paid: true }, "admin1");
    expect(audit.recordStrict.mock.calls[0][0].changes).toMatchObject({ recordedAsPaid: true });
  });

  it("marks the order paid when the money was already received", async () => {
    await service.createManual({ ...base, paid: true }, "admin1");
    const data = prisma.order.create.mock.calls[0][0].data;
    expect(data.status).toBe(OrderStatus.CONFIRMED);
    expect(data.paymentMethod).toBe("COD");
    expect(data.paymentStatus).toBe(PaymentStatus.PAID);
  });

  it("never lets the discount exceed the subtotal", async () => {
    await service.createManual({ ...base, discount: 9999 }, "admin1");
    const data = prisma.order.create.mock.calls[0][0].data;
    expect(data.discount).toBe("600");
    expect(data.totalAmount).toBe("0");
  });

  it("rejects when stock is not enough", async () => {
    prisma.productVariant.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.createManual(base, "admin1")).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.order.create).not.toHaveBeenCalled();
  });

  it("rejects an invalid phone number", async () => {
    await expect(service.createManual({ ...base, shippingPhone: "123" }, "admin1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("rejects duplicate variants", async () => {
    await expect(
      service.createManual({ ...base, items: [base.items[0], base.items[0]] }, "admin1"),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // RIV-REV-029 replaced the former expectation ("cancel rewrites PAID to REFUNDED and returns the stock"): cancelling
  // is not a cash return, so the payment status is never rewritten as a side effect and a paid order is not cancelled here.
  it("cancelling an UNPAID COD/manual order returns stock and never touches the payment status", async () => {
    const tx: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue({ couponId: null }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      coupon: { updateMany: jest.fn() },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([{ productVariantId: "v1", quantity: 2 }]),
      },
      productVariant: { update: jest.fn().mockResolvedValue({}) },
    };
    const ok = await service.cancelCodOrderInTransaction(tx, "o1", OrderStatus.CANCELLED, "admin1");
    expect(ok).toBe(true);
    expect(tx.order.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.order.updateMany.mock.calls[0][0].where.paymentStatus).toEqual({ not: PaymentStatus.PAID });
    expect(tx.order.updateMany.mock.calls[0][0].data).not.toHaveProperty("paymentStatus");
    expect(tx.productVariant.update).toHaveBeenCalledWith({
      where: { id: "v1" },
      data: { stock: { increment: 2 } },
    });
  });

  it("refuses to cancel a PAID COD/manual order and releases nothing", async () => {
    const tx: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue({ status: OrderStatus.CONFIRMED, paymentStatus: PaymentStatus.PAID }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      coupon: { updateMany: jest.fn() },
      orderItem: { findMany: jest.fn() },
      productVariant: { update: jest.fn() },
    };
    await expect(service.cancelCodOrderInTransaction(tx, "o1", OrderStatus.CANCELLED, "admin1")).rejects.toMatchObject({
      response: expect.objectContaining({ code: "PAID_ORDER_CANCEL_REQUIRES_REFUND_RECORD" }),
    });
    expect(tx.productVariant.update).not.toHaveBeenCalled();
    expect(tx.coupon.updateMany).not.toHaveBeenCalled();
  });
});
