import { ThrottlerGuard } from "@nestjs/throttler";
import { AppThrottlerGuard, isInternalRequest } from "./app-throttler.guard";

const req = (ip: string, xff?: string) => ({
  headers: xff ? { "x-forwarded-for": xff } : {},
  socket: { remoteAddress: ip },
});

describe("isInternalRequest", () => {
  it("is true for calls from inside the Docker network or the machine itself", () => {
    for (const ip of ["172.18.0.5", "::ffff:172.18.0.5", "10.0.0.3", "192.168.1.9", "127.0.0.1", "::1"]) {
      expect(isInternalRequest(req(ip))).toBe(true);
    }
  });

  it("is false for anything that came through the proxy (a visitor)", () => {
    expect(isInternalRequest(req("172.18.0.2", "41.33.10.7"))).toBe(false);
  });

  it("is false for public addresses and look-alikes", () => {
    for (const ip of ["41.33.10.7", "172.32.0.1", "11.0.0.1", "", "::ffff:8.8.8.8"]) {
      expect(isInternalRequest(req(ip))).toBe(false);
    }
  });
});

describe("AppThrottlerGuard.shouldSkip", () => {
  const ctx = (r: unknown) => ({ switchToHttp: () => ({ getRequest: () => r }) }) as never;
  const guard = Object.create(AppThrottlerGuard.prototype) as AppThrottlerGuard;
  const skip = (r: unknown) => (guard as unknown as { shouldSkip: (c: never) => Promise<boolean> }).shouldSkip(ctx(r));

  beforeEach(() =>
    jest.spyOn(ThrottlerGuard.prototype as never, "shouldSkip" as never).mockResolvedValue(false as never),
  );
  afterEach(() => {
    delete process.env.THROTTLE_SKIP_INTERNAL;
    jest.restoreAllMocks();
  });

  it("skips internal calls only when switched on", async () => {
    expect(await skip(req("172.18.0.5"))).toBe(false);
    process.env.THROTTLE_SKIP_INTERNAL = "true";
    expect(await skip(req("172.18.0.5"))).toBe(true);
  });

  it("never skips visitors", async () => {
    process.env.THROTTLE_SKIP_INTERNAL = "true";
    expect(await skip(req("172.18.0.2", "41.33.10.7"))).toBe(false);
  });
});
