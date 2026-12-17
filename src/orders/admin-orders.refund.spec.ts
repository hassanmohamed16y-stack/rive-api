import { Test, TestingModule } from "@nestjs/testing";
import { OrderStatus } from "../generated/prisma/client";
import { RefundsService } from "../refunds/refunds.service";
import { AdminOrdersController } from "./admin-orders.controller";
import { OrdersService } from "./orders.service";
import { PaymobService } from "../payment/paymob.service";

describe("AdminOrdersController", () => {
  let controller: AdminOrdersController;
  let ordersService: { findAll: jest.Mock; findByIdForAdmin: jest.Mock; transitionStatus: jest.Mock };
  let paymobService: { refundTransaction: jest.Mock; resolveUnknownRefund: jest.Mock; refundEligibility: jest.Mock };

  const refundsService = {
    forOrderPage: jest.fn().mockResolvedValue({ items: [{ id: "rf-1", status: "UNKNOWN" }], hasMore: false }),
  };

  beforeEach(async () => {
    ordersService = {
      findAll: jest.fn(),
      findByIdForAdmin: jest.fn(),
      transitionStatus: jest.fn(),
    };
    paymobService = {
      refundTransaction: jest.fn(),
      resolveUnknownRefund: jest.fn(),
      refundEligibility: jest.fn().mockResolvedValue({ allowed: true, code: null, returnId: null }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminOrdersController],
      providers: [
        { provide: OrdersService, useValue: ordersService },
        { provide: PaymobService, useValue: paymobService },
        { provide: RefundsService, useValue: refundsService },
      ],
    }).compile();

    controller = module.get<AdminOrdersController>(AdminOrdersController);
  });

  it("delegates admin order detail and status changes to the centralized state machine", async () => {
    ordersService.findByIdForAdmin.mockResolvedValue({ id: "order-1", status: OrderStatus.PENDING });
    ordersService.transitionStatus.mockResolvedValue({ id: "order-1", status: OrderStatus.SHIPPED });

    const fullAdmin = { user: { id: "admin-1", roleName: "full_admin", permissions: [] } } as any;
    await expect(controller.findOne("order-1", fullAdmin)).resolves.toMatchObject({
      status: OrderStatus.PENDING,
      refunds: [{ id: "rf-1", status: "UNKNOWN" }],
      refundsHasMore: false, // Phase 4B: refund attempts on the order detail
    });
    expect(refundsService.forOrderPage).toHaveBeenCalledWith("order-1");
    await expect(
      controller.updateStatus("order-1", { status: OrderStatus.SHIPPED }, {
        user: { id: "admin-1" },
      } as any),
    ).resolves.toMatchObject({ status: OrderStatus.SHIPPED });
    expect(ordersService.findByIdForAdmin).toHaveBeenCalledWith("order-1");
    expect(ordersService.transitionStatus).toHaveBeenCalledWith("order-1", OrderStatus.SHIPPED, "admin-1");
  });

  it("Phase 4B.1: refund attempts are in the order detail only with refunds.view (or full_admin)", async () => {
    refundsService.forOrderPage.mockClear();
    ordersService.findByIdForAdmin.mockResolvedValue({ id: "order-1", status: OrderStatus.PAID });
    const as = (permissions: string[]) => ({ user: { id: "admin-2", roleName: "custom", permissions } }) as any;

    const withoutView = await controller.findOne("order-1", as(["orders.view", "orders.refund", "refunds.resolve"]));
    expect(withoutView).not.toHaveProperty("refunds");
    expect(refundsService.forOrderPage).not.toHaveBeenCalled();

    await expect(controller.findOne("order-1", as(["orders.view", "refunds.view"]))).resolves.toMatchObject({
      refunds: [{ id: "rf-1", status: "UNKNOWN" }],
      refundsHasMore: false,
    });
    expect(refundsService.forOrderPage).toHaveBeenCalledWith("order-1");
  });

  it("delegates refund request to PaymobService refundTransaction", async () => {
    paymobService.refundTransaction.mockResolvedValue({
      orderId: "order-123",
      refundedAmount: 150.0,
      paymobResponse: { success: true },
    });

    const result = await controller.refundOrder("order-123", { amount: 150.0 });

    expect(paymobService.refundTransaction).toHaveBeenCalledWith("order-123", 150.0, {
      idempotencyKey: undefined,
      actorUserId: undefined,
    });
    expect(result).toEqual({
      orderId: "order-123",
      refundedAmount: 150.0,
      paymobResponse: { success: true },
    });
  });

  it("passes the Idempotency-Key and admin id to the refund", async () => {
    paymobService.refundTransaction.mockResolvedValue({ orderId: "order-123" });
    await controller.refundOrder("order-123", {}, "retry-key-001", { user: { id: "admin-7" } } as any);
    expect(paymobService.refundTransaction).toHaveBeenCalledWith("order-123", undefined, {
      idempotencyKey: "retry-key-001",
      actorUserId: "admin-7",
    });
  });

  it("resolve forwards refund, order, outcome, note and admin id", async () => {
    paymobService.resolveUnknownRefund.mockResolvedValue({ status: "FAILED" });
    await controller.resolveRefund(
      "order-123",
      "refund-9",
      { outcome: "FAILED", note: "not in Paymob", confirmVerified: true },
      { user: { id: "admin-7" } } as any,
    );
    expect(paymobService.resolveUnknownRefund).toHaveBeenCalledWith(
      "refund-9",
      { outcome: "FAILED", note: "not in Paymob", paymobReference: undefined, confirmVerified: true },
      "admin-7",
      "order-123",
    );
  });
});
