/** P3 batch 3.3, P2-E-001: the guest session table keeps no copy of the order's access token and is purged daily. */
import { hashGuestToken } from "../common/utils/order-ownership";
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { readFileSync } from "fs";
import { join } from "path";
import { InternalGuestSessionsController } from "./internal-guest-sessions.controller";
import { GuestSessionsService } from "./guest-sessions.service";

const SID = "A".repeat(43);

describe("GuestSessionsService (no token copy)", () => {
  it("append stores no token", async () => {
    const tx: any = {
      $executeRaw: jest.fn(),
      guestSessionEntry: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const prisma: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue({
          id: "o1",
          userId: null,
          guestAccessTokenHash: hashGuestToken("the-order-token-value"),
          guestAccessTokenExpiresAt: new Date(Date.now() + 86_400_000),
        }),
      },
      $transaction: (cb: any) => cb(tx),
    };
    await new GuestSessionsService(prisma).append(SID, "RIV-1", "the-order-token-value");
    const call = tx.guestSessionEntry.upsert.mock.calls[0][0];
    expect(call.create).not.toHaveProperty("token");
    expect(call.update).not.toHaveProperty("token");
    expect(JSON.stringify(call)).not.toContain("the-order-token-value");
  });

  it("list returns no token, and skips entries whose order token has expired", async () => {
    const prisma: any = {
      guestSessionEntry: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderNumber: "RIV-1",
            orderId: "o1",
            order: {
              guestAccessTokenHash: hashGuestToken("tok-1"),
              guestAccessTokenExpiresAt: new Date(Date.now() + 86_400_000),
            },
          },
          {
            orderNumber: "RIV-2",
            orderId: "o2",
            order: {
              guestAccessTokenHash: hashGuestToken("tok-2"),
              guestAccessTokenExpiresAt: new Date(Date.now() - 1000),
            },
          },
          // P2-B-004: a token with no expiry date is skipped
          {
            orderNumber: "RIV-4",
            orderId: "o4",
            order: { guestAccessTokenHash: hashGuestToken("tok-4"), guestAccessTokenExpiresAt: null },
          },
          {
            orderNumber: "RIV-3",
            orderId: "o3",
            order: { guestAccessTokenHash: null, guestAccessTokenExpiresAt: null },
          },
        ]),
      },
    };
    await expect(new GuestSessionsService(prisma).list(SID)).resolves.toEqual([
      { orderNumber: "RIV-1", orderId: "o1" },
    ]);
  });
});

describe("guest session purge", () => {
  it("deletes expired entries", async () => {
    const prisma: any = { guestSessionEntry: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) } };
    const now = new Date("2026-12-11T10:00:00Z");
    await expect(new GuestSessionsService(prisma).purgeExpired(now)).resolves.toEqual({ deleted: 3 });
    expect(prisma.guestSessionEntry.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lte: now } } });
  });

  describe("internal route", () => {
    const ORIGINAL = { ...process.env };
    const svc = { purgeExpired: jest.fn().mockResolvedValue({ deleted: 1 }) };
    afterEach(() => {
      process.env = { ...ORIGINAL };
      jest.clearAllMocks();
    });
    it("needs the internal cron secret", async () => {
      const c = new InternalGuestSessionsController(svc as any);
      delete process.env.INTERNAL_CRON_SECRET;
      await expect(c.purge("x")).rejects.toBeInstanceOf(ForbiddenException);
      process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
      await expect(c.purge(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(c.purge("wrong")).rejects.toBeInstanceOf(UnauthorizedException);
      expect(svc.purgeExpired).not.toHaveBeenCalled();
      await expect(c.purge("a-secure-internal-cron-secret-32-chars-min")).resolves.toEqual({ deleted: 1 });
    });
  });

  it.each(["docker-compose.yml", "docker-compose.lite.yml"])("%s runs the purge once a day", (file) => {
    const text = readFileSync(join(__dirname, "..", "..", "deploy", file), "utf8");
    const l = text.split("\n").find((x) => x.includes("cron-job.sh purge-guest-sessions"));
    expect(l).toBeDefined();
    expect(l!.trim()).toMatch(/^37 3 \* \* \* /);
    expect(l).toContain("/api/v1/internal/guest-sessions/purge");
  });
});
