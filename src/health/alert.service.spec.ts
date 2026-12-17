import { Test, TestingModule } from "@nestjs/testing";
import { AlertService } from "./alert.service";
import { EmailService } from "../email/email.service";

describe("AlertService", () => {
  let alertService: AlertService;
  let emailService: { sendEmail: jest.Mock; isConfigured: jest.Mock };

  const originalEnv = process.env;

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      ADMIN_ALERT_EMAIL: "admin@rive.com",
    };

    emailService = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
      isConfigured: jest.fn().mockReturnValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [AlertService, { provide: EmailService, useValue: emailService }],
    }).compile();

    alertService = module.get<AlertService>(AlertService);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("EMAIL-01: the alert details and key are escaped in the HTML body (a crafted URL in an error message cannot plant a link in a system mail)", async () => {
    await alertService.sendAlert(
      'KEY"><b>x</b>',
      "Subject",
      'POST /api/v1/x<a href="https://evil.example">click</a> failed',
    );
    const mail = emailService.sendEmail.mock.calls[0][0] as { html: string; text: string };
    expect(mail.html).not.toContain("<a href");
    expect(mail.html).not.toContain("<b>x</b>");
    expect(mail.html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;click&lt;/a&gt;");
    expect(mail.text).toContain("click"); // the plain-text part is plain text
  });

  it("skips alert if ADMIN_ALERT_EMAIL is not set", async () => {
    delete process.env.ADMIN_ALERT_EMAIL;

    const result = await alertService.sendAlert("TEST_ALERT", "Subject", "Details");

    expect(result).toBe(false);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it("sends email alert when ADMIN_ALERT_EMAIL is configured", async () => {
    const result = await alertService.sendAlert("TEST_ALERT", "Subject Test", "Details Test");

    expect(result).toBe(true);
    expect(emailService.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "admin@rive.com",
        subject: "[RIVÉ ALERT] Subject Test",
      }),
    );
  });

  it("throttles duplicate alerts within 15 minutes window", async () => {
    const firstResult = await alertService.sendAlert("DATABASE_FAILURE", "Subject 1", "Details 1");
    expect(firstResult).toBe(true);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);

    // Immediate second call with same alertKey
    const secondResult = await alertService.sendAlert("DATABASE_FAILURE", "Subject 2", "Details 2");
    expect(secondResult).toBe(false);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);

    // Call with a different alert key should succeed
    const thirdResult = await alertService.sendAlert("UNHANDLED_EXCEPTION", "Subject 3", "Details 3");
    expect(thirdResult).toBe(true);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(2);
  });

  describe("RIV-REV-061: failures never start the success cooldown", () => {
    it("a failed send does not throttle later alerts for 15 minutes", async () => {
      jest.useFakeTimers();
      try {
        emailService.sendEmail.mockRejectedValueOnce(new Error("provider down"));
        expect(await alertService.sendAlert("K", "S", "D")).toBe(false);
        // inside the short failure backoff: still not re-sent
        expect(await alertService.sendAlert("K", "S", "D")).toBe(false);
        expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
        // after the backoff (<< 15 min) the alert is retried and succeeds
        jest.setSystemTime(Date.now() + 61_000);
        expect(await alertService.sendAlert("K", "S", "D")).toBe(true);
        expect(emailService.sendEmail).toHaveBeenCalledTimes(2);
        // and only now does the success cooldown apply
        jest.setSystemTime(Date.now() + 61_000);
        expect(await alertService.sendAlert("K", "S", "D")).toBe(false);
        expect(emailService.sendEmail).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it("no provider configured: nothing is sent and no cooldown is recorded", async () => {
      emailService.isConfigured.mockReturnValue(false);
      expect(await alertService.sendAlert("K", "S", "D")).toBe(false);
      emailService.isConfigured.mockReturnValue(true);
      expect(await alertService.sendAlert("K", "S", "D")).toBe(true);
    });

    it("concurrent identical alerts send one email", async () => {
      let release!: () => void;
      emailService.sendEmail.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
      const first = alertService.sendAlert("K", "S", "D");
      expect(await alertService.sendAlert("K", "S", "D")).toBe(false);
      release();
      expect(await first).toBe(true);
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    });
  });
});
