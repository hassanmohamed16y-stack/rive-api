/**
 * P2-B-001 / P2b-S2-1 / P2b-S2-5 / P2b-S2-9 / P2b-S2-10: the second factor cannot be brute-forced around the account lock.
 * Mocked Prisma only (no database, no network).
 */
import { JwtService } from "@nestjs/jwt";
import * as crypto from "crypto";
import { generateTotpCode, generateTotpSecret } from "./utils/totp.util";
import { AuthService } from "./auth.service";
import { encryptTwoFactorSecret } from "./utils/two-factor-crypto.util";

jest.mock("bcrypt", () => ({
  hash: jest.fn(),
  hashSync: jest.fn(() => "dummy"),
  compare: jest.fn(async (plain: string) => plain === "known-password"),
}));

function build(overrides: Record<string, unknown> = {}) {
  process.env.TWO_FACTOR_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
  const secret = generateTotpSecret();
  const user: any = {
    id: "admin-1",
    email: "admin@rive.com",
    fullName: "A",
    role: "ADMIN",
    isActive: true,
    isBlocked: false,
    deletedAt: null,
    passwordHash: "h",
    twoFactorEnabledAt: new Date(),
    twoFactorSecretEnc: encryptTwoFactorSecret(secret),
    twoFactorLastUsedStep: null,
    failedLoginAttempts: 0,
    twoFactorFailedAttempts: 0,
    lockedUntil: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
  const apply = (data: any) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === "object" && "increment" in (v as any)) user[k] = (user[k] ?? 0) + (v as any).increment;
      else user[k] = v;
    }
    return { ...user };
  };
  const prisma: any = {
    loginLock: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ failedAttempts: 1 }),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      findUnique: jest.fn(async () => ({ ...user })),
      update: jest.fn(async ({ data }: any) => apply(data)),
      updateMany: jest.fn(async ({ data }: any) => {
        apply(data);
        return { count: 1 };
      }),
    },
    systemSettings: { findUnique: jest.fn(async () => null) },
    twoFactorChallengeUse: { create: jest.fn(), deleteMany: jest.fn() },
    twoFactorRecoveryCode: {
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    },
    refreshToken: { create: jest.fn(), findFirst: jest.fn(async () => null) },
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
  };
  const audit = { record: jest.fn(), recordStrict: jest.fn() };
  const svc: any = new AuthService(
    prisma,
    new JwtService({ secret: "x".repeat(40) }),
    audit as any,
    { sendEmail: jest.fn() } as any,
  );
  return { svc, user, prisma, audit, secret };
}

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
    return { ok: true as const };
  } catch (e: any) {
    return { ok: false as const, status: e.getStatus?.(), message: e.message, response: e.getResponse?.() };
  }
};

describe("P2-B-001 / P2b-S2-1: 2FA failures are counted separately and a correct password does not reset them", () => {
  it("24 wrong codes spread over 6 password logins lock the account (reviewer's PoC)", async () => {
    const { svc, user } = build();
    for (let round = 0; round < 6; round++) {
      const r: any = await svc
        .login({ identifier: "admin@rive.com", password: "known-password" } as any)
        .catch(() => null);
      if (!r?.twoFactorRequired) break; // already locked: the password step itself is refused (see next tests)
      for (let i = 0; i < 4; i++) {
        await expect(
          svc.verifyTwoFactorLogin({ twoFactorToken: r.twoFactorToken, code: "000000" } as any),
        ).rejects.toBeDefined();
      }
    }
    expect(user.lockedUntil).not.toBeNull();
  });

  it("a correct password does not clear the 2FA failure counter", async () => {
    const { svc, user } = build();
    const r: any = await svc.login({ identifier: "admin@rive.com", password: "known-password" } as any);
    for (let i = 0; i < 3; i++) {
      await outcome(svc.verifyTwoFactorLogin({ twoFactorToken: r.twoFactorToken, code: "000000" } as any));
    }
    expect(user.twoFactorFailedAttempts).toBe(3);
    await svc.login({ identifier: "admin@rive.com", password: "known-password" } as any);
    expect(user.twoFactorFailedAttempts).toBe(3);
  });

  it("the 5th wrong code locks the account for real: even the right code is then refused", async () => {
    const { svc, user, secret } = build();
    const r: any = await svc.login({ identifier: "admin@rive.com", password: "known-password" } as any);
    for (let i = 0; i < 5; i++) {
      await outcome(svc.verifyTwoFactorLogin({ twoFactorToken: r.twoFactorToken, code: "000000" } as any));
    }
    expect(user.lockedUntil).toBeInstanceOf(Date);
    const good = await outcome(
      svc.verifyTwoFactorLogin({ twoFactorToken: r.twoFactorToken, code: generateTotpCode(secret) } as any),
    );
    expect(good.ok).toBe(false);
  });

  it("a correct code resets the 2FA counter", async () => {
    const { svc, user, secret } = build({ twoFactorFailedAttempts: 3 });
    const r: any = await svc.login({ identifier: "admin@rive.com", password: "known-password" } as any);
    await svc.verifyTwoFactorLogin({ twoFactorToken: r.twoFactorToken, code: generateTotpCode(secret) } as any);
    expect(user.twoFactorFailedAttempts).toBe(0);
  });
});

