import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { InternalOrdersController } from "./internal-orders.controller";

describe("InternalOrdersController", () => {
  const ORIGINAL_ENV = { ...process.env };
  const ordersService = { expirePendingReservationsBatch: jest.fn() };
  const paymobService = { reconcilePayments: jest.fn() };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.clearAllMocks();
  });

  function createController() {
    return new InternalOrdersController(ordersService as any, paymobService as any);
  }

  it("rejects when INTERNAL_CRON_SECRET is not configured", async () => {
    delete process.env.INTERNAL_CRON_SECRET;
    const controller = createController();

    await expect(controller.expireReservations("anything")).rejects.toBeInstanceOf(ForbiddenException);
    expect(ordersService.expirePendingReservationsBatch).not.toHaveBeenCalled();
  });

  it("rejects a missing or incorrect secret using a timing-safe comparison", async () => {
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    const controller = createController();

    await expect(controller.expireReservations(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.expireReservations("wrong-secret")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(ordersService.expirePendingReservationsBatch).not.toHaveBeenCalled();
  });

  it("expires reservations when the secret matches", async () => {
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    ordersService.expirePendingReservationsBatch.mockResolvedValue({
      expiredCount: 3,
      processed: 3,
      failed: 0,
      hasMore: true,
      timedOut: false,
    });
    const controller = createController();

    const result = await controller.expireReservations("a-secure-internal-cron-secret-32-chars-min");

    expect(result).toEqual({ expiredCount: 3, processed: 3, failed: 0, hasMore: true, timedOut: false });
    expect(ordersService.expirePendingReservationsBatch).toHaveBeenCalledTimes(1);
  });

  it("triggers paymob reconciliation when secret matches with default days=2", async () => {
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    paymobService.reconcilePayments.mockResolvedValue({
      checkedCount: 5,
      repairedCount: 0,
      manualReviewCount: 0,
      mismatchesCount: 0,
      unlinkedIntentions: 0,
      failedChecks: 0,
      mismatches: [],
      scan: { pages: 1, scanned: 5, hasMore: false, nextCursor: null, resumed: false },
    });
    const controller = createController();

    const result = await controller.reconcilePaymob("a-secure-internal-cron-secret-32-chars-min");

    expect(result).toEqual({
      checkedCount: 5,
      repairedCount: 0,
      manualReviewCount: 0,
      mismatchesCount: 0,
      unlinkedIntentions: 0,
      failedChecks: 0,
      mismatches: [],
      scan: { pages: 1, scanned: 5, hasMore: false, nextCursor: null, resumed: false },
    });
    expect(paymobService.reconcilePayments).toHaveBeenCalledWith(2, false, undefined);
  });

  it("passes custom days and audit flag to reconcilePayments when secret matches", async () => {
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    paymobService.reconcilePayments.mockResolvedValue({ checkedCount: 0, scan: { hasMore: false } });
    const controller = createController();

    await controller.reconcilePaymob("a-secure-internal-cron-secret-32-chars-min", "7", "true");

    expect(paymobService.reconcilePayments).toHaveBeenCalledWith(7, true, undefined);
  });

  it("rejects invalid days parameter", async () => {
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    const controller = createController();

    await expect(controller.reconcilePaymob("a-secure-internal-cron-secret-32-chars-min", "invalid")).rejects.toThrow(
      "days parameter must be an integer between 1 and 30",
    );

    await expect(controller.reconcilePaymob("a-secure-internal-cron-secret-32-chars-min", "100")).rejects.toThrow(
      "days parameter must be an integer between 1 and 30",
    );
  });
});
