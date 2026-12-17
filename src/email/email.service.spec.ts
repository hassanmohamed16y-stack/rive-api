import { Logger } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { EmailService } from "./email.service";

describe("EmailService", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  async function createService(): Promise<EmailService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [EmailService],
    }).compile();

    return module.get<EmailService>(EmailService);
  }

  it("logs warning and skips sending when EMAIL_PROVIDER_API_KEY is not set", async () => {
    delete process.env.EMAIL_PROVIDER_API_KEY;
    const loggerSpy = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    const fetchSpy = jest.spyOn(globalThis, "fetch");

    const service = await createService();
    await service.sendEmail({
      to: "test@example.com",
      subject: "Test Subject",
      html: "<p>Test</p>",
    });

    expect(loggerSpy).toHaveBeenCalledWith(
      expect.stringContaining("EMAIL_PROVIDER_API_KEY is not set; email NOT sent"),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    // P2-D-003: never the recipient address in logs
    expect(JSON.stringify(loggerSpy.mock.calls)).not.toContain("test@example.com");
  });

  it("P3-4-D003: provider response body (may echo the address) is never logged", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "k";
    const err = jest.spyOn(Logger.prototype, "error").mockImplementation();
    jest.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 422,
      text: jest.fn().mockResolvedValue("The to address victim@example.com is invalid"),
    } as unknown as Response);
    const service = await createService();
    await expect(service.sendEmail({ to: "victim@example.com", subject: "s", html: "x" })).rejects.toThrow();
    expect(JSON.stringify(err.mock.calls)).not.toContain("victim@example.com");
  });

  it("sends email successfully when EMAIL_PROVIDER_API_KEY is set", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    process.env.EMAIL_FROM_ADDRESS = "custom-from@example.com";
    process.env.EMAIL_PROVIDER_API_URL = "https://api.custom-email.com/send";

    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: jest.fn().mockResolvedValue('{"id": "msg_123"}'),
    } as unknown as Response);

    const service = await createService();
    await service.sendEmail({
      to: "recipient@example.com",
      subject: "Hello World",
      html: "<h1>Hello</h1>",
      text: "Hello",
    });

    expect(fetchSpy).toHaveBeenCalledWith("https://api.custom-email.com/send", {
      method: "POST",
      signal: expect.any(AbortSignal),
      headers: {
        Authorization: "Bearer test-api-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "custom-from@example.com",
        to: ["recipient@example.com"],
        subject: "Hello World",
        html: "<h1>Hello</h1>",
        text: "Hello",
      }),
    });
  });

  it("uses default fallback fromAddress and apiUrl when env vars are missing", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    delete process.env.EMAIL_FROM_ADDRESS;
    delete process.env.EMAIL_PROVIDER_API_URL;

    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: jest.fn().mockResolvedValue('{"id": "msg_456"}'),
    } as unknown as Response);

    const service = await createService();
    await service.sendEmail({
      to: "recipient@example.com",
      subject: "Hello Default",
      html: "<p>Default</p>",
    });

    expect(fetchSpy).toHaveBeenCalledWith("https://api.resend.com/emails", {
      method: "POST",
      signal: expect.any(AbortSignal),
      headers: {
        Authorization: "Bearer test-api-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "no-reply@example.com",
        to: ["recipient@example.com"],
        subject: "Hello Default",
        html: "<p>Default</p>",
      }),
    });
  });

  it("handles provider error responses correctly", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    const loggerSpy = jest.spyOn(Logger.prototype, "error").mockImplementation();

    jest.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 400,
      text: jest.fn().mockResolvedValue("Invalid recipient"),
    } as unknown as Response);

    const service = await createService();

    await expect(
      service.sendEmail({
        to: "invalid-email",
        subject: "Bad Request",
        html: "<p>Fail</p>",
      }),
    ).rejects.toThrow("Email provider request failed with status 400");

    expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to send email: provider status 400"));
    expect(JSON.stringify(loggerSpy.mock.calls)).not.toContain("Invalid recipient");
    expect(JSON.stringify(loggerSpy.mock.calls)).not.toContain("invalid-email");
  });

  it("handles non-ok response with text parsing error gracefully", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    const loggerSpy = jest.spyOn(Logger.prototype, "error").mockImplementation();

    jest.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 500,
      text: jest.fn().mockRejectedValue(new Error("Network response error")),
    } as unknown as Response);

    const service = await createService();

    await expect(
      service.sendEmail({
        to: "user@example.com",
        subject: "Server Error",
        html: "<p>Fail</p>",
      }),
    ).rejects.toThrow("Email provider request failed with status 500");

    expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to send email: provider status 500"));
    expect(JSON.stringify(loggerSpy.mock.calls)).not.toContain("user@example.com");
  });

  const sentBody = (fetchSpy: jest.SpyInstance) =>
    JSON.parse((fetchSpy.mock.calls[0][1] as { body: string }).body) as {
      subject: string;
      html: string;
      text: string;
      to: string[];
    };
  const okFetch = () =>
    jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, status: 200, text: jest.fn().mockResolvedValue("{}") } as unknown as Response);

  it("sendPasswordResetEmail: Arabic RTL mail with a link to the configured dashboard, and the token as a fallback", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    process.env.ADMIN_FRONTEND_URL = "https://admin.example.com/";
    const fetchSpy = okFetch();
    const service = await createService();
    await service.sendPasswordResetEmail("user@example.com", "reset-token-123");
    const sent = sentBody(fetchSpy);
    expect(sent.to).toEqual(["user@example.com"]);
    expect(sent.subject).toBe("استعادة كلمة مرور RIVÉ");
    expect(sent.html).toContain('dir="rtl"');
    expect(sent.html).toContain('href="https://admin.example.com/reset-password?token=reset-token-123"');
    expect(sent.html).toContain("reset-token-123");
    expect(sent.text).toContain("https://admin.example.com/reset-password?token=reset-token-123");
  });

  it("sendPasswordResetEmail: no dashboard configured -> no link at all (never a link built from a request header), token still there", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    delete process.env.ADMIN_FRONTEND_URL;
    const fetchSpy = okFetch();
    const service = await createService();
    await service.sendPasswordResetEmail("user@example.com", "tok");
    const sent = sentBody(fetchSpy);
    expect(sent.html).not.toContain("href=");
    expect(sent.html).toContain("tok");
  });

  it("the token and the link are escaped in the HTML (nothing from outside can become markup)", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    process.env.ADMIN_FRONTEND_URL = "https://admin.example.com";
    const fetchSpy = okFetch();
    const service = await createService();
    await service.sendPasswordResetEmail("user@example.com", '"><script>alert(1)</script>');
    const html = sentBody(fetchSpy).html;
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("%22%3E%3Cscript%3E"); // in the URL it is percent-encoded
  });

  it("sendEmailVerificationEmail: Arabic RTL mail with the escaped token", async () => {
    process.env.EMAIL_PROVIDER_API_KEY = "test-api-key";
    const fetchSpy = okFetch();
    const service = await createService();
    await service.sendEmailVerificationEmail("user@example.com", "verify-token-123");
    const sent = sentBody(fetchSpy);
    expect(sent.subject).toBe("تأكيد بريدك الإلكتروني في RIVÉ");
    expect(sent.html).toContain('dir="rtl"');
    expect(sent.html).toContain("verify-token-123");
    expect(sent.text).toContain("verify-token-123");
  });
});
