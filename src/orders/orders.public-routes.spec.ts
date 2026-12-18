import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { hashGuestToken } from "../common/utils/order-ownership";
import { OrdersController } from "./orders.controller";
import { OrdersService } from "./orders.service";
import { toCustomerOrderView } from "./order-customer-view";

/**
 * P2b-S1-001 (view-only staff cancel + audit), P2b-S1-004 (guest token shown to staff), P2b-S1-009 (raw row in
 * customer responses). Real OrdersController + OrdersService with a tiny in-memory Prisma fake.
 */
const RAW_ONLY_KEYS = [
  "guestAccessTokenHash",
  "updatedById",
  "userId",
  "idempotencyKey",
  "paymobTransactionId",
  "paymobIntentionId",
  "paymobOrderId",
  "paymentSessionId",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmContent",
  "guestAccessTokenExpiresAt",
  "marketingOptIn",
  "channel",
  "deletedAt",
  "couponId",
];

function rawOrder(over: Record<string, unknown> = {}) {
  return {
    id: "ord_1",
    orderNumber: "RIV-1",
    userId: null as string | null,
    guestAccessTokenHash: hashGuestToken("SECRET_GUEST_TOKEN_VALUE") as string | null,
    guestAccessTokenExpiresAt: new Date("2099-01-01"),
    idempotencyKey: "idem-key",
    status: OrderStatus.PENDING as OrderStatus,
    paymentStatus: PaymentStatus.PENDING,
    paymentMethod: PaymentMethod.COD,
    subtotal: "100.00",
    discount: "0.00",
    shippingFee: "50.00",
    codFee: "0.00",
    totalAmount: "150.00",
    customerName: "Mona",
    customerEmail: "mona@example.test",
    shippingAddress: "1 Street",
    shippingCity: "Cairo",
    shippingCountry: "EG",
    shippingPhone: "01000000000",
    shippingZipCode: null,
    carrier: null,
    trackingNumber: null,
    trackingUrl: null,
    notes: null,
    paymentProofUrl: null,
    paymentProofAt: null,
    reservationExpiresAt: null,
    couponId: null,
    couponCode: null,
    updatedById: "staff-9",
    paymobTransactionId: "txn-1",
    paymobIntentionId: "int-1",
    paymobOrderId: "ord-9",
    paymentSessionId: "sess-1",
    utmSource: "ads",
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    marketingOptIn: true,
    channel: "web",
    deletedAt: null,
    createdAt: new Date("2026-12-01"),
    updatedAt: new Date("2026-12-01"),
    items: [
      {
        id: "oi1",
        orderId: "ord_1",
        productVariantId: "v1",
        quantity: 2,
        unitPrice: "50.00",
        totalPrice: "100.00",
        restockedQuantity: 0,
        createdAt: new Date(),
        productVariant: {
          id: "v1",
          sku: "SKU-1",
          size: "M",
          colorHex: "#fff",
          stock: 40,
          product: { id: "p1", name: "Shirt", slug: "shirt", createdById: "creator-1", costPrice: "10.00" },
        },
      },
    ],
    ...over,
  };
}

function build(orderOver: Record<string, unknown> = {}) {
  const order: ReturnType<typeof rawOrder> = rawOrder(orderOver);
  const stockIncrements: unknown[] = [];
  const tx = {
    order: {
      findUnique: jest.fn(async () => order),
      findUniqueOrThrow: jest.fn(async () => order),
      updateMany: jest.fn(async () => {
        order.status = OrderStatus.CANCELLED;
        return { count: 1 };
      }),
    },
    orderItem: { findMany: jest.fn(async () => order.items) },
    productVariant: {
      update: jest.fn(async (a: unknown) => {
        stockIncrements.push(a);
        return {};
      }),
    },
    coupon: { updateMany: jest.fn() },
  };
  const prisma = {
    order: { findUnique: jest.fn(async () => order) },
    $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
  };
  const audit = { record: jest.fn(), recordStrict: jest.fn() };
  const service = new OrdersService(prisma as never, audit as never);
  return { controller: new OrdersController(service), order, audit, stockIncrements };
}

const req = (user: Record<string, unknown> | undefined, token?: string) =>
  ({ user, headers: token ? { "x-order-access-token": token } : {} }) as never;

