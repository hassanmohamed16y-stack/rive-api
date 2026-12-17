import { Test, TestingModule } from "@nestjs/testing";
import { EmailService } from "../email/email.service";
import { SettingsService } from "../settings/settings.service";
import { AdminNotificationsController } from "./admin-notifications.controller";
import { WhatsAppService } from "./whatsapp.service";

describe("AdminNotificationsController", () => {
  let controller: AdminNotificationsController;
  let whatsAppService: { sendTestMessage: jest.Mock };
  let emailService: { sendEmail: jest.Mock };
  let settingsService: { getAlertSettings: jest.Mock };

  beforeEach(async () => {
    whatsAppService = {
      sendTestMessage: jest.fn(),
    };
    emailService = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
    };
    settingsService = {
      getAlertSettings: jest.fn().mockResolvedValue({
        alertEmails: ["configured@rive.com"],
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminNotificationsController],
      providers: [
        { provide: WhatsAppService, useValue: whatsAppService },
        { provide: EmailService, useValue: emailService },
        { provide: SettingsService, useValue: settingsService },
      ],
    }).compile();

    controller = module.get<AdminNotificationsController>(AdminNotificationsController);
  });

  it("delegates test message sending to WhatsAppService", async () => {
    whatsAppService.sendTestMessage.mockResolvedValue({ success: true, messageId: "msg-123" });

    const result = await controller.testWhatsApp({
      recipientPhoneNumber: "+201234567890",
      message: "Test message",
    });

    expect(whatsAppService.sendTestMessage).toHaveBeenCalledWith("+201234567890"); // P2b-S3-013: fixed text only
    expect(result).toEqual({ success: true, messageId: "msg-123" });
  });

  it("sends test alert email to a provided target that is one of the configured alert emails", async () => {
    settingsService.getAlertSettings.mockResolvedValue({ alertEmails: ["configured@rive.com", "custom@example.com"] });
    const result = await controller.testAlert({ email: "custom@example.com" });

    expect(emailService.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "custom@example.com",
        subject: "RIVÉ System Test Alert",
      }),
    );
    expect(result).toEqual({
      success: true,
      message: "Test alert email sent successfully.",
      sentTo: "custom@example.com",
    });
  });

  it("sends test alert email using alert settings fallback email when dto email is missing", async () => {
    const result = await controller.testAlert({});

    expect(settingsService.getAlertSettings).toHaveBeenCalled();
    expect(emailService.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "configured@rive.com",
        subject: "RIVÉ System Test Alert",
      }),
    );
    expect(result).toEqual({
      success: true,
      message: "Test alert email sent successfully.",
      sentTo: "configured@rive.com",
    });
  });

  it("P2b-S3-013: with no alert email configured there is no hard-coded fallback (400)", async () => {
    settingsService.getAlertSettings.mockResolvedValueOnce({ alertEmails: [] });
    await expect(controller.testAlert({})).rejects.toThrow(/No alert e-mail is configured/);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });
});
