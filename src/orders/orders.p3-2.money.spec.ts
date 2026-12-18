/**
 * Phase 3 batch 3.2 (money) - order-side findings:
 *   P2b-S1-003  REFUNDED through PATCH status needs orders.refund
 *   P2-A-010    the shipping address is locked once the order is paid / shipped / delivered
 *   P2-C-001    payment proof: compare-and-set BEFORE the upload; never replaced once the order moved on
 */
import { hashGuestToken } from "../common/utils/order-ownership";
import { ForbiddenException } from "@nestjs/common";
import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { AdminOrdersController } from "./admin-orders.controller";
import { OrdersService } from "./orders.service";

describe("P2b-S1-003 REFUNDED through PATCH :id/status needs orders.refund", () => {
  const ordersService = { transitionStatus: jest.fn().mockResolvedValue({ id: "o1", status: OrderStatus.REFUNDED }) };
  const controller = new AdminOrdersController(ordersService as never, {} as never, {} as never, {} as never);
  const as = (roleName: string, permissions: string[]) => ({ user: { id: "u1", roleName, permissions } }) as never;

  beforeEach(() => ordersService.transitionStatus.mockClear());

  it("refuses REFUNDED for a staff member who only has orders.update_status", async () => {
    await expect(
      controller.updateStatus("o1", { status: OrderStatus.REFUNDED }, as("custom", ["orders.update_status"])),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ordersService.transitionStatus).not.toHaveBeenCalled();
  });

  it("allows REFUNDED with orders.refund, and for full_admin", async () => {
    await controller.updateStatus(
      "o1",
      { status: OrderStatus.REFUNDED },
      as("custom", ["orders.update_status", "orders.refund"]),
    );
    await controller.updateStatus("o1", { status: OrderStatus.REFUNDED }, as("full_admin", []));
    expect(ordersService.transitionStatus).toHaveBeenCalledTimes(2);
  });

  it("other statuses still need only orders.update_status (the route guard)", async () => {
    await controller.updateStatus("o1", { status: OrderStatus.SHIPPED }, as("custom", ["orders.update_status"]));
    expect(ordersService.transitionStatus).toHaveBeenCalledWith("o1", OrderStatus.SHIPPED, "u1");
  });
});

describe("P2-A-010 shipping address lock", () => {
  const base = {
    id: "o1",
    orderNumber: "RIV-1",
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    paymentMethod: PaymentMethod.COD,
    shippingAddress: "old address",
  };
  let prisma: any;
  let audit: any;
  let service: OrdersService;
  beforeEach(() => {
    prisma = {
      order: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: "o1" }),
      },
    };
    audit = { record: jest.fn().mockResolvedValue(undefined), recordStrict: jest.fn() };
    service = new OrdersService(prisma, audit);
  });

  it.each([
    ["SHIPPED", { status: OrderStatus.SHIPPED }],
    ["DELIVERED", { status: OrderStatus.DELIVERED }],
    ["PAID (status)", { status: OrderStatus.PAID, paymentStatus: PaymentStatus.PAID }],
    ["paid payment on a confirmed order", { status: OrderStatus.CONFIRMED, paymentStatus: PaymentStatus.PAID }],
  ])("refuses an address change on a %s order without the explicit permission", async (_l, over) => {
    prisma.order.findUnique.mockResolvedValue({ ...base, ...over });
    await expect(service.updateShipping("o1", { shippingAddress: "new address" }, "u1")).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it("allows it with the explicit permission and audits old and new address under a dedicated action", async () => {
    prisma.order.findUnique.mockResolvedValue({ ...base, status: OrderStatus.SHIPPED });
    await service.updateShipping("o1", { shippingAddress: "new address" }, "u1", { mayEditLockedAddress: true });
    expect(prisma.order.update).toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "order.shipping-address-changed-after-lock",
        changes: expect.objectContaining({
          shippingAddress: { from: "old address", to: "new address" },
          orderStatus: OrderStatus.SHIPPED,
        }),
      }),
    );
  });

  it("tracking details can still be set on a shipped order, and an open order's address stays editable", async () => {
    prisma.order.findUnique.mockResolvedValue({ ...base, status: OrderStatus.SHIPPED });
    await service.updateShipping("o1", { trackingNumber: "T1" }, "u1");
    prisma.order.findUnique.mockResolvedValue({ ...base });
    await service.updateShipping("o1", { shippingAddress: "new address" }, "u1");
    expect(prisma.order.update).toHaveBeenCalledTimes(2);
  });

  it("re-sending the same address on a locked order is not a change", async () => {
    prisma.order.findUnique.mockResolvedValue({ ...base, status: OrderStatus.DELIVERED });
    await service.updateShipping("o1", { shippingAddress: "old address", trackingNumber: "T2" }, "u1");
    expect(prisma.order.update).toHaveBeenCalled();
  });
});

