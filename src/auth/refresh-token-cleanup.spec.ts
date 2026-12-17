/** P2b-S2-13: expired refresh-token rows (with IP and user agent) are purged by a periodic internal job. */
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { readFileSync } from "fs";
import { join } from "path";
import { AuthService } from "./auth.service";
import { InternalAuthController } from "./internal-auth.controller";

describe("AuthService.purgeExpiredRefreshTokens", () => {
  it("deletes only rows that expired more than 7 days ago (valid and recently expired sessions stay)", async () => {
    const prisma: any = { refreshToken: { deleteMany: jest.fn().mockResolvedValue({ count: 9 }) } };
    const service = new AuthService(prisma, {} as any, {} as any, {} as any);
    const now = new Date("2026-12-11T10:00:00Z");
    await expect(service.purgeExpiredRefreshTokens(now)).resolves.toEqual({ deleted: 9 });
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: new Date("2026-12-04T10:00:00Z") } },
    });
  });
});

describe("InternalAuthController (cleanup-refresh-tokens)", () => {
  const ORIGINAL_ENV = { ...process.env };
  const auth = { purgeExpiredRefreshTokens: jest.fn().mockResolvedValue({ deleted: 3 }) };
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.clearAllMocks();
  });

  it("needs the cron secret, then purges", async () => {
    const c = new InternalAuthController(auth as any);
    delete process.env.INTERNAL_CRON_SECRET;
    await expect(c.cleanupRefreshTokens("x")).rejects.toBeInstanceOf(ForbiddenException);
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    await expect(c.cleanupRefreshTokens("wrong")).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.cleanupRefreshTokens("a-secure-internal-cron-secret-32-chars-min")).resolves.toEqual({ deleted: 3 });
    expect(auth.purgeExpiredRefreshTokens).toHaveBeenCalledTimes(1);
  });

  it("is scheduled daily in both compose files", () => {
    for (const f of ["docker-compose.yml", "docker-compose.lite.yml"]) {
      const text = readFileSync(join(__dirname, "../../deploy", f), "utf8");
      expect(text).toContain("cron-job.sh cleanup-refresh-tokens 60 /api/v1/internal/auth/cleanup-refresh-tokens");
    }
  });
});
