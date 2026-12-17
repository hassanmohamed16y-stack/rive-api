import { ConflictException, NotFoundException } from "@nestjs/common";
import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";

function setup(order: any, refundCount = 0) {
  const tx: any = {
    order: { findFirst: jest.fn().mockResolvedValue(order) },
    orderItem: {
      findMany: jest.fn().mockResolvedValue([
        { productVariantId: "v1", quantity: 2 },
        { productVariantId: "v2", quantity: 1 },
      ]),
    },
    productVariant: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    coupon: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    refund: { count: jest.fn().mockResolvedValue(refundCount) },
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const prisma: any = {
    $transaction: jest.fn((cb: any) => cb(tx)),
  };
  const auditLogService = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  };
  const service = new OrdersService(prisma, auditLogService as any);
  return { service, tx, auditLogService };
}

const baseOrder = {
  id: "o1",
  orderNumber: "RIV-1",
  couponId: "c1",
  totalAmount: "100.00",
  paymentStatus: PaymentStatus.PENDING,
  paymobTransactionId: null,
};

describe("OrdersService.deleteOrderPermanently", () => {
  it("returns held stock and the coupon use, then hard-deletes a pending order", async () => {
    const { service, tx, auditLogService } = setup({
      ...baseOrder,
      status: OrderStatus.PENDING,
    });

    await expect(service.deleteOrderPermanently("o1", "admin-1")).resolves.toEqual({
      id: "o1",
      deleted: true,
    });

    expect(tx.productVariant.updateMany).toHaveBeenCalledWith({
      where: { id: "v1" },
      data: { stock: { increment: 2 } },
    });
    expect(tx.productVariant.updateMany).toHaveBeenCalledWith({
      where: { id: "v2" },
      data: { stock: { increment: 1 } },
    });
    expect(tx.coupon.updateMany).toHaveBeenCalledTimes(1);
    const [sqlParts, id] = tx.$executeRaw.mock.calls[0];
    expect(sqlParts.join("?")).toBe('DELETE FROM "Order" WHERE "id" = ?');
    expect(id).toBe("o1");
    expect(auditLogService.recordStrict).toHaveBeenCalledWith(
      expect.objectContaining({ action: "order.delete", entityId: "o1" }),
      expect.anything(), // written in the delete's own transaction (RIV-REV-040)
    );
  });

  it("RIV-REV-040: the audit row is written in the same transaction; if it fails the whole delete fails (no unaudited delete)", async () => {
    const { service, auditLogService } = setup({ ...baseOrder, status: OrderStatus.PENDING });
    auditLogService.recordStrict.mockRejectedValueOnce(new Error("audit store unavailable"));
    await expect(service.deleteOrderPermanently("o1", "admin-1")).rejects.toThrow("audit store unavailable");
  });

  it("does not touch stock for cancelled or shipped orders", async () => {
    for (const status of [OrderStatus.CANCELLED, OrderStatus.SHIPPED]) {
      const { service, tx } = setup({ ...baseOrder, status });
      await service.deleteOrderPermanently("o1");
      expect(tx.productVariant.updateMany).not.toHaveBeenCalled();
      expect(tx.coupon.updateMany).not.toHaveBeenCalled();
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    }
  });

  it("throws not found for a missing order", async () => {
    const { service, tx } = setup(null);
    await expect(service.deleteOrderPermanently("missing")).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  // RIV-REV-025: a paid order is a financial record; deleting it must not return stock or the coupon with no refund.
  it.each([
    ["PAID payment status", { status: OrderStatus.CONFIRMED, paymentStatus: PaymentStatus.PAID }],
    ["PAID order status", { status: OrderStatus.PAID, paymentStatus: PaymentStatus.PAID }],
    ["PROCESSING but paid", { status: OrderStatus.PROCESSING, paymentStatus: PaymentStatus.PAID }],
    ["REFUNDED order", { status: OrderStatus.REFUNDED, paymentStatus: PaymentStatus.REFUNDED }],
    ["REFUNDED payment", { status: OrderStatus.CANCELLED, paymentStatus: PaymentStatus.REFUNDED }],
    [
      "card transaction on record",
      { status: OrderStatus.PENDING, paymentStatus: PaymentStatus.PENDING, paymobTransactionId: "t1" },
    ],
  ])("refuses to delete: %s - no stock, coupon, delete or audit side effect", async (_name, fields) => {
    const { service, tx, auditLogService } = setup({ ...baseOrder, ...fields });
    await expect(service.deleteOrderPermanently("o1", "admin-1")).rejects.toBeInstanceOf(ConflictException);
    expect(tx.productVariant.updateMany).not.toHaveBeenCalled();
    expect(tx.coupon.updateMany).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(auditLogService.recordStrict).not.toHaveBeenCalled();
  });

  it("refuses an order that has refund records", async () => {
    const { service, tx } = setup({ ...baseOrder, status: OrderStatus.CANCELLED }, 1);
    await expect(service.deleteOrderPermanently("o1")).rejects.toBeInstanceOf(ConflictException);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("still deletes unpaid PENDING, CONFIRMED and PROCESSING orders and returns their stock", async () => {
    for (const status of [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING]) {
      const { service, tx } = setup({ ...baseOrder, status });
      await expect(service.deleteOrderPermanently("o1")).resolves.toEqual({ id: "o1", deleted: true });
      expect(tx.productVariant.updateMany).toHaveBeenCalledTimes(2);
    }
  });
});
