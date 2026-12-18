import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { hashGuestToken } from "../common/utils/order-ownership";
import { OrderStatus, PaymentMethod, PaymentStatus } from "../generated/prisma/client";
import { OrdersService, isTransferMethod } from "./orders.service";

/** InstaPay / Vodafone Cash: screenshot upload by the customer, confirmation by the owner. */
describe("Transfer payments (InstaPay / Vodafone Cash)", () => {
  const order = (over: Record<string, unknown> = {}) => ({
    id: "ord_1",
    orderNumber: "RIV-1",
    userId: null,
    guestAccessTokenHash: hashGuestToken("guest-token-123"),
    guestAccessTokenExpiresAt: new Date(Date.now() + 86_400_000),
    paymentMethod: PaymentMethod.INSTAPAY,
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    totalAmount: 650,
    customerName: "Mona",
    ...over,
  });
  const file = { buffer: Buffer.from("x"), mimetype: "image/png", size: 1, originalname: "s.png" } as never;
  const guest = { guestAccessToken: "guest-token-123" };

  let prisma: any;
  let audit: any;
  let upload: any;
  let push: any;
  let service: OrdersService;

  beforeEach(() => {
    prisma = {
      order: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    audit = { record: jest.fn().mockResolvedValue(undefined), recordStrict: jest.fn().mockResolvedValue(undefined) };
    upload = {
      uploadPrivateImage: jest.fn().mockResolvedValue({ ref: "cloudinary-private:rive-payment-proofs/p.jpg" }),
      privateImageUrl: jest.fn((ref: string) =>
        ref.startsWith("cloudinary-private:") ? "https://api.cloudinary.com/signed-1h" : ref,
      ),
    };
    push = {
      notify: jest.fn().mockResolvedValue(true),
      draft: jest.fn((kind, title, body, url) => ({ kind, title, body, url })),
    };
    service = new OrdersService(prisma, audit, undefined, undefined, upload, push);
  });

  it("knows which methods are transfers", () => {
    expect(isTransferMethod(PaymentMethod.INSTAPAY)).toBe(true);
    expect(isTransferMethod(PaymentMethod.VODAFONE_CASH)).toBe(true);
    expect(isTransferMethod(PaymentMethod.COD)).toBe(false);
    expect(isTransferMethod(PaymentMethod.ONLINE)).toBe(false);
  });

  describe("findByIdForAdmin", () => {
    it("gives the dashboard a one-hour link for a private screenshot, and leaves old public links alone", async () => {
      prisma.order.findUnique.mockResolvedValueOnce(
        order({ paymentProofUrl: "cloudinary-private:rive-payment-proofs/p.jpg" }),
      );
      expect((await service.findByIdForAdmin("ord_1")).paymentProofUrl).toBe("https://api.cloudinary.com/signed-1h");
      prisma.order.findUnique.mockResolvedValueOnce(order({ paymentProofUrl: "https://res.cloudinary.com/x/old.jpg" }));
      expect((await service.findByIdForAdmin("ord_1")).paymentProofUrl).toBe("https://res.cloudinary.com/x/old.jpg");
    });
  });

  describe("uploadPaymentProof", () => {
    it("saves the screenshot in its own folder, extends the hold once to 72h and tells the dashboard", async () => {
      prisma.order.findUnique.mockResolvedValue(order());

      const res = await service.uploadPaymentProof("RIV-1", file, guest);

      expect(upload.uploadPrivateImage).toHaveBeenCalledWith(file, "rive-payment-proofs");
      // P2-C-001: a claim (compare-and-set) first, then the write that stores the proof
      expect(prisma.order.updateMany).toHaveBeenCalledTimes(2);
      expect(prisma.order.updateMany).toHaveBeenLastCalledWith({
        where: {
          id: "ord_1",
          status: OrderStatus.PENDING,
          paymentStatus: PaymentStatus.PENDING,
          paymentProofUrl: null,
        },
        data: expect.objectContaining({
          paymentProofUrl: "cloudinary-private:rive-payment-proofs/p.jpg",
          reservationExpiresAt: expect.any(Date),
        }),
      });
      expect(push.notify).toHaveBeenCalledWith(
        expect.stringMatching(/^transfer-proof:ord_1:/),
        expect.objectContaining({ kind: "payment.transfer_proof", url: "/dashboard/orders/ord_1" }),
      );
      expect(res.paymentProofUrl).toBe("cloudinary-private:rive-payment-proofs/p.jpg");
    });

    it("never clears the expiry, and a second screenshot does not extend the hold again", async () => {
      prisma.order.findUnique.mockResolvedValue(order({ paymentProofAt: new Date(Date.now() - 1000) }));

      await service.uploadPaymentProof("RIV-1", file, guest);

      const data = prisma.order.updateMany.mock.calls[1][0].data;
      expect(data).not.toHaveProperty("reservationExpiresAt");
    });

    it("extends the first screenshot's hold by about 72 hours, not forever", async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      const before = Date.now();

      await service.uploadPaymentProof("RIV-1", file, guest);

      const expiry: Date = prisma.order.updateMany.mock.calls[1][0].data.reservationExpiresAt;
      const hours = (expiry.getTime() - before) / 3_600_000;
      expect(hours).toBeGreaterThan(71.9);
      expect(hours).toBeLessThan(72.1);
    });

    it("asks for a file when none is sent", async () => {
      await expect(service.uploadPaymentProof("RIV-1", undefined, guest)).rejects.toBeInstanceOf(BadRequestException);
    });

    it("hides other people's orders (wrong guest token → 404)", async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      await expect(
        service.uploadPaymentProof("RIV-1", file, { guestAccessToken: "someone-else" }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(upload.uploadPrivateImage).not.toHaveBeenCalled();
    });

    it("refuses cash-on-delivery orders", async () => {
      prisma.order.findUnique.mockResolvedValue(order({ paymentMethod: PaymentMethod.COD }));
      await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toBeInstanceOf(BadRequestException);
    });

    it("refuses an order that was already paid or cancelled", async () => {
      prisma.order.findUnique.mockResolvedValue(order({ status: OrderStatus.EXPIRED }));
      await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toBeInstanceOf(BadRequestException);
      prisma.order.findUnique.mockResolvedValue(order({ paymentStatus: PaymentStatus.PAID }));
      await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toBeInstanceOf(BadRequestException);
    });

    it("refuses when the order expired while the photo was uploading", async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      prisma.order.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.uploadPaymentProof("RIV-1", file, guest)).rejects.toBeInstanceOf(BadRequestException);
      expect(push.notify).not.toHaveBeenCalled();
    });
  });

  describe("confirmTransferPayment", () => {
    it("marks a waiting transfer order as paid", async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      const spy = jest
        .spyOn(service, "transitionStatus")
        .mockResolvedValue({ id: "ord_1", status: OrderStatus.PAID } as never);
      await service.confirmTransferPayment("ord_1", "admin_1");
      expect(spy).toHaveBeenCalledWith("ord_1", OrderStatus.PAID, "admin_1");
    });

    it("is safe to press twice", async () => {
      prisma.order.findUnique.mockResolvedValue(order({ status: OrderStatus.PAID, paymentStatus: PaymentStatus.PAID }));
      const details = jest.spyOn(service, "findByIdForAdmin").mockResolvedValue({ id: "ord_1" } as never);
      const spy = jest.spyOn(service, "transitionStatus");
      await service.confirmTransferPayment("ord_1", "admin_1");
      expect(spy).not.toHaveBeenCalled();
      expect(details).toHaveBeenCalled();
    });

    it("refuses a cancelled order and non-transfer orders", async () => {
      prisma.order.findUnique.mockResolvedValue(order({ status: OrderStatus.CANCELLED }));
      await expect(service.confirmTransferPayment("ord_1")).rejects.toBeInstanceOf(ConflictException);
      prisma.order.findUnique.mockResolvedValue(order({ paymentMethod: PaymentMethod.COD }));
      await expect(service.confirmTransferPayment("ord_1")).rejects.toBeInstanceOf(BadRequestException);
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.confirmTransferPayment("nope")).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
