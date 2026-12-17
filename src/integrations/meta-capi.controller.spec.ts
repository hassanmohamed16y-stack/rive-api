import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { MetaCapiController } from "./meta-capi.controller";

describe("MetaCapiController sweep auth", () => {
  const capi = { sweep: jest.fn().mockResolvedValue({ enabled: false, sent: 0, failed: 0 }) };
  const ctl = new MetaCapiController(capi as any);
  const saved = process.env.INTERNAL_CRON_SECRET;
  afterEach(() => {
    process.env.INTERNAL_CRON_SECRET = saved;
    capi.sweep.mockClear();
  });

  it("403 when the secret is not configured, 401 when wrong, runs when right", async () => {
    delete process.env.INTERNAL_CRON_SECRET;
    await expect(ctl.sweep("x")).rejects.toBeInstanceOf(ForbiddenException);
    process.env.INTERNAL_CRON_SECRET = "local-test-secret";
    await expect(ctl.sweep("wrong")).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(ctl.sweep(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(capi.sweep).not.toHaveBeenCalled();
    await expect(ctl.sweep("local-test-secret")).resolves.toEqual({ enabled: false, sent: 0, failed: 0 });
  });
});