describe("P2b-S2-5: a locked account does not reveal whether the password was right", () => {
  it("correct and wrong password get the identical response while locked", async () => {
    const { svc } = build({ lockedUntil: new Date(Date.now() + 10 * 60_000) });
    const right = await outcome(svc.login({ identifier: "admin@rive.com", password: "known-password" } as any));
    const wrong = await outcome(svc.login({ identifier: "admin@rive.com", password: "nope-nope-nope" } as any));
    expect(right.ok).toBe(false);
    expect(wrong.ok).toBe(false);
    expect(right).toEqual(wrong);
    expect((right as any).status).toBe(401);
  });
});

describe("P2b-S2-9: disable-2FA and regenerate-recovery-codes have a per-account failure counter", () => {
  it.each(["disableTwoFactor", "regenerateRecoveryCodes"])(
    "%s: 5 wrong codes lock the account, then the right code is refused",
    async (method) => {
      const { svc, user, secret } = build();
      for (let i = 0; i < 5; i++) {
        const r = await outcome(svc[method]("admin-1", { password: "known-password", code: "000000" }));
        expect(r.ok).toBe(false);
      }
      expect(user.lockedUntil).toBeInstanceOf(Date);
      const good = await outcome(
        svc[method]("admin-1", { password: "known-password", code: generateTotpCode(secret) }),
      );
      expect(good.ok).toBe(false);
    },
  );

  it("wrong passwords on disable also count", async () => {
    const { svc, user } = build();
    for (let i = 0; i < 5; i++) await outcome(svc.disableTwoFactor("admin-1", { password: "bad", code: "000000" }));
    expect(user.lockedUntil).toBeInstanceOf(Date);
  });
});

describe("P2b-S2-10: 2FA setup and enable need the current password", () => {
  it("setup without the right password is refused and stores nothing", async () => {
    const { svc, prisma } = build({ twoFactorEnabledAt: null, twoFactorSecretEnc: null });
    const r = await outcome(svc.setupTwoFactor("admin-1", { password: "wrong-password" }));
    expect(r.ok).toBe(false);
    expect((r as any).status).toBe(401);
    // nothing was enrolled: no secret was written (only the failure counter moved)
    expect(prisma.user.update.mock.calls.some((c: any[]) => "twoFactorSecretEnc" in c[0].data)).toBe(false);
  });

  it("setup with the right password works", async () => {
    const { svc } = build({ twoFactorEnabledAt: null, twoFactorSecretEnc: null });
    const r = await svc.setupTwoFactor("admin-1", { password: "known-password" });
    expect(r.secret).toBeDefined();
  });

  it("enable without the right password is refused even with a valid code", async () => {
    const { svc, secret } = build({ twoFactorEnabledAt: null });
    const r = await outcome(
      svc.enableTwoFactor("admin-1", { code: generateTotpCode(secret), password: "wrong-password" }),
    );
    expect(r.ok).toBe(false);
    expect((r as any).status).toBe(401);
  });

  it("enable with the right password and code works", async () => {
    const { svc, secret } = build({ twoFactorEnabledAt: null });
    const r = await svc.enableTwoFactor("admin-1", {
      code: generateTotpCode(secret),
      password: "known-password",
    });
    expect(r.recoveryCodes.length).toBeGreaterThan(0);
  });
});