describe("P2b-S1-001: cancel through the public route", () => {
  const viewOnlyStaff = { userId: "staff-1", role: "ADMIN", roleName: "support", permissions: ["orders.view"] };

  it("a staff account with ONLY orders.view cannot cancel and the order is untouched", async () => {
    const { controller, order, audit, stockIncrements } = build({ userId: "customer-1", guestAccessTokenHash: null });
    await expect(controller.cancel("RIV-1", req(viewOnlyStaff))).rejects.toThrow();
    expect(order.status).toBe(OrderStatus.PENDING);
    expect(stockIncrements).toHaveLength(0);
    expect(audit.recordStrict).not.toHaveBeenCalled();
  });

  it("staff holding orders.update_status can cancel, and the audit row carries the staff id", async () => {
    const { controller, audit } = build({ userId: "customer-1", guestAccessTokenHash: null });
    const staff = { ...viewOnlyStaff, permissions: ["orders.view", "orders.update_status"] };
    await controller.cancel("RIV-1", req(staff));
    expect(audit.recordStrict).toHaveBeenCalledTimes(1);
    expect(audit.recordStrict.mock.calls[0][0]).toMatchObject({
      userId: "staff-1",
      action: "order.cancelled",
      entityType: "Order",
      changes: expect.objectContaining({ by: "staff", to: OrderStatus.CANCELLED }),
    });
  });

  it("the owner can cancel and the cancellation is audited as 'owner'", async () => {
    const { controller, order, audit } = build({ userId: "customer-1", guestAccessTokenHash: null });
    const result = await controller.cancel("RIV-1", req({ userId: "customer-1", role: "CUSTOMER" }));
    expect(order.status).toBe(OrderStatus.CANCELLED);
    expect(result.status).toBe(OrderStatus.CANCELLED);
    expect(audit.recordStrict.mock.calls[0][0]).toMatchObject({
      userId: "customer-1",
      changes: expect.objectContaining({ by: "owner" }),
    });
  });

  it("a guest token holder can cancel and the audit row is marked 'guest' with no user id", async () => {
    const { controller, audit } = build();
    await controller.cancel("RIV-1", req(undefined, "SECRET_GUEST_TOKEN_VALUE"));
    const entry = audit.recordStrict.mock.calls[0][0];
    expect(entry.userId).toBeUndefined();
    expect(entry.changes).toMatchObject({ by: "guest" });
  });

  it("a stranger gets 404 and nothing is audited", async () => {
    const { controller, audit } = build();
    await expect(controller.cancel("RIV-1", req({ userId: "someone", role: "CUSTOMER" }))).rejects.toThrow(
      /not found/i,
    );
    expect(audit.recordStrict).not.toHaveBeenCalled();
  });
});

describe("P2b-S1-004 / P2b-S1-009: public order responses", () => {
  const supportStaff = { userId: "s1", role: "ADMIN", roleName: "support", permissions: ["orders.view"] };

  it("P2b-S1-004: a staff reader never receives the customer's guest access token", async () => {
    const { controller } = build();
    const body = JSON.stringify(await controller.findOne("RIV-1", req(supportStaff)));
    expect(body).not.toContain("SECRET_GUEST_TOKEN_VALUE");
    expect(body).not.toContain("guestAccessToken");
  });

  it("P2b-S1-009: the guest reading their own order does not get the token echoed either", async () => {
    const { controller } = build();
    const body = JSON.stringify(await controller.findOne("RIV-1", req(undefined, "SECRET_GUEST_TOKEN_VALUE")));
    expect(body).not.toContain("guestAccessToken");
  });

  it("P2b-S1-009: findOne and cancel return no internal ids or provider references", async () => {
    const { controller } = build({ userId: "customer-1", guestAccessTokenHash: null });
    const asOwner = req({ userId: "customer-1", role: "CUSTOMER" });
    const read = (await controller.findOne("RIV-1", asOwner)) as unknown as Record<string, unknown>;
    for (const key of RAW_ONLY_KEYS) expect(read).not.toHaveProperty(key);
    const body = JSON.stringify(read);
    for (const secret of ["staff-9", "txn-1", "int-1", "ord-9", "sess-1", "idem-key", "creator-1", "costPrice"]) {
      expect(body).not.toContain(secret);
    }
    const cancelled = (await controller.cancel("RIV-1", asOwner)) as unknown as Record<string, unknown>;
    for (const key of RAW_ONLY_KEYS) expect(cancelled).not.toHaveProperty(key);
  });

  it("P2b-S1-009: the view keeps what the storefront renders", () => {
    const view = toCustomerOrderView(rawOrder() as never);
    expect(view).toMatchObject({
      orderNumber: "RIV-1",
      status: "PENDING",
      paymentMethod: "COD",
      totalAmount: "150.00",
      shippingFee: "50.00",
      customerName: "Mona",
      shippingCity: "Cairo",
    });
    expect(view.items[0]).toMatchObject({
      quantity: 2,
      unitPrice: "50.00",
      totalPrice: "100.00",
      productName: "Shirt",
      size: "M",
      productVariant: { size: "M", product: { name: "Shirt", slug: "shirt" } },
    });
  });

  it("P2b-S1-009: the creation response still hands the buyer the guest token (once), and nothing internal", async () => {
    const created = { ...rawOrder(), guestAccessToken: "SECRET_GUEST_TOKEN_VALUE" };
    const service = { create: jest.fn().mockResolvedValue(created) };
    const controller = new OrdersController(service as never);
    const out = (await controller.create({} as never, req(undefined))) as unknown as Record<string, unknown>;
    expect(out.guestAccessToken).toBe("SECRET_GUEST_TOKEN_VALUE");
    for (const key of RAW_ONLY_KEYS) expect(out).not.toHaveProperty(key);
  });

  it("P2b-S1-009: a logged-in buyer's creation response carries no token", async () => {
    const service = { create: jest.fn().mockResolvedValue(rawOrder({ userId: "c1", guestAccessTokenHash: null })) };
    const controller = new OrdersController(service as never);
    const out = (await controller.create({} as never, req({ userId: "c1" }))) as unknown as Record<string, unknown>;
    expect(out).not.toHaveProperty("guestAccessToken");
  });
});
