import { BadRequestException, NotFoundException } from "@nestjs/common";
import { UserRole } from "../generated/prisma/client";
import { CustomersService } from "./customers.service";

/** T8: a customer can download their own data; it never contains secrets or other people's data. */
describe("CustomersService.exportOwnData", () => {
  const baseUser = {
    id: "u1",
    fullName: "Test Customer",
    email: "customer@example.test",
    role: UserRole.CUSTOMER,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    emailVerifiedAt: null,
    lastLoginAt: null,
    deletedAt: null,
  };
  let prisma: {
    user: { findUnique: jest.Mock };
    order: { findMany: jest.Mock };
    wishlistItem: { findMany: jest.Mock };
    review: { findMany: jest.Mock };
    dataDeletionRequest: { findMany: jest.Mock };
  };
  let audit: { record: jest.Mock };
  let service: CustomersService;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(baseUser) },
      order: { findMany: jest.fn().mockResolvedValue([{ orderNumber: "RV-1" }]) },
      wishlistItem: { findMany: jest.fn().mockResolvedValue([]) },
      review: { findMany: jest.fn().mockResolvedValue([]) },
      dataDeletionRequest: { findMany: jest.fn().mockResolvedValue([]) },
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new CustomersService(prisma as never, audit as never, {} as never);
  });

  it("returns account, orders, wishlist, reviews and deletion requests of that user only", async () => {
    const out = await service.exportOwnData("u1");
    expect(out.account).toEqual({
      id: "u1",
      fullName: "Test Customer",
      email: "customer@example.test",
      createdAt: baseUser.createdAt,
      emailVerifiedAt: null,
      lastLoginAt: null,
    });
    expect(out.orders).toEqual([{ orderNumber: "RV-1" }]);
    expect(prisma.order.findMany.mock.calls[0][0].where).toEqual({ userId: "u1" });
    expect(prisma.wishlistItem.findMany.mock.calls[0][0].where).toEqual({ customerId: "u1" });
    expect(prisma.review.findMany.mock.calls[0][0].where).toEqual({ customerId: "u1" });
    expect(prisma.dataDeletionRequest.findMany.mock.calls[0][0].where).toEqual({ userId: "u1" });
  });

  it("never selects secrets, internal notes, tokens or IP addresses", async () => {
    await service.exportOwnData("u1");
    const keys = new Set<string>();
    const walk = (o: unknown) => {
      if (o && typeof o === "object") {
        for (const [k, v] of Object.entries(o)) {
          keys.add(k);
          walk(v);
        }
      }
    };
    walk([
      prisma.user.findUnique.mock.calls[0][0].select,
      prisma.order.findMany.mock.calls[0][0].select,
      prisma.review.findMany.mock.calls[0][0].select,
    ]);
    for (const forbidden of [
      "passwordHash",
      "passwordResetToken",
      "emailVerificationToken",
      "twoFactorSecretEnc",
      "internalNotes",
      "ip",
      "ipAddress",
      "userAgent",
      "paymentProofUrl",
      "guestAccessToken",
      "idempotencyKey",
      "paymobIntentionId",
      "paymobTransactionId",
    ]) {
      expect(keys.has(forbidden)).toBe(false);
    }
  });

  it("bounds the work per request", async () => {
    await service.exportOwnData("u1");
    expect(prisma.order.findMany.mock.calls[0][0].take).toBe(1000);
  });

  it("writes an audit entry with counts only (no personal data)", async () => {
    await service.exportOwnData("u1");
    expect(audit.record).toHaveBeenCalledWith({
      userId: "u1",
      action: "customer.data_export",
      entityType: "User",
      entityId: "u1",
      changes: { orders: 1, wishlist: 0, reviews: 0 },
    });
  });

  it("refuses staff accounts and unknown or erased users", async () => {
    prisma.user.findUnique.mockResolvedValueOnce({ ...baseUser, role: UserRole.ADMIN });
    await expect(service.exportOwnData("u1")).rejects.toBeInstanceOf(BadRequestException);
    prisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(service.exportOwnData("nope")).rejects.toBeInstanceOf(NotFoundException);
    prisma.user.findUnique.mockResolvedValueOnce({ ...baseUser, deletedAt: new Date() });
    await expect(service.exportOwnData("u1")).rejects.toBeInstanceOf(NotFoundException);
  });
});