describe("P2-C-001 payment proof upload", () => {
  const file = { buffer: Buffer.from("x"), mimetype: "image/png", size: 1, originalname: "s.png" } as never;
  const guest = { guestAccessToken: "tok" };
  const order = (over: Record<string, unknown> = {}) => ({
    id: "o1",
    orderNumber: "RIV-1",
    userId: null,
    guestAccessTokenHash: hashGuestToken("tok"),
    guestAccessTokenExpiresAt: new Date(Date.now() + 86_400_000),
    paymentMethod: PaymentMethod.INSTAPAY,
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    paymentProofUrl: null,
    paymentProofAt: null,
    totalAmount: 650,
    customerName: "Mona",
    ...over,
  });
  let prisma: any;
  let upload: any;
  let service: OrdersService;
  beforeEach(() => {
    prisma = { order: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    upload = {
      uploadPrivateImage: jest.fn().mockResolvedValue({ ref: "cloudinary-private:p/new.jpg" }),
      deletePrivateImage: jest.fn().mockResolvedValue(true),
    };
    service = new OrdersService(
      prisma,
      { record: jest.fn(), recordStrict: jest.fn() } as never,
      undefined,
      undefined,
      upload,
      { notify: jest.fn(), draft: jest.fn() } as never,
    );
  });

  it("claims the order with a compare-and-set BEFORE sending the file to the storage provider", async () => {
    prisma.order.findUnique.mockResolvedValue(order());
    prisma.order.updateMany.mockResolvedValueOnce({ count: 0 }); // paid / expired between read and upload
    await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toThrow();
    expect(upload.uploadPrivateImage).not.toHaveBeenCalled();
  });

  it("writes the new proof only if the stored proof is still the one that was read", async () => {
    prisma.order.findUnique.mockResolvedValue(order({ paymentProofUrl: "cloudinary-private:p/old.jpg" }));
    await service.uploadPaymentProof("RIV-1", file, guest);
    const calls = prisma.order.updateMany.mock.calls.map((c: any[]) => c[0]);
    const write = calls.find((c: any) => c.data.paymentProofUrl);
    expect(write.where).toMatchObject({
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      paymentProofUrl: "cloudinary-private:p/old.jpg",
    });
  });

  it("a second upload that raced with the first one does not replace its proof", async () => {
    prisma.order.findUnique.mockResolvedValue(order());
    prisma.order.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 0 }); // somebody else stored a proof meanwhile
    await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toThrow();
    // NEW-7: the file that lost the race is removed, not left behind.
    expect(upload.deletePrivateImage).toHaveBeenCalledWith("cloudinary-private:p/new.jpg");
  });

  it("a failing clean-up does not change the answer to the shopper", async () => {
    prisma.order.findUnique.mockResolvedValue(order());
    prisma.order.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    upload.deletePrivateImage.mockRejectedValue(new Error("storage down"));
    await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toThrow("not waiting for a transfer");
  });

  it("nothing is deleted when the proof was stored", async () => {
    prisma.order.findUnique.mockResolvedValue(order());
    await service.uploadPaymentProof("RIV-1", file, guest);
    expect(upload.deletePrivateImage).not.toHaveBeenCalled();
  });
});

describe("P2-A-004 manual (COD / transfer) refund of a paid, not yet shipped order restocks it", () => {
  const build = (status: OrderStatus) => {
    const row: any = {
      id: "o1",
      status,
      paymentStatus: PaymentStatus.PAID,
      paymentMethod: PaymentMethod.COD,
    };
    const items = [
      { id: "i1", quantity: 2, restockedQuantity: 0, productVariantId: "v1" },
      { id: "i2", quantity: 1, restockedQuantity: 1, productVariantId: "v2" }, // already put back by a return
    ];
    const tx: any = {
      order: {
        findUnique: jest.fn(async () => ({ ...row })),
        findUniqueOrThrow: jest.fn(async () => ({ ...row, items: [] })),
        updateMany: jest.fn(async ({ data }: any) => {
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      orderItem: {
        findMany: jest.fn(async () => items),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      productVariant: { update: jest.fn(async () => ({})) },
    };
    const prisma: any = { order: tx.order, $transaction: jest.fn(async (fn: any) => fn(tx)) };
    const audit = { record: jest.fn(), recordStrict: jest.fn() };
    return { tx, service: new OrdersService(prisma, audit as never) };
  };

  it("puts back what was not already restocked, once per line", async () => {
    const { tx, service } = build(OrderStatus.PAID);
    await service.transitionStatus("o1", OrderStatus.REFUNDED, "u1");
    expect(tx.productVariant.update).toHaveBeenCalledTimes(1);
    expect(tx.productVariant.update).toHaveBeenCalledWith({
      where: { id: "v1" },
      data: { stock: { increment: 2 } },
    });
  });

  it("a delivered order is not restocked by the refund (the returned goods are, by the return)", async () => {
    const { tx, service } = build(OrderStatus.DELIVERED);
    await service.transitionStatus("o1", OrderStatus.REFUNDED, "u1");
    expect(tx.productVariant.update).not.toHaveBeenCalled();
  });
});
