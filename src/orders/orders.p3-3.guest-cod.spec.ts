/**
 * P3 batch 3.3 (P2-A-002, P2b-S1-007): a guest (no account) cash-on-delivery order is not yet verified, so
 *   - it holds its stock, coupon use and confirmation messages only for a short window
 *     (GUEST_COD_RESERVATION_MINUTES, default 60) after which the expiry job releases it;
 *   - no customer message (WhatsApp / e-mail) is written before staff confirm it;
 *   - one phone number cannot keep more than 3 such orders open at once.
 * A signed-in customer's COD order is unchanged. No network: prisma and the outbox are fakes.
 */
import { BadRequestException } from "@nestjs/common";
import { OrderStatus, PaymentMethod, PaymentStatus, ProductStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";

const variant = {
  id: "var_1",
  price: "100",
  stock: 10,
  isAvailable: true,
  product: { status: ProductStatus.ACTIVE, name: "Jacket" },
};
const zone = { id: "zone_1", cityLabel: "Cairo", price: "20", isActive: true };
const dto: any = {
  customerName: "Guest Buyer",
  customerEmail: "guest@example.com",
  shippingAddress: "1 Nile St",
  shippingCity: "Cairo",
  shippingPhone: "01012345678",
  paymentMethod: PaymentMethod.COD,
  items: [{ productVariantId: "var_1", quantity: 1 }],
};

function make(openGuestCodOrders = 0) {
  const prisma: any = {
    order: {
      findUnique: jest.fn(),
      count: jest.fn().mockResolvedValue(openGuestCodOrders),
      create: jest.fn(async ({ data }: any) => ({
        id: "ord_1",
        orderNumber: "RIV-1",
        ...data,
        items: [],
        shippingPhone: data.shippingPhone,
        customerEmail: data.customerEmail,
      })),
    },
    productVariant: {
      findMany: jest.fn().mockResolvedValue([variant]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    coupon: { findUnique: jest.fn(), updateMany: jest.fn() },
    siteSettings: { findUnique: jest.fn().mockResolvedValue({ id: "default", codEnabled: true, codFee: "0" }) },
    shippingZone: { findMany: jest.fn().mockResolvedValue([zone]) },
    notificationOutbox: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: "u", role: "CUSTOMER", isActive: true, isBlocked: false, deletedAt: null }),
    },
    $transaction: jest.fn((cb: any) => cb(prisma)),
  };
  const audit = { record: jest.fn(), recordStrict: jest.fn() };
  const outbox = { dispatchDue: jest.fn().mockResolvedValue({}) };
  const service = new OrdersService(
    prisma,
    audit as any,
    { notifyOrderCreated: jest.fn() } as any,
    undefined,
    undefined,
    undefined,
    outbox as any,
  );
  return { service, prisma, outbox };
}
const createdData = (prisma: any) => prisma.order.create.mock.calls[0][0].data;
const outboxRows = (prisma: any) => prisma.notificationOutbox.createMany.mock.calls.flatMap((c: any[]) => c[0].data);

afterEach(() => {
  delete process.env.GUEST_COD_RESERVATION_MINUTES;
});

describe("P2-A-002: a guest COD order holds its stock only for a short window", () => {
  it("expires after 60 minutes by default", async () => {
    const { service, prisma } = make();
    const before = Date.now();
    await service.create({ ...dto });
    const at: Date = createdData(prisma).reservationExpiresAt;
    expect(at).toBeInstanceOf(Date);
    expect(at.getTime() - before).toBeGreaterThanOrEqual(60 * 60_000 - 1000);
    expect(at.getTime() - before).toBeLessThanOrEqual(60 * 60_000 + 5000);
  });

  it("the window is set by GUEST_COD_RESERVATION_MINUTES; an unreadable value falls back to 60", async () => {
    process.env.GUEST_COD_RESERVATION_MINUTES = "10";
    const a = make();
    const t0 = Date.now();
    await a.service.create({ ...dto });
    expect(createdData(a.prisma).reservationExpiresAt.getTime() - t0).toBeLessThanOrEqual(10 * 60_000 + 5000);
    expect(createdData(a.prisma).reservationExpiresAt.getTime() - t0).toBeGreaterThanOrEqual(10 * 60_000 - 1000);

    for (const bad of ["0", "-5", "abc", "1.5", "99999999"]) {
      process.env.GUEST_COD_RESERVATION_MINUTES = bad;
      const b = make();
      const t1 = Date.now();
      await b.service.create({ ...dto });
      const ms = createdData(b.prisma).reservationExpiresAt.getTime() - t1;
      expect(ms).toBeGreaterThanOrEqual(60 * 60_000 - 1000);
      expect(ms).toBeLessThanOrEqual(60 * 60_000 + 5000);
    }
  });

  it("a signed-in customer's COD order keeps no expiry and its confirmation is written at once (unchanged)", async () => {
    const { service, prisma } = make();
    await service.create({ ...dto }, "user-1");
    expect(createdData(prisma).reservationExpiresAt).toBeNull();
    expect(outboxRows(prisma).length).toBeGreaterThan(0);
  });

  it("refuses the 4th open guest COD order from one phone number", async () => {
    const { service, prisma } = make(3);
    await expect(service.create({ ...dto })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.order.create).not.toHaveBeenCalled();
    expect(prisma.order.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        paymentMethod: PaymentMethod.COD,
        userId: null,
        status: OrderStatus.PENDING,
        shippingPhone: "+201012345678",
      }),
    });
    // stock was not taken for the refused order
    expect(prisma.productVariant.updateMany).not.toHaveBeenCalled();
  });

  it("accepts the 3rd open guest COD order", async () => {
    const { service, prisma } = make(2);
    await service.create({ ...dto });
    expect(prisma.order.create).toHaveBeenCalled();
  });

  it("does not count against a signed-in customer", async () => {
    const { service, prisma } = make(3);
    await service.create({ ...dto }, "user-1");
    expect(prisma.order.create).toHaveBeenCalled();
    expect(prisma.order.count).not.toHaveBeenCalled();
  });
});

describe("P2b-S1-007: no WhatsApp / e-mail to an unverified guest contact", () => {
  it("writes no customer message and sends none for a guest COD order", async () => {
    const { service, prisma, outbox } = make();
    await service.create({ ...dto });
    expect(outboxRows(prisma)).toEqual([]);
    expect(outbox.dispatchDue).not.toHaveBeenCalled();
  });

  it("a card order is unchanged (confirmed when paid, nothing at creation)", async () => {
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
    const { service, prisma } = make();
    prisma.siteSettings.findUnique.mockResolvedValue({ id: "default", cardPaymentEnabled: true });
    await service.create({ ...dto, paymentMethod: PaymentMethod.ONLINE });
    expect(outboxRows(prisma)).toEqual([]);
    expect(createdData(prisma).paymentStatus).toBe(PaymentStatus.PENDING);
  });
});

describe("P2-A-002: the per-phone cap never refuses the retry of an order that already exists", () => {
  it("a repeated idempotency key skips the cap (the order is replayed, not refused)", async () => {
    const { service, prisma } = make(3);
    // the early replay lookup sees nothing yet (a parallel request is still writing); inside the
    // transaction the other request's order is visible
    prisma.order.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "ord_existing" });
    await service.create({ ...dto, idempotencyKey: "same-key" });
    expect(prisma.order.findUnique).toHaveBeenCalledWith({
      where: { idempotencyKey: "same-key" },
      select: { id: true },
    });
    expect(prisma.order.create).toHaveBeenCalled(); // reaches the insert, whose unique key then replays the first order
  });
});
