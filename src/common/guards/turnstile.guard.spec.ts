import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { TurnstileGuard } from "./turnstile.guard";

const ctx = (method: string, url: string, headers: Record<string, unknown> = {}) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url, ip: "203.0.113.9", headers }) }),
  }) as unknown as ExecutionContext;

describe("TurnstileGuard", () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  const guard = new TurnstileGuard();
  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    global.fetch = fetchMock as never;
    process.env.TURNSTILE_SECRET = "0x-test-secret";
    delete process.env.TURNSTILE_PROTECT_LOGIN;
  });
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.TURNSTILE_SECRET;
    delete process.env.TURNSTILE_PROTECT_LOGIN;
  });
  const token = "t".repeat(40);

  it("is OFF without a secret: nothing is checked, nothing is called", async () => {
    delete process.env.TURNSTILE_SECRET;
    await expect(guard.canActivate(ctx("POST", "/api/v1/orders"))).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a protected route with a token Cloudflare accepts passes, and the secret + token + address are what is sent", async () => {
    await expect(guard.canActivate(ctx("POST", "/api/v1/orders", { "x-turnstile-token": token }))).resolves.toBe(true);
    const body = new URLSearchParams(fetchMock.mock.calls[0][1].body);
    expect(body.get("secret")).toBe("0x-test-secret");
    expect(body.get("response")).toBe(token);
    expect(body.get("remoteip")).toBe("203.0.113.9");
  });

  it.each([
    "/api/v1/orders",
    "/api/v1/orders/track",
    "/api/v1/coupons/validate",
    "/api/v1/auth/register",
    "/api/v1/auth/forgot-password",
  ])("%s without a token -> 403 TURNSTILE_FAILED and Cloudflare is not asked", async (path) => {
    await expect(guard.canActivate(ctx("POST", path))).rejects.toMatchObject({
      response: { code: "TURNSTILE_FAILED" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a token Cloudflare rejects (bot, expired, reused) -> 403", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: false, "error-codes": ["timeout-or-duplicate"] }),
    });
    await expect(
      guard.canActivate(ctx("POST", "/api/v1/orders", { "x-turnstile-token": token })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("Cloudflare unreachable (error, timeout, 5xx) -> the request is let through: a bot check never blocks a sale", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ETIMEDOUT"));
    await expect(guard.canActivate(ctx("POST", "/api/v1/orders", { "x-turnstile-token": token }))).resolves.toBe(true);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(guard.canActivate(ctx("POST", "/api/v1/orders", { "x-turnstile-token": token }))).resolves.toBe(true);
  });

  it("everything else is untouched: reads, staff, agent, webhooks, internal jobs, other orders routes, and a query string cannot spoof a path", async () => {
    for (const [m, p] of [
      ["GET", "/api/v1/orders"],
      ["GET", "/api/v1/products"],
      ["POST", "/api/v1/payments/paymob-webhook"],
      ["POST", "/api/v1/agent/orders"],
      ["POST", "/api/v1/internal/expire-reservations"],
      ["POST", "/api/v1/orders/RIV-1/cancel"],
      ["POST", "/api/v1/admin/orders"],
      ["POST", "/api/v1/auth/session/refresh"],
      ["POST", "/api/v1/auth/login"],
    ]) {
      await expect(guard.canActivate(ctx(m, p))).resolves.toBe(true);
    }
    await expect(guard.canActivate(ctx("POST", "/api/v1/products?next=/api/v1/orders"))).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("staff sign-in is checked only when TURNSTILE_PROTECT_LOGIN=true", async () => {
    await expect(guard.canActivate(ctx("POST", "/api/v1/auth/login"))).resolves.toBe(true);
    process.env.TURNSTILE_PROTECT_LOGIN = "true";
    await expect(guard.canActivate(ctx("POST", "/api/v1/auth/login"))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("junk tokens (too short, too long, not a string) are refused without calling Cloudflare", async () => {
    for (const t of ["short", "x".repeat(3000), ["a", "b"], undefined]) {
      await expect(guard.canActivate(ctx("POST", "/api/v1/orders", { "x-turnstile-token": t }))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
