import "reflect-metadata";
import { BadRequestException } from "@nestjs/common";
import { PaymentController, PAYMOB_WEBHOOK_THROTTLE_LIMIT } from "./payment.controller";

/**
 * P2b-S1-006: a repeated or non-text `?hmac=` is a malformed request (400), never a TypeError (500 + team alert),
 * and the callback route has a ceiling instead of `@SkipThrottle`.
 */
describe("Paymob webhook input validation (P2b-S1-006)", () => {
  const build = () => {
    const paymob = { handleWebhook: jest.fn().mockResolvedValue({ ok: true }) };
    return { controller: new PaymentController({} as never, paymob as never), paymob };
  };
  const req = (headers: Record<string, unknown> = {}) => ({ body: { obj: { id: 1 } }, headers }) as never;

  it.each([[["a", "b"]], [{ x: "1" }], [123], [true]])(
    "?hmac=%j is refused with a 400 before the service runs",
    async (bad) => {
      const { controller, paymob } = build();
      await expect(controller.handlePaymobWebhook(req(), bad)).rejects.toBeInstanceOf(BadRequestException);
      expect(paymob.handleWebhook).not.toHaveBeenCalled();
    },
  );

  it("a non-text hmac header is refused with a 400", async () => {
    const { controller } = build();
    await expect(controller.handlePaymobWebhook(req({ hmac: ["x", "y"] }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a normal text hmac (query or header) still reaches the service", async () => {
    const { controller, paymob } = build();
    await controller.handlePaymobWebhook(req(), "abc123");
    await controller.handlePaymobWebhook(req({ "x-paymob-hmac": "from-header" }));
    expect(paymob.handleWebhook).toHaveBeenNthCalledWith(1, { obj: { id: 1 } }, "abc123");
    expect(paymob.handleWebhook).toHaveBeenNthCalledWith(2, { obj: { id: 1 } }, "from-header");
  });

  it("the route is rate limited (not @SkipThrottle) with a generous ceiling", () => {
    const handler = PaymentController.prototype.handlePaymobWebhook;
    expect(Reflect.getMetadata("THROTTLER:SKIPdefault", handler)).not.toBe(true);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(PAYMOB_WEBHOOK_THROTTLE_LIMIT);
  });
});
