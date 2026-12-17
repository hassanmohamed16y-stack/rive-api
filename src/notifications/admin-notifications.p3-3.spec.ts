/** P2b-S3-013: the test endpoints cannot be used as a free sender of arbitrary text to arbitrary recipients. */
import "reflect-metadata";
import { BadRequestException } from "@nestjs/common";
import { AdminNotificationsController } from "./admin-notifications.controller";

describe("P2b-S3-013 admin test notifications", () => {
  const make = (alertEmails: string[]) => {
    const whatsApp = { sendTestMessage: jest.fn().mockResolvedValue({ success: true }) };
    const email = { sendEmail: jest.fn().mockResolvedValue(undefined) };
    const settings = { getAlertSettings: jest.fn().mockResolvedValue({ alertEmails }) };
    return {
      whatsApp,
      email,
      settings,
      c: new AdminNotificationsController(whatsApp as any, email as any, settings as any),
    };
  };

  it("test alert refuses an e-mail address that is not one of the configured alert recipients", async () => {
    const { c, email } = make(["owner@rive.test"]);
    await expect(c.testAlert({ email: "victim@example.com" })).rejects.toBeInstanceOf(BadRequestException);
    expect(email.sendEmail).not.toHaveBeenCalled();
    await expect(c.testAlert({ email: "OWNER@rive.test" })).resolves.toMatchObject({ sentTo: "owner@rive.test" });
  });

  it("test alert has no hard-coded fallback: with nothing configured it asks to configure a recipient", async () => {
    const { c, email } = make([]);
    await expect(c.testAlert({})).rejects.toBeInstanceOf(BadRequestException);
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it("the WhatsApp test always sends the fixed test text, never caller-supplied content", async () => {
    const { c, whatsApp } = make([]);
    await c.testWhatsApp({ recipientPhoneNumber: "+201234567890", message: "Buy now at evil.example" });
    expect(whatsApp.sendTestMessage).toHaveBeenCalledWith("+201234567890");
  });

  it("the WhatsApp test has its own tight throttle (an arbitrary number must not be messaged in a loop)", () => {
    const fn = AdminNotificationsController.prototype.testWhatsApp;
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", fn)).toBeLessThanOrEqual(5);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", fn)).toBeGreaterThanOrEqual(3_600_000);
  });
});
