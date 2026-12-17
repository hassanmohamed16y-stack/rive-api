import { BadRequestException } from "@nestjs/common";
import { OrderStatus, PaymentMethod, PaymentStatus, ProductStatus } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";

describe("OrdersService COD Support", () => {
  let service: OrdersService;
  let mockPrisma: any;
  let mockAuditLogService: any;
  let mockNotificationsService: any;
  let mockOutbox: any;

  beforeEach(() => {
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "true";
    mockPrisma = {
      order: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      orderItem: {
        findMany: jest.fn(),
      },
      productVariant: {
        findMany: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      coupon: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      siteSettings: {
        findUnique: jest.fn(),
      },
      shippingZone: {
        findMany: jest.fn(),
      },
      notificationOutbox: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: "u", role: "CUSTOMER", isActive: true, isBlocked: false, deletedAt: null }),
      },
      $transaction: jest.fn((callback) => callback(mockPrisma)),
    };

    mockAuditLogService = {
      record: jest.fn().mockResolvedValue(undefined),
      recordStrict: jest.fn().mockResolvedValue(undefined),
    };

    mockNotificationsService = {
      notifyOrderCreated: jest.fn().mockResolvedValue(undefined),
    };

    mockOutbox = { dispatchDue: jest.fn().mockResolvedValue({}) };

    service = new OrdersService(
      mockPrisma,
      mockAuditLogService,
      mockNotificationsService,
      undefined,
      undefined,
      undefined,
      mockOutbox,
    );
  });

  describe("create COD order", () => {
    const validVariant = {
      id: "var_1",
      price: "100",
      stock: 10,
      isAvailable: true,
      product: { status: ProductStatus.ACTIVE, name: "Luxury Jacket" },
    };

    const validZone = {
      id: "zone_1",
      cityLabel: "Cairo",
      price: "20",
      isActive: true,
    };

    const baseDto: any = {
      customerName: "Mohamed Ahmed",
      customerEmail: "mohamed@example.com",
      shippingAddress: "123 Nile St",
      shippingCity: "Cairo",
      shippingPhone: "01012345678",
      paymentMethod: PaymentMethod.COD,
      items: [{ productVariantId: "var_1", quantity: 1 }],
    };

    it("should successfully create a COD order with codFee and totalAmount calculated", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([validVariant]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        codEnabled: true,
        codFee: "15.00",
        codMaxAmount: "2000.00",
        minimumOrderAmount: "0",
      });
      mockPrisma.shippingZone.findMany.mockResolvedValue([validZone]);

      const expectedOrder = {
        id: "ord_1",
        orderNumber: "RIV-123",
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
        paymentMethod: PaymentMethod.COD,
        codFee: "15",
        subtotal: "100",
        discount: "0",
        shippingFee: "20",
        totalAmount: "135", // 100 + 20 + 15
        shippingPhone: "+201012345678",
        reservationExpiresAt: null,
      };

      mockPrisma.order.create.mockResolvedValue(expectedOrder);

      const result = await service.create(baseDto);

      expect(mockPrisma.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            paymentMethod: PaymentMethod.COD,
            codFee: "15",
            totalAmount: "135",
            reservationExpiresAt: expect.any(Date), // P2-A-002: a guest COD order expires unless staff confirm it
            shippingPhone: "+201012345678",
          }),
        }),
      );
      // RIV-REV-062/073 + P2b-S1-007: a guest COD order writes no customer message until staff confirm it
      // (the signed-in case, which still writes durable outbox rows at once, is in orders.p3-3.guest-cod.spec).
      expect(mockNotificationsService.notifyOrderCreated).not.toHaveBeenCalled();
      expect(mockPrisma.notificationOutbox.createMany).not.toHaveBeenCalled();
      expect(result.paymentMethod).toBe(PaymentMethod.COD);
    });

    it("should reject COD order if codEnabled=false", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([validVariant]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        codEnabled: false,
      });

      await expect(service.create(baseDto)).rejects.toThrow(BadRequestException);
    });

    it("should reject COD order if order total before COD fee exceeds codMaxAmount", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([validVariant]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        codEnabled: true,
        codFee: "15.00",
        codMaxAmount: "100.00", // Total before COD fee = 100 (subtotal) + 20 (shipping) = 120 > 100
      });
      mockPrisma.shippingZone.findMany.mockResolvedValue([validZone]);

      await expect(service.create(baseDto)).rejects.toThrow(BadRequestException);
    });

    it("should reject COD order if shippingAddress is missing or empty", async () => {
      const invalidDto = { ...baseDto, shippingAddress: "   " };
      await expect(service.create(invalidDto)).rejects.toThrow(BadRequestException);
    });

    it("should reject COD order if shippingPhone is invalid Egyptian number", async () => {
      const invalidDto = { ...baseDto, shippingPhone: "01912345678" }; // 019 is invalid
      await expect(service.create(invalidDto)).rejects.toThrow(BadRequestException);
    });

    it("should sanitize shippingPhone (strip spaces and dashes) and accept valid +2010 format", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([validVariant]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        codEnabled: true,
        codFee: "0",
      });
      mockPrisma.shippingZone.findMany.mockResolvedValue([validZone]);
      mockPrisma.order.create.mockResolvedValue({
        id: "ord_1",
        orderNumber: "RIV-123",
        paymentMethod: PaymentMethod.COD,
        totalAmount: "120",
      });

      const dtoWithFormattedPhone = {
        ...baseDto,
        shippingPhone: "+20 100-123-4567",
      };

      await service.create(dtoWithFormattedPhone);

      expect(mockPrisma.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            shippingPhone: "+201001234567",
          }),
        }),
      );
    });

    it("a failing outbox dispatch never breaks order creation, and the row stays durable", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([validVariant]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        codEnabled: true,
      });
      mockPrisma.shippingZone.findMany.mockResolvedValue([validZone]);
      mockPrisma.order.create.mockResolvedValue({
        id: "ord_1",
        orderNumber: "RIV-123",
        paymentMethod: PaymentMethod.COD,
        totalAmount: "120",
        shippingPhone: "+201012345678",
      });

      mockOutbox.dispatchDue.mockRejectedValue(new Error("WhatsApp API error"));

      const result = await service.create(baseDto, "user-1"); // signed in: confirmed at once
      expect(result.id).toBe("ord_1");
      expect(mockPrisma.notificationOutbox.createMany).toHaveBeenCalled();
    });

    it("should NOT trigger creation notification for ONLINE orders", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([validVariant]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        cardPaymentEnabled: true, // card orders need the business switch and the server gate
      });
      mockPrisma.shippingZone.findMany.mockResolvedValue([validZone]);
      mockPrisma.order.create.mockResolvedValue({
        id: "ord_online",
        orderNumber: "RIV-ONLINE",
        paymentMethod: PaymentMethod.ONLINE,
        totalAmount: "120",
      });

      const onlineDto = { ...baseDto, paymentMethod: PaymentMethod.ONLINE };
      await service.create(onlineDto);

      expect(mockNotificationsService.notifyOrderCreated).not.toHaveBeenCalled();
      expect(mockPrisma.notificationOutbox.createMany).not.toHaveBeenCalled();
      expect(mockOutbox.dispatchDue).not.toHaveBeenCalled();
    });

    it("should calculate free shipping based on subtotal-discount without including codFee", async () => {
      mockPrisma.productVariant.findMany.mockResolvedValue([{ ...validVariant, price: "500" }]);
      mockPrisma.productVariant.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.siteSettings.findUnique.mockResolvedValue({
        id: "default",
        freeShippingThreshold: "500.00", // Free shipping applies
        codEnabled: true,
        codFee: "25.00",
      });
      mockPrisma.shippingZone.findMany.mockResolvedValue([validZone]);
      mockPrisma.order.create.mockResolvedValue({
        id: "ord_free_ship",
        orderNumber: "RIV-FREE",
        paymentMethod: PaymentMethod.COD,
        shippingFee: "0",
        codFee: "25",
        totalAmount: "525", // 500 + 0 + 25
      });

      const dto = { ...baseDto, items: [{ productVariantId: "var_1", quantity: 1 }] };
      await service.create(dto);

      expect(mockPrisma.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            shippingFee: "0",
            codFee: "25",
            totalAmount: "525",
          }),
        }),
      );
    });
  });

  describe("markCodCollected", () => {
    it("should mark paymentStatus as PAID for a COD order in SHIPPED status", async () => {
      const codOrder = {
        id: "ord_cod_1",
        paymentMethod: PaymentMethod.COD,
        status: OrderStatus.SHIPPED,
        paymentStatus: PaymentStatus.PENDING,
      };

      mockPrisma.order.findUnique.mockResolvedValue(codOrder);
      mockPrisma.order.findUniqueOrThrow.mockResolvedValue({
        ...codOrder,
        paymentStatus: PaymentStatus.PAID,
      });
      mockPrisma.order.updateMany.mockResolvedValue({ count: 1 });

      await service.markCodCollected("ord_cod_1", "admin_1");

      expect(mockPrisma.order.updateMany).toHaveBeenCalledWith({
        where: {
          id: "ord_cod_1",
          paymentMethod: PaymentMethod.COD,
          status: { in: [OrderStatus.SHIPPED, OrderStatus.DELIVERED] },
          paymentStatus: { not: PaymentStatus.PAID },
        },
        data: { paymentStatus: PaymentStatus.PAID, updatedById: "admin_1" },
      });
      expect(mockAuditLogService.recordStrict).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "order.cod_collected",
          entityId: "ord_cod_1",
        }),
        expect.anything(),
      );
    });

    it("records the payment once when a concurrent request already collected it (lost compare-and-set)", async () => {
      const codOrder = {
        id: "ord_cod_1",
        paymentMethod: PaymentMethod.COD,
        status: OrderStatus.SHIPPED,
        paymentStatus: PaymentStatus.PENDING,
      };
      mockPrisma.order.findUnique.mockResolvedValue(codOrder);
      mockPrisma.order.findUniqueOrThrow.mockResolvedValue({ ...codOrder, paymentStatus: PaymentStatus.PAID });
      mockPrisma.order.updateMany.mockResolvedValue({ count: 0 });
      mockAuditLogService.record.mockClear();
      mockAuditLogService.recordStrict.mockClear();

      await service.markCodCollected("ord_cod_1", "admin_1");

      expect(mockAuditLogService.recordStrict).not.toHaveBeenCalled();
    });

    it("should be idempotent if order paymentStatus is already PAID", async () => {
      const paidCodOrder = {
        id: "ord_cod_1",
        paymentMethod: PaymentMethod.COD,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
      };

      mockPrisma.order.findUnique.mockResolvedValue(paidCodOrder);
      mockPrisma.order.findUniqueOrThrow.mockResolvedValue(paidCodOrder);

      await service.markCodCollected("ord_cod_1", "admin_1");

      expect(mockPrisma.order.update).not.toHaveBeenCalled();
      expect(mockPrisma.order.updateMany).not.toHaveBeenCalled();
    });

    it("should throw BadRequestException if order is ONLINE paymentMethod", async () => {
      const onlineOrder = {
        id: "ord_online_1",
        paymentMethod: PaymentMethod.ONLINE,
        status: OrderStatus.SHIPPED,
        paymentStatus: PaymentStatus.PENDING,
      };

      mockPrisma.order.findUnique.mockResolvedValue(onlineOrder);

      await expect(service.markCodCollected("ord_online_1", "admin_1")).rejects.toThrow(BadRequestException);
    });

    it("should throw BadRequestException if order status is not SHIPPED or DELIVERED", async () => {
      const pendingCodOrder = {
        id: "ord_cod_pending",
        paymentMethod: PaymentMethod.COD,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
      };

      mockPrisma.order.findUnique.mockResolvedValue(pendingCodOrder);

      await expect(service.markCodCollected("ord_cod_pending", "admin_1")).rejects.toThrow(BadRequestException);
    });
  });

  describe("COD order cancellation", () => {
    it("should restore stock and coupon usage count when cancelling a COD order from CONFIRMED status", async () => {
      const confirmedCodOrder = {
        id: "ord_cod_conf",
        paymentMethod: PaymentMethod.COD,
        status: OrderStatus.CONFIRMED,
        couponId: "coup_1",
      };

      mockPrisma.order.findUnique.mockResolvedValue(confirmedCodOrder);
      mockPrisma.order.findUniqueOrThrow.mockResolvedValue({
        ...confirmedCodOrder,
        status: OrderStatus.CANCELLED,
      });
      mockPrisma.order.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.orderItem.findMany.mockResolvedValue([{ productVariantId: "var_1", quantity: 2 }]);
      mockPrisma.coupon.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.productVariant.update.mockResolvedValue({});

      await service.transitionStatus("ord_cod_conf", OrderStatus.CANCELLED, "admin_1");

      expect(mockPrisma.order.updateMany).toHaveBeenCalledWith({
        where: {
          id: "ord_cod_conf",
          paymentMethod: PaymentMethod.COD,
          status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING] },
          paymentStatus: { not: PaymentStatus.PAID },
        },
        data: expect.objectContaining({
          status: OrderStatus.CANCELLED,
        }),
      });
      // RIV-REV-029: cancelling never rewrites the payment status to REFUNDED
      for (const call of mockPrisma.order.updateMany.mock.calls) {
        expect(call[0].data).not.toHaveProperty("paymentStatus");
      }

      expect(mockPrisma.coupon.updateMany).toHaveBeenCalledWith({
        where: { id: "coup_1", usageCount: { gt: 0 } },
        data: { usageCount: { decrement: 1 } },
      });

      expect(mockPrisma.productVariant.update).toHaveBeenCalledWith({
        where: { id: "var_1" },
        data: { stock: { increment: 2 } },
      });
    });
  });

  describe("RIV-REV-026 staff cannot mark a card order PAID", () => {
    it("rejects PENDING -> PAID for an ONLINE order with no write, stock or event side effect", async () => {
      mockPrisma.order.findUnique.mockResolvedValue({
        id: "ord_card",
        paymentMethod: PaymentMethod.ONLINE,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
      });
      await expect(service.transitionStatus("ord_card", OrderStatus.PAID, "admin_1")).rejects.toMatchObject({
        response: expect.objectContaining({ code: "ONLINE_PAYMENT_REQUIRES_PROVIDER_CONFIRMATION" }),
      });
      expect(mockPrisma.order.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.order.update).not.toHaveBeenCalled();
    });

    it.each([PaymentMethod.COD, PaymentMethod.INSTAPAY, PaymentMethod.VODAFONE_CASH])(
      "%s keeps its own paid path (not blocked by the card rule)",
      async (paymentMethod) => {
        mockPrisma.order.findUnique.mockResolvedValue({
          id: "ord_x",
          paymentMethod,
          status: OrderStatus.PENDING,
          paymentStatus: PaymentStatus.PENDING,
        });
        mockPrisma.order.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.order.findUniqueOrThrow.mockResolvedValue({ id: "ord_x", status: OrderStatus.PAID });
        await service.transitionStatus("ord_x", OrderStatus.PAID, "admin_1").catch((e) => {
          // any failure must not be the provider-confirmation rule
          expect(e?.response?.code).not.toBe("ONLINE_PAYMENT_REQUIRES_PROVIDER_CONFIRMATION");
        });
      },
    );
  });

  describe("RIV-REV-029 cancelling a paid COD order", () => {
    it("is refused: no cancellation, no stock/coupon release and no REFUNDED rewrite (cancel is not a cash return)", async () => {
      const paid = {
        id: "ord_paid",
        paymentMethod: PaymentMethod.COD,
        status: OrderStatus.PROCESSING,
        paymentStatus: PaymentStatus.PAID,
        couponId: "coup_1",
      };
      mockPrisma.order.findUnique.mockResolvedValue(paid);
      mockPrisma.order.updateMany.mockResolvedValue({ count: 0 }); // the paid guard in the WHERE matches nothing
      await expect(service.transitionStatus("ord_paid", OrderStatus.CANCELLED, "admin_1")).rejects.toMatchObject({
        response: expect.objectContaining({ code: "PAID_ORDER_CANCEL_REQUIRES_REFUND_RECORD" }),
      });
      expect(mockPrisma.order.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.productVariant.update).not.toHaveBeenCalled();
      expect(mockPrisma.coupon.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("expirePendingReservations", () => {
    it("should not expire COD orders because reservationExpiresAt is null", async () => {
      mockPrisma.order.findMany.mockResolvedValue([]); // No pending orders with reservationExpiresAt <= now

      const expiredCount = await service.expirePendingReservations();

      expect(expiredCount).toBe(0);
      expect(mockPrisma.order.findMany).toHaveBeenCalledWith({
        where: {
          status: OrderStatus.PENDING,
          reservationExpiresAt: { lte: expect.any(Date) },
        },
        orderBy: [{ reservationExpiresAt: "asc" }, { id: "asc" }],
        take: 101,
        select: { id: true },
      });
    });
  });
});
