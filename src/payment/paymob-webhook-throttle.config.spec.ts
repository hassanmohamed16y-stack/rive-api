/** P3 3.2: the Paymob webhook rate limit is set by PAYMOB_WEBHOOK_THROTTLE_LIMIT (default 120 per minute per IP). */
import { getPaymobWebhookThrottleLimit } from "../common/utils/throttling";

describe("getPaymobWebhookThrottleLimit", () => {
  const original = process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT;
  afterEach(() => {
    if (original === undefined) delete process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT;
    else process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT = original;
  });

  it("defaults to 120 when unset or blank", () => {
    delete process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT;
    expect(getPaymobWebhookThrottleLimit()).toBe(120);
    process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT = "  ";
    expect(getPaymobWebhookThrottleLimit()).toBe(120);
  });

  it("reads a positive whole number", () => {
    process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT = " 300 ";
    expect(getPaymobWebhookThrottleLimit()).toBe(300);
  });

  it.each(["0", "-5", "abc", "1.5", "12x", "99999999999"])(
    "falls back to 120 for the unusable value %p (0 would block every callback)",
    (v) => {
      process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT = v;
      expect(getPaymobWebhookThrottleLimit()).toBe(120);
    },
  );

  it("the route uses it: the limit metadata follows the variable at load time", () => {
    process.env.PAYMOB_WEBHOOK_THROTTLE_LIMIT = "45";
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PaymentController } = require("./payment.controller");
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", PaymentController.prototype.handlePaymobWebhook)).toBe(45);
    });
  });
});
