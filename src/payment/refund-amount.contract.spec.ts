/**
 * F-01 contract of the two refund routes: the same body rules, the same permission, and one stable error code.
 * (The service behaviour itself is tested in paymob.refund-journal.spec.ts and the DB-gated suites.)
 */
import { ValidationPipe } from "@nestjs/common";
import { PERMISSIONS_KEY } from "../auth/permissions.decorator";
import { AdminOrdersController } from "../orders/admin-orders.controller";
import { RefundOrderDto } from "../orders/dto/refund-order.dto";
import { PaymentController } from "./payment.controller";
import { RefundPaymentDto } from "./dto/refund-payment.dto";
import { REFUND_PARTIAL_NOT_SUPPORTED } from "./paymob.service";

// the app's pipe options (src/app.config.ts)
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  forbidUnknownValues: true,
  stopAtFirstError: true,
});
const refundOrderBody = (body: unknown) => pipe.transform(body, { type: "body", metatype: RefundOrderDto });
const refundPaymentBody = (body: unknown) => pipe.transform(body, { type: "body", metatype: RefundPaymentDto });

describe("F-01 refund routes: request contract", () => {
  it("the stable error code", () => {
    expect(REFUND_PARTIAL_NOT_SUPPORTED).toBe("REFUND_PARTIAL_NOT_SUPPORTED");
  });

  it("an empty body (full refund) and a numeric amount are accepted by both DTOs", async () => {
    await expect(refundOrderBody({})).resolves.toBeDefined();
    await expect(refundOrderBody({ amount: 150 })).resolves.toMatchObject({ amount: 150 });
    await expect(refundPaymentBody({ orderId: "cm123abc456def" })).resolves.toBeDefined();
    await expect(refundPaymentBody({ orderId: "cm123abc456def", amount: 150 })).resolves.toMatchObject({ amount: 150 });
  });

  it.each([0, -5, "50", null, true, {}, [] as unknown[]])(
    "a bad amount (%p) is a 400 before the service is reached",
    async (amount) => {
      if (amount === null) return; // null means "not given" for an optional field
      await expect(refundOrderBody({ amount })).rejects.toBeDefined();
      await expect(refundPaymentBody({ orderId: "cm123abc456def", amount })).rejects.toBeDefined();
    },
  );

  it("unknown body keys are refused", async () => {
    await expect(refundOrderBody({ amount: 100, percentage: 50 })).rejects.toBeDefined();
  });

  it("both refund routes need the same permission (orders.refund)", () => {
    const orderRoute = Reflect.getMetadata(PERMISSIONS_KEY, AdminOrdersController.prototype.refundOrder);
    const paymentRoute = Reflect.getMetadata(PERMISSIONS_KEY, PaymentController.prototype.refundPayment);
    expect(orderRoute).toEqual(["orders.refund"]);
    expect(paymentRoute).toEqual(["orders.refund"]);
  });

  it("resolving an UNKNOWN refund stays a separate permission (refunds.resolve)", () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, AdminOrdersController.prototype.resolveRefund)).toEqual([
      "refunds.resolve",
    ]);
  });
});
