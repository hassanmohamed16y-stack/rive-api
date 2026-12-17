import { JwtService } from "@nestjs/jwt";
import * as crypto from "crypto";
import { generateTotpCode, generateTotpSecret } from "./utils/totp.util";
import { AuthService } from "./auth.service";
import { encryptTwoFactorSecret } from "./utils/two-factor-crypto.util";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-017 against real PostgreSQL: a 2FA challenge, a TOTP step and a recovery code each work exactly once, even under concurrency. */
describeWithDatabase("AuthService.verifyTwoFactorLogin single use (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const jwt = new JwtService({ secret: "integration-test-jwt-secret-0123456789abcdef" });
  const tag = `tf${Date.now()}`;
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const email = { sendEmail: jest.fn(), sendPasswordResetEmail: jest.fn(), sendEmailVerificationEmail: jest.fn() };
  const service = new AuthService(prisma as never, jwt, audit as never, email as never);
  const prevKey = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  const secretPlain = generateTotpSecret();
  let userId = "";
  const recovery = [`RC${tag}A1`.toUpperCase(), `RC${tag}B2`.toUpperCase()];
  const hash = (c: string) => crypto.createHash("sha256").update(c).digest("hex");
  const challenge = (jti: string) => jwt.sign({ sub: userId, purpose: "2fa", jti }, { expiresIn: "5m" });

  beforeAll(async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex"); // throwaway key for this test only
    await prisma.$connect();
    const user = await prisma.user.create({
      data: {
        email: `${tag}@example.test`,
        fullName: "tf",
        passwordHash: "x",
        role: "ADMIN",
        twoFactorSecretEnc: encryptTwoFactorSecret(secretPlain, process.env.TWO_FACTOR_ENCRYPTION_KEY!),
        twoFactorEnabledAt: new Date(),
      },
    });
    userId = user.id;
  });
  afterAll(async () => {
    await prisma.twoFactorChallengeUse.deleteMany({ where: { userId } });
    await prisma.refreshToken.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
    if (prevKey === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    else process.env.TWO_FACTOR_ENCRYPTION_KEY = prevKey;
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.user.update({
      where: { id: userId },
      data: { twoFactorLastUsedStep: null, failedLoginAttempts: 0, lockedUntil: null },
    });
    await prisma.twoFactorRecoveryCode.deleteMany({ where: { userId } });
    await prisma.twoFactorRecoveryCode.createMany({ data: recovery.map((c) => ({ userId, codeHash: hash(c) })) });
    await prisma.refreshToken.deleteMany({ where: { userId } });
  });

  const settled = (ps: Promise<unknown>[]) => Promise.allSettled(ps);
  const wins = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === "fulfilled").length;

  it("replaying the same challenge after a successful login is refused (no second session)", async () => {
    const token = challenge(`${tag}-replay`);
    await expect(service.verifyTwoFactorLogin({ twoFactorToken: token, code: recovery[0] })).resolves.toMatchObject({
      accessToken: expect.any(String),
    });
    await expect(service.verifyTwoFactorLogin({ twoFactorToken: token, code: recovery[1] })).rejects.toThrow(
      "Invalid or expired two-factor token",
    );
    expect(await prisma.refreshToken.count({ where: { userId } })).toBe(1);
  });

  it("one challenge + two DIFFERENT valid recovery codes at the same time: exactly one login", async () => {
    for (let i = 0; i < 8; i++) {
      await prisma.twoFactorRecoveryCode.updateMany({ where: { userId }, data: { usedAt: null } });
      await prisma.refreshToken.deleteMany({ where: { userId } });
      const token = challenge(`${tag}-two-codes-${i}`);
      const r = await settled([
        service.verifyTwoFactorLogin({ twoFactorToken: token, code: recovery[0] }),
        service.verifyTwoFactorLogin({ twoFactorToken: token, code: recovery[1] }),
      ]);
      expect(wins(r)).toBe(1);
      expect(await prisma.refreshToken.count({ where: { userId } })).toBe(1);
      expect(await prisma.twoFactorRecoveryCode.count({ where: { userId, usedAt: { not: null } } })).toBe(1); // the loser's code was NOT spent
    }
  });

  it("the same recovery code used by two different challenges at once: exactly one login", async () => {
    for (let i = 0; i < 8; i++) {
      await prisma.twoFactorRecoveryCode.updateMany({ where: { userId }, data: { usedAt: null } });
      await prisma.refreshToken.deleteMany({ where: { userId } });
      const r = await settled([
        service.verifyTwoFactorLogin({ twoFactorToken: challenge(`${tag}-same-code-a-${i}`), code: recovery[0] }),
        service.verifyTwoFactorLogin({ twoFactorToken: challenge(`${tag}-same-code-b-${i}`), code: recovery[0] }),
      ]);
      expect(wins(r)).toBe(1);
      expect(await prisma.refreshToken.count({ where: { userId } })).toBe(1);
    }
  });

  it("the same TOTP code on two challenges at once: exactly one login (step is claimed atomically)", async () => {
    const code = generateTotpCode(secretPlain);
    const r = await settled([
      service.verifyTwoFactorLogin({ twoFactorToken: challenge(`${tag}-totp-a`), code }),
      service.verifyTwoFactorLogin({ twoFactorToken: challenge(`${tag}-totp-b`), code }),
    ]);
    expect(wins(r)).toBe(1);
  });

  // RIV-REV-067: recovery-code regeneration is single use too.
  describe("regenerateRecoveryCodes replay (RIV-REV-067)", () => {
    const REAL_PASSWORD = "Passw0rd-regen";
    beforeEach(async () => {
      const bcrypt = await import("bcrypt");
      await prisma.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash(REAL_PASSWORD, 4) } });
    });
    const regen = (code: string) => service.regenerateRecoveryCodes(userId, { password: REAL_PASSWORD, code } as never);

    it("the same TOTP code used by two regenerations at once: exactly one succeeds", async () => {
      const code = generateTotpCode(secretPlain);
      const r = await settled([regen(code), regen(code)]);
      expect(wins(r)).toBe(1);
    });
    it("a TOTP code already used for a login cannot be replayed to regenerate", async () => {
      const code = generateTotpCode(secretPlain);
      await service.verifyTwoFactorLogin({ twoFactorToken: challenge(`${tag}-rg-login`), code });
      await expect(regen(code)).rejects.toThrow("Invalid two-factor code");
    });
    it("the same recovery code used by two regenerations at once: exactly one succeeds; after one the code is spent", async () => {
      const r = await settled([regen(recovery[0]), regen(recovery[0])]);
      expect(wins(r)).toBe(1);
      await expect(regen(recovery[0])).rejects.toThrow("Invalid two-factor code");
    });
    it("a failed regeneration leaves the old recovery codes untouched", async () => {
      await expect(regen("000000")).rejects.toThrow();
      expect(await prisma.twoFactorRecoveryCode.count({ where: { userId, usedAt: null } })).toBe(recovery.length);
    });
  });

  it("an expired challenge is refused", async () => {
    const expired = jwt.sign({ sub: userId, purpose: "2fa", jti: `${tag}-exp` }, { expiresIn: "-10s" });
    await expect(service.verifyTwoFactorLogin({ twoFactorToken: expired, code: recovery[0] })).rejects.toThrow(
      "Invalid or expired two-factor token",
    );
  });
});
