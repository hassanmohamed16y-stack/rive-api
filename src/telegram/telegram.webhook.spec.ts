import { UnauthorizedException } from "@nestjs/common";
import { TelegramWebhookController } from "./telegram.controller";

describe("TelegramWebhookController (RIV-REV-046)", () => {
  const mk = (over: Record<string, unknown> = {}) => {
    const telegram = {
      isEnabled: () => true,
      webhookSecret: () => "s3cret",
      acceptUpdate: jest.fn().mockResolvedValue({ stored: true, duplicate: false, updateId: 9 }),
      processInbox: jest.fn().mockResolvedValue({ processed: 1, failed: 0, dead: 0 }),
      ...over,
    };
    return { telegram, controller: new TelegramWebhookController(telegram as never) };
  };
  it("rejects a wrong secret and stores nothing", async () => {
    const { telegram, controller } = mk();
    await expect(controller.webhook({ update_id: 1 }, "nope")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(telegram.acceptUpdate).not.toHaveBeenCalled();
  });
  it("stores the update, then processes that one update, then acknowledges", async () => {
    const { telegram, controller } = mk();
    await expect(controller.webhook({ update_id: 9 }, "s3cret")).resolves.toEqual({ ok: true });
    expect(telegram.processInbox).toHaveBeenCalledWith(1, expect.any(Date), 9);
  });
  it("a redelivered update is acknowledged without being processed again", async () => {
    const { telegram, controller } = mk({
      acceptUpdate: jest.fn().mockResolvedValue({ stored: false, duplicate: true, updateId: 9 }),
    });
    await expect(controller.webhook({ update_id: 9 }, "s3cret")).resolves.toEqual({ ok: true });
    expect(telegram.processInbox).not.toHaveBeenCalled();
  });
  it("a handler failure after storing still acknowledges (the inbox retries it)", async () => {
    const { controller } = mk({ processInbox: jest.fn().mockRejectedValue(new Error("boom")) });
    await expect(controller.webhook({ update_id: 9 }, "s3cret")).resolves.toEqual({ ok: true });
  });
  it("a storage failure is NOT acknowledged, so Telegram redelivers", async () => {
    const { controller } = mk({ acceptUpdate: jest.fn().mockRejectedValue(new Error("db down")) });
    await expect(controller.webhook({ update_id: 9 }, "s3cret")).rejects.toThrow("db down");
  });
});
