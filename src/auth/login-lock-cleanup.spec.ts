/**
 * P3 batch 3.3: the per-(account, address) login counters (LoginLock, P2-B-003 / P3-NEW-1) are cleaned up by a
 * periodic internal job: rows that are not locked any more and have not been touched for a day are deleted.
 */
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { readFileSync } from "fs";
import { join } from "path";
import { AuthService } from "./auth.service";
import { InternalAuthController } from "./internal-auth.controller";

describe("AuthService.purgeStaleLoginLocks", () => {
  it("deletes only rows that are not locked now and were last touched more than 24 hours ago", async () => {
    const prisma: any = { loginLock: { deleteMany: jest.fn().mockResolvedValue({ count: 4 }) } };
    const service = new AuthService(prisma, {} as any, {} as any, {} as any);
    const now = new Date("2026-12-11T10:00:00Z");
    const result = await service.purgeStaleLoginLocks(now);
    expect(result).toEqual({ deleted: 4 });
    expect(prisma.loginLock.deleteMany).toHaveBeenCalledWith({
      where: {
        updatedAt: { lt: new Date("2026-12-10T10:00:00Z") },
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
    });
  });
});

describe("InternalAuthController (cleanup-login-locks)", () => {
  const ORIGINAL_ENV = { ...process.env };
  const auth = { purgeStaleLoginLocks: jest.fn().mockResolvedValue({ deleted: 2 }) };
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.clearAllMocks();
  });

  it("refuses when INTERNAL_CRON_SECRET is not configured, and for a missing or wrong secret", async () => {
    const controller = new InternalAuthController(auth as any);
    delete process.env.INTERNAL_CRON_SECRET;
    await expect(controller.cleanupLoginLocks("x")).rejects.toBeInstanceOf(ForbiddenException);
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    await expect(controller.cleanupLoginLocks(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller.cleanupLoginLocks("wrong")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(auth.purgeStaleLoginLocks).not.toHaveBeenCalled();
  });

  it("runs the cleanup when the secret matches", async () => {
    process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
    const controller = new InternalAuthController(auth as any);
    await expect(controller.cleanupLoginLocks("a-secure-internal-cron-secret-32-chars-min")).resolves.toEqual({
      deleted: 2,
    });
  });
});

describe("the cron container runs the cleanup once a day", () => {
  it.each(["docker-compose.yml", "docker-compose.lite.yml"])("%s has the daily job", (file) => {
    const text = readFileSync(join(__dirname, "..", "..", "deploy", file), "utf8");
    const line = text.split("\n").find((l) => l.includes("cron-job.sh cleanup-login-locks"));
    expect(line).toBeDefined();
    expect(line!.trim()).toMatch(/^17 3 \* \* \* /);
    expect(line).toContain("/api/v1/internal/auth/cleanup-login-locks");
  });
});
