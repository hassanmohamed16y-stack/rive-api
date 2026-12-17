/**
 * A card (ONLINE) order is accepted only while card payment is available: the business switch
 * (SiteSettings.cardPaymentEnabled) AND the server gate (PAYMOB_CARD_PAYMENTS_ENABLED exactly
 * "true"). Otherwise it is refused before anything is written or reserved, and it is never turned
 * into another payment method. COD and transfers do not depend on either switch.
 * Mocks only: no database, no Paymob.
 */
import { BadRequestException } from "@nestjs/common";
import { PaymentMethod, ProductStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import {
  CARD_PAYMENT_UNAVAILABLE,
  PAYMOB_CARD_PAYMENTS_ENV,
  isCardPaymentAvailable,
  isCardPaymentsGateOpen,
} from "../payment/card-payments-gate";

describe("Card payment availability at order creation", () => {
  const savedGate = process.env[PAYMOB_CARD_PAYMENTS_ENV];
  let prisma: any;
  let notifications: any;
  let service: OrdersService;
  let fetchSpy: jest.SpyInstance;

  const setGate = (value: string | undefined) => {
    if (value === undefined) delete process.env[PAYMOB_CARD_PAYMENTS_ENV];
    else process.env[PAYMOB_CARD_PAYMENTS_ENV] = value;
  };

  const settings = (over: Record<string, unknown> = {}) => ({
    id: "default",
    minimumOrderAmount: "0",
    freeShippingThreshold: null,
    codEnabled: true,
    codFee: "0",
    codMaxAmount: null,
    cardPaymentEnabled: false,
    instapayEnabled: true,
    instapayAddress: "rive@instapay",
    vodafoneCashEnabled: true,
    vodafoneCashNumber: "01000000000",
    ...over,
  });

  const dto = (paymentMethod?: PaymentMethod): any => ({
    customerName: "Mona Ali",
    customerEmail: "mona@example.com",
    shippingAddress: "12 Nile St",
    shippingCity: "Cairo",
    shippingPhone: "01012345678",
    ...(paymentMethod ? { paymentMethod } : {}),
    items: [{ productVariantId: "var_1", quantity: 1 }],
  });

  beforeEach(() => {
    prisma = {
      order: {
        findUnique: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: "ord_1",
          orderNumber: "RIV-1",
          ...data,
        })),
        update: jest.fn(),
        updateMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      orderItem: { findMany: jest.fn() },
      productVariant: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "var_1",
            price: "100",
            stock: 10,
            isAvailable: true,
            product: { status: ProductStatus.ACTIVE, name: "Jacket" },
          },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
      },
      coupon: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
      siteSettings: { findUnique: jest.fn().mockResolvedValue(settings()) },
      shippingZone: {
        findMany: jest.fn().mockResolvedValue([{ id: "zone_1", cityLabel: "Cairo", price: "20", isActive: true }]),
      },
      $transaction: jest.fn((callback) => callback(prisma)),
    };
    notifications = { notifyOrderCreated: jest.fn().mockResolvedValue(undefined) };
    service = new OrdersService(
      prisma,
      { record: jest.fn().mockResolvedValue(undefined), recordStrict: jest.fn().mockResolvedValue(undefined) } as any,
      notifications,
    );
    // Any outbound HTTP (a Paymob call) would be a bug in these tests.
    fetchSpy = jest.spyOn(globalThis, "fetch" as any).mockRejectedValue(new Error("no network in tests"));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    setGate(savedGate);
  });

  /** Nothing was written, reserved or sent. */
  const expectNoSideEffects = () => {
    expect(prisma.order.create).not.toHaveBeenCalled();
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
    expect(prisma.productVariant.updateMany).not.toHaveBeenCalled(); // no stock reserved
    expect(prisma.productVariant.update).not.toHaveBeenCalled();
    expect(prisma.coupon.updateMany).not.toHaveBeenCalled();
    expect(prisma.coupon.update).not.toHaveBeenCalled();
    expect(notifications.notifyOrderCreated).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled(); // no payment session, no Paymob
  };

  const expectUnavailable = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getStatus()).toBe(400);
    expect((error as BadRequestException).getResponse()).toEqual({
      message: "Card payment is not available right now",
      code: CARD_PAYMENT_UNAVAILABLE,
    });
  };

  it("1. business switch ON + server gate ON: the ONLINE order is created through the normal flow", async () => {
    setGate("true");
    prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled: true }));

    const order = await service.create(dto(PaymentMethod.ONLINE));

    expect(order.paymentMethod).toBe(PaymentMethod.ONLINE);
    expect(prisma.order.create).toHaveBeenCalledTimes(1);
    expect(prisma.productVariant.updateMany).toHaveBeenCalledTimes(1); // stock reserved once
    expect(fetchSpy).not.toHaveBeenCalled(); // creating the order never calls Paymob
  });

  it("2. business switch ON + server gate OFF: refused before the transaction, nothing touched", async () => {
    setGate("false");
    prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled: true }));

    await expectUnavailable(service.create(dto(PaymentMethod.ONLINE)));

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.siteSettings.findUnique).not.toHaveBeenCalled();
    expectNoSideEffects();
  });

  it("3. business switch OFF + server gate ON: refused at the top of the transaction, nothing written", async () => {
    setGate("true");
    prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled: false }));

    await expectUnavailable(service.create(dto(PaymentMethod.ONLINE)));

    expect(prisma.productVariant.findMany).not.toHaveBeenCalled(); // refused before the first product read
    expectNoSideEffects();
  });

  it("4. business switch OFF + server gate OFF: refused, nothing touched", async () => {
    setGate(undefined);
    prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled: false }));

    await expectUnavailable(service.create(dto(PaymentMethod.ONLINE)));

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoSideEffects();
  });

  it("an order without a payment method is a card order (the default) and follows the same rule", async () => {
    setGate(undefined);
    await expectUnavailable(service.create(dto()));
    expectNoSideEffects();
  });

  it.each([
    null,
    undefined,
    {},
    { cardPaymentEnabled: null },
    { cardPaymentEnabled: "true" },
    { cardPaymentEnabled: 1 },
  ])("a missing or malformed business setting (%p) fails closed even with the gate on", async (row) => {
    setGate("true");
    prisma.siteSettings.findUnique.mockResolvedValue(row);
    await expectUnavailable(service.create(dto(PaymentMethod.ONLINE)));
    expectNoSideEffects();
  });

  it.each([
    undefined,
    "",
    " ",
    "false",
    "FALSE",
    "TRUE",
    "True",
    "tRuE",
    "1",
    "0",
    "yes",
    "on",
    "enabled",
    "true;",
    "truee",
    "null",
  ])("8. gate value %p fails closed (business switch on)", async (value) => {
    setGate(value);
    prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled: true }));
    expect(isCardPaymentsGateOpen()).toBe(false);
    await expectUnavailable(service.create(dto(PaymentMethod.ONLINE)));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoSideEffects();
  });

  it('the gate is open only for exactly "true" (surrounding spaces are trimmed)', () => {
    setGate("true");
    expect(isCardPaymentsGateOpen()).toBe(true);
    setGate(" true\n");
    expect(isCardPaymentsGateOpen()).toBe(true);
    expect(isCardPaymentAvailable({ cardPaymentEnabled: true })).toBe(true);
    expect(isCardPaymentAvailable({ cardPaymentEnabled: false })).toBe(false);
    expect(isCardPaymentAvailable(null)).toBe(false);
  });

  it("a refused card order is not turned into COD or a transfer", async () => {
    setGate(undefined);
    await expectUnavailable(service.create(dto(PaymentMethod.ONLINE)));
    expect(prisma.order.create).not.toHaveBeenCalled();
  });

  it("a repeated idempotency key still returns the order that already exists (replay is not blocked)", async () => {
    setGate(undefined);
    prisma.order.findUnique.mockResolvedValue({
      id: "ord_old",
      orderNumber: "RIV-OLD",
      userId: null,
      shippingPhone: "+201012345678",
      guestAccessToken: "guest-token",
      paymentMethod: PaymentMethod.ONLINE,
      // what the first request stored (a true retry carries the same order)
      customerName: "Mona Ali",
      customerEmail: "mona@example.com",
      shippingAddress: "12 Nile St",
      shippingCity: "Cairo",
      shippingCountry: null,
      shippingZipCode: null,
      notes: null,
      marketingOptIn: false,
      items: [{ productVariantId: "var_1", quantity: 1 }],
    });
    const replay = await service.create({ ...dto(PaymentMethod.ONLINE), idempotencyKey: "key-1" });
    expect(replay.id).toBe("ord_old");
    expectNoSideEffects();
  });

  describe.each([
    ["gate off, card switch off", undefined, false],
    ["gate off, card switch on", "false", true],
    ["gate on, card switch off", "true", false],
  ])("other payment methods are unaffected (%s)", (_label, gate, cardPaymentEnabled) => {
    beforeEach(() => {
      setGate(gate);
      prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled }));
    });

    it.each([
      ["5. COD", PaymentMethod.COD],
      ["6. InstaPay", PaymentMethod.INSTAPAY],
      ["7. Vodafone Cash", PaymentMethod.VODAFONE_CASH],
    ])("%s order is created", async (_name, method) => {
      const order = await service.create(dto(method));
      expect(order.paymentMethod).toBe(method);
      expect(prisma.order.create).toHaveBeenCalledTimes(1);
      expect(prisma.productVariant.updateMany).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("the other methods keep their own switches (InstaPay off is still refused as before)", async () => {
    setGate("true");
    prisma.siteSettings.findUnique.mockResolvedValue(settings({ cardPaymentEnabled: true, instapayEnabled: false }));
    await expect(service.create(dto(PaymentMethod.INSTAPAY))).rejects.toThrow("InstaPay is not available right now");
    expect(prisma.order.create).not.toHaveBeenCalled();
  });
});
