import { JwtService } from "@nestjs/jwt";
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import * as bcrypt from "bcrypt";
import { AuthService, hashToken } from "./auth.service";

jest.mock("bcrypt", () => ({
  hash: jest.fn(),
  hashSync: jest.fn(() => "dummy-hash"),
  compare: jest.fn(),
}));

describe("AuthService", () => {
  const jwtService = new JwtService({ secret: "test-secret" });
  const baseUser = {
    id: "user-1",
    fullName: "Aisha Rahman",
    email: "aisha@example.com",
    passwordHash: "stored-hash",
    role: "CUSTOMER",
    isActive: true,
    isBlocked: false,
    emailVerifiedAt: null,
    emailVerificationToken: null,
    emailVerificationExpiresAt: null,
    passwordResetToken: null,
    passwordResetExpiresAt: null,
    failedLoginAttempts: 0,
    lockedUntil: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  function createService() {
    const prisma = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      refreshToken: {
        create: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      loginLock: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ failedAttempts: 1 }),
        update: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      auditLog: { count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn(async (callback) => callback(prisma)),
    };
    const auditLogService = { record: jest.fn().mockResolvedValue(undefined) };
    const emailService = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
      sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
      sendEmailVerificationEmail: jest.fn().mockResolvedValue(undefined),
    };
    return {
      service: new AuthService(prisma as any, jwtService, auditLogService as any, emailService as any),
      prisma,
      auditLogService,
      emailService,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("registers only a customer and answers with a generic message (no tokens, no user)", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue(null);
    (bcrypt.hash as jest.Mock).mockResolvedValue("new-hash");
    prisma.user.create.mockResolvedValue(baseUser);

    const result = await service.register({
      fullName: " Aisha Rahman ",
      email: "AISHA@example.com",
      password: "StrongPassword123!",
    });

    expect(prisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          role: "CUSTOMER",
          email: "aisha@example.com",
          fullName: "Aisha Rahman",
          passwordHash: "new-hash",
        }),
      }),
    );
    expect(Object.keys(result)).toEqual(["message"]);
  });

  it("RIV-REV-068: an existing e-mail gets the IDENTICAL answer, creates nothing and still pays the hash cost", async () => {
    const { service, prisma } = createService();
    (bcrypt.hash as jest.Mock).mockResolvedValue("h");
    prisma.user.findUnique.mockResolvedValueOnce(null);
    prisma.user.create.mockResolvedValue(baseUser);
    const fresh = await service.register({ fullName: "A", email: "new@example.com", password: "StrongPassword123!" });
    (bcrypt.hash as jest.Mock).mockClear();
    prisma.user.create.mockClear();
    prisma.user.findUnique.mockResolvedValueOnce(baseUser);
    const dup = await service.register({ fullName: "A", email: baseUser.email, password: "StrongPassword123!" });
    expect(dup).toEqual(fresh);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(bcrypt.hash).toHaveBeenCalledTimes(1);
  });

  it("RIV-REV-068: a parallel registration of the same address (P2002) also answers generically", async () => {
    const { service, prisma } = createService();
    (bcrypt.hash as jest.Mock).mockResolvedValue("h");
    prisma.user.findUnique.mockResolvedValueOnce(null);
    prisma.user.create.mockRejectedValue(
      Object.assign(new Error("dup"), { code: "P2002", name: "PrismaClientKnownRequestError" }),
    );
    await expect(
      service.register({ fullName: "A", email: "race@example.com", password: "StrongPassword123!" }),
    ).resolves.toHaveProperty("message");
  });

  it("rejects duplicate registration and invalid credentials without revealing which field failed", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValueOnce(baseUser);
    await expect(
      service.register({
        fullName: "Aisha Rahman",
        email: baseUser.email,
        password: "StrongPassword123!",
      }),
    ).resolves.toHaveProperty("message");

    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(baseUser);
    await expect(service.login({ email: "missing@example.com", password: "wrong" })).rejects.toThrow(
      "Invalid credentials",
    );
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);
    prisma.user.update.mockResolvedValue({
      ...baseUser,
      failedLoginAttempts: 1,
    });
    await expect(service.login({ email: baseUser.email, password: "wrong" })).rejects.toThrow("Invalid credentials");
  });

  it("logs in valid users without returning password hashes", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue(baseUser);
    prisma.refreshToken.create.mockResolvedValue({ id: "refresh-1" });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);

    const result = (await service.login({
      email: "AISHA@example.com",
      password: "StrongPassword123!",
    })) as { accessToken: string; refreshToken: string; user: any };

    expect(result.user).not.toHaveProperty("passwordHash");
    expect(result).toHaveProperty("refreshToken");
    expect(jwtService.verify(result.accessToken)).toMatchObject({
      sub: "user-1",
    });
  });

  it("logs in with a username (case-insensitive) instead of an email", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, username: "cashier1" });
    prisma.refreshToken.create.mockResolvedValue({ id: "refresh-1" });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);

    const result = (await service.login({
      identifier: "Cashier1",
      password: "StrongPassword123!",
    })) as { accessToken: string };

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { username: "cashier1" },
    });
    expect(result).toHaveProperty("accessToken");
  });

  it("matches a username written with extra spaces and different case", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, username: "hassan mohamed" });
    prisma.refreshToken.create.mockResolvedValue({ id: "refresh-1" });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);

    await service.login({ identifier: "  Hassan   MOHAMED ", password: "x" });

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { username: "hassan mohamed" },
    });
  });

  it("still looks the user up by email when the identifier contains @", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue(baseUser);
    prisma.refreshToken.create.mockResolvedValue({ id: "refresh-1" });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);

    await service.login({
      identifier: "Aisha@Example.com",
      password: "StrongPassword123!",
    });

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { email: "aisha@example.com" },
    });
  });

  it("rejects login when neither email nor username is given", async () => {
    const { service } = createService();
    await expect(service.login({ password: "x" })).rejects.toThrow("Email or username is required");
  });

  it("rejects login for blocked accounts", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue({
      ...baseUser,
      isBlocked: true,
    });

    await expect(service.login({ email: baseUser.email, password: "password" })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  describe("P2-B-003 / P3-NEW-1: wrong passwords lock per (account, address), not the whole account", () => {
    const ip = "203.0.113.7";

    it("5 wrong passwords from one address lock THAT address for 15 minutes and leave the account open", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, failedLoginAttempts: 4 });
      prisma.user.update.mockResolvedValue({ failedLoginAttempts: 5 });
      prisma.loginLock.upsert.mockResolvedValue({ failedAttempts: 5 });
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.login({ email: baseUser.email, password: "wrong" }, { ip })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(prisma.loginLock.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ failedAttempts: 0, lockedUntil: expect.any(Date) }),
        }),
      );
      // the account itself is not locked
      expect(prisma.user.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ lockedUntil: expect.any(Date) }) }),
      );
    });

    it("a locked address gets the same 401 whether or not the password is right (no password oracle)", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue(baseUser);
      prisma.loginLock.findUnique.mockResolvedValue({ failedAttempts: 0, lockedUntil: new Date(Date.now() + 60_000) });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      await expect(service.login({ email: baseUser.email, password: "right" }, { ip })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      await expect(service.login({ email: baseUser.email, password: "wrong" }, { ip })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it("the owner from another address can still sign in while a stranger's address is locked", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue(baseUser);
      // only the stranger's address (a different key) has a lock row; this address has none
      prisma.loginLock.findUnique.mockResolvedValue(null);
      prisma.user.update.mockResolvedValue(baseUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      const result: any = await service.login({ email: baseUser.email, password: "right" }, { ip: "198.51.100.9" });
      expect(result).toBeDefined();
      expect(prisma.loginLock.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_ipKey: { userId: baseUser.id, ipKey: expect.stringMatching(/^[0-9a-f]{64}$/) } },
        }),
      );
    });

    it("the address is stored only as a hash, and two addresses never share a lock row", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue(baseUser);
      prisma.user.update.mockResolvedValue({ failedLoginAttempts: 1 });
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      await service.login({ email: baseUser.email, password: "x" }, { ip: "203.0.113.1" }).catch(() => undefined);
      await service.login({ email: baseUser.email, password: "x" }, { ip: "203.0.113.2" }).catch(() => undefined);
      const keys = prisma.loginLock.upsert.mock.calls.map((c: any[]) => c[0].where.userId_ipKey.ipKey);
      expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
      expect(keys[0]).not.toEqual(keys[1]);
      expect(JSON.stringify(prisma.loginLock.upsert.mock.calls)).not.toContain("203.0.113");
    });

    it("failures from many addresses still lock the account itself, but only after 25 (brute force across addresses)", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, failedLoginAttempts: 24 });
      prisma.user.update.mockResolvedValueOnce({ failedLoginAttempts: 25 }).mockResolvedValue({});
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      await expect(service.login({ email: baseUser.email, password: "wrong" }, { ip })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ failedLoginAttempts: 0, lockedUntil: expect.any(Date) }),
        }),
      );

      const second = createService();
      second.prisma.user.findUnique.mockResolvedValue({ ...baseUser, failedLoginAttempts: 19 });
      second.prisma.user.update.mockResolvedValue({ failedLoginAttempts: 20 });
      await expect(second.service.login({ email: baseUser.email, password: "wrong" }, { ip })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(second.prisma.user.update).toHaveBeenCalledTimes(1);
    });

    it("an account that is locked as a whole refuses everyone (as before)", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, lockedUntil: new Date(Date.now() + 60_000) });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      await expect(service.login({ email: baseUser.email, password: "right" }, { ip })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it("a successful sign-in clears that address's counter; a password reset clears every address's lock", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue(baseUser);
      prisma.user.update.mockResolvedValue(baseUser);
      prisma.loginLock.findUnique.mockResolvedValue({ failedAttempts: 3, lockedUntil: null });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      await service.login({ email: baseUser.email, password: "right" }, { ip });
      expect(prisma.loginLock.deleteMany).toHaveBeenCalledWith({
        where: { userId: baseUser.id, ipKey: expect.stringMatching(/^[0-9a-f]{64}$/) },
      });

      const reset = createService();
      reset.prisma.user.findUnique.mockResolvedValue({
        ...baseUser,
        passwordResetToken: hashToken("valid-token"),
        passwordResetExpiresAt: new Date(Date.now() + 60_000),
      });
      reset.prisma.user.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      (bcrypt.hash as jest.Mock).mockResolvedValue("new-hash");
      await reset.service.resetPassword("valid-token", "NewStrongPassword123!");
      expect(reset.prisma.loginLock.deleteMany).toHaveBeenCalledWith({ where: { userId: baseUser.id } });
    });
  });

  it("RIV-REV-068: a blocked account answers 401 to a wrong password and 403 only to the owner", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, isBlocked: true });
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);
    await expect(service.login({ email: baseUser.email, password: "wrong" })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    await expect(service.login({ email: baseUser.email, password: "right" })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("RIV-REV-068: forgot-password takes at least the same minimum time for unknown and known e-mails", async () => {
    jest.useFakeTimers();
    try {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue(null);
      let done = false;
      const p = service.forgotPassword("nobody@example.com").then((r) => {
        done = true;
        return r;
      });
      await jest.advanceTimersByTimeAsync(100);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(400);
      await expect(p).resolves.toHaveProperty("message");
    } finally {
      jest.useRealTimers();
    }
  });

  describe("RIV-REV-086: a deleted (anonymised) account never authenticates", () => {
    const deleted = () => ({ ...baseUser, deletedAt: new Date(), isActive: true, isBlocked: false });

    it("validateUser (the JWT check on every request) rejects deletedAt != null even if the flags say active", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue({ ...deleted(), roleRecord: null });
      await expect(service.validateUser("user-1")).resolves.toBeNull();
    });

    it("login answers 401 'Invalid credentials' (same as unknown e-mail), even with the right password", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue(deleted());
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      await expect(service.login({ email: baseUser.email, password: "right" })).rejects.toThrow("Invalid credentials");
    });

    it("refresh cannot revive a deleted account (token is refused and no new pair is issued)", async () => {
      const { service, prisma } = createService();
      prisma.refreshToken.findFirst.mockResolvedValue({
        id: "r1",
        tokenHash: "h",
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        user: deleted(),
        userId: "user-1",
      });
      await expect(service.refresh("raw")).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it("a blocked-but-not-deleted account behaves as before (still validates to null)", async () => {
      const { service, prisma } = createService();
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, isBlocked: true, deletedAt: null, roleRecord: null });
      await expect(service.validateUser("user-1")).resolves.toBeNull();
    });
  });

  it("rotates refresh tokens and revokes the old token after use", async () => {
    const { service, prisma } = createService();
    const existingRefresh = {
      id: "refresh-1",
      tokenHash: "old-hash",
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      user: baseUser,
    };
    prisma.refreshToken.findFirst.mockResolvedValue(existingRefresh);
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
    prisma.refreshToken.create.mockResolvedValue({ id: "refresh-2" });

    const result = await service.refresh("raw-refresh-token");

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "refresh-1", revokedAt: null } }),
    );
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    expect(result.refreshToken).toBeDefined();
  });

  it("detects refresh token reuse, revokes all user sessions, and logs an audit event", async () => {
    const { service, prisma, auditLogService } = createService();
    const revokedRefresh = {
      id: "refresh-1",
      userId: "user-1",
      tokenHash: hashToken("reused-token"),
      revokedAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 60_000),
      user: baseUser,
    };
    prisma.refreshToken.findFirst.mockResolvedValue(revokedRefresh);
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 2 });

    await expect(service.refresh("reused-token")).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: "user-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(auditLogService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        action: "auth.refresh-token-reuse-detected",
        entityType: "User",
        entityId: "user-1",
      }),
    );
  });

  it("refuses a token rotated a moment ago (two tabs) without revoking the other sessions", async () => {
    const { service, prisma, auditLogService } = createService();
    prisma.refreshToken.findFirst.mockResolvedValue({
      id: "refresh-1",
      userId: "user-1",
      tokenHash: hashToken("just-rotated"),
      revokedAt: new Date(Date.now() - 2000),
      expiresAt: new Date(Date.now() + 60_000),
      user: baseUser,
    });

    await expect(service.refresh("just-rotated")).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(auditLogService.record).not.toHaveBeenCalled();
  });

  it("rejects unknown refresh tokens", async () => {
    const { service, prisma } = createService();
    prisma.refreshToken.findFirst.mockResolvedValue(null);

    await expect(service.refresh("missing")).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects expired JWTs", () => {
    const expiredToken = jwtService.sign({ sub: "user-1" }, { expiresIn: "-1s" });
    expect(() => jwtService.verify(expiredToken)).toThrow();
  });

  it("changes the password, revokes refresh tokens, and records an audit log without leaking passwords", async () => {
    const { service, prisma, auditLogService } = createService();
    prisma.user.findUnique.mockResolvedValue(baseUser);
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    (bcrypt.hash as jest.Mock).mockResolvedValue("new-hash");

    const result = await service.changePassword("user-1", {
      currentPassword: "old",
      newPassword: "NewStrongPass123!",
    });

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      }),
    );
    expect(auditLogService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "auth.password-change",
        userId: "user-1",
      }),
    );
    expect(JSON.stringify(result)).not.toContain("new-hash");
  });

  it("rejects change-password when the current password is wrong", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue(baseUser);
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    await expect(
      service.changePassword("user-1", {
        currentPassword: "wrong",
        newPassword: "NewStrongPass123!",
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("forgot-password always returns the same generic message, even for unknown emails", async () => {
    const { service, prisma, emailService } = createService();
    prisma.user.findUnique.mockResolvedValueOnce(null);
    const unknownResult = await service.forgotPassword("unknown@example.com");

    prisma.user.findUnique.mockResolvedValueOnce(baseUser);
    prisma.user.update.mockResolvedValue(baseUser);
    const knownResult = await service.forgotPassword(baseUser.email);

    expect(unknownResult.message).toEqual(knownResult.message);
    expect(emailService.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          passwordResetToken: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      }),
    );
    const storedToken = (prisma.user.update as jest.Mock).mock.calls[0][0].data.passwordResetToken;
    const [, sentToken] = (emailService.sendPasswordResetEmail as jest.Mock).mock.calls[0];
    expect(storedToken).toEqual(hashToken(sentToken));
  });

  it("forgot-password answers without waiting for the e-mail provider (no timing leak)", async () => {
    const { service, prisma, emailService } = createService();
    prisma.user.findUnique.mockResolvedValueOnce(baseUser);
    prisma.user.update.mockResolvedValue(baseUser);
    (emailService.sendPasswordResetEmail as jest.Mock).mockImplementation(() => new Promise(() => undefined)); // never resolves
    await expect(service.forgotPassword(baseUser.email)).resolves.toHaveProperty("message");
  });

  it("forgot-password still answers normally when the e-mail provider fails", async () => {
    const { service, prisma, emailService } = createService();
    prisma.user.findUnique.mockResolvedValueOnce(baseUser);
    prisma.user.update.mockResolvedValue(baseUser);
    (emailService.sendPasswordResetEmail as jest.Mock).mockRejectedValue(new Error("smtp down"));
    await expect(service.forgotPassword(baseUser.email)).resolves.toHaveProperty("message");
    await new Promise((r) => setImmediate(r));
  });

  describe("P2-B-003: forgot-password cannot be used to invalidate the owner's link or flood the inbox", () => {
    const issuedMinutesAgo = (m: number) => new Date(Date.now() + 60 * 60_000 - m * 60_000); // expiry = issued + 60 min

    it("does not replace a reset token issued a moment ago, and sends nothing new (same generic answer)", async () => {
      const { service, prisma, emailService } = createService();
      prisma.user.findUnique.mockResolvedValueOnce({
        ...baseUser,
        passwordResetToken: hashToken("first"),
        passwordResetExpiresAt: issuedMinutesAgo(1),
      });
      const r: any = await service.forgotPassword(baseUser.email);
      expect(r.message).toMatch(/reset link has been sent/);
      expect(prisma.user.update).not.toHaveBeenCalled();
      await new Promise((res) => setImmediate(res));
      expect(emailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it("issues a fresh token once the cooldown has passed (an owner who lost the mail can ask again)", async () => {
      const { service, prisma, emailService } = createService();
      prisma.user.findUnique.mockResolvedValueOnce({
        ...baseUser,
        passwordResetToken: hashToken("first"),
        passwordResetExpiresAt: issuedMinutesAgo(10),
      });
      prisma.user.update.mockResolvedValue(baseUser);
      await service.forgotPassword(baseUser.email);
      expect(prisma.user.update).toHaveBeenCalledTimes(1);
      await new Promise((res) => setImmediate(res));
      expect(emailService.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    });

    it("sends at most 5 reset e-mails per account per hour", async () => {
      const { service, prisma, emailService } = createService();
      prisma.user.findUnique.mockResolvedValueOnce(baseUser);
      prisma.auditLog.count.mockResolvedValue(5);
      const r: any = await service.forgotPassword(baseUser.email);
      expect(r.message).toMatch(/reset link has been sent/);
      expect(prisma.user.update).not.toHaveBeenCalled();
      await new Promise((res) => setImmediate(res));
      expect(emailService.sendPasswordResetEmail).not.toHaveBeenCalled();
      expect(prisma.auditLog.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ action: "auth.password-reset-requested", entityId: baseUser.id }),
      });
    });
  });

  it("resets the password with a valid token and revokes refresh tokens", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue({
      ...baseUser,
      passwordResetToken: hashToken("valid-token"),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
    });
    (bcrypt.hash as jest.Mock).mockResolvedValue("new-hash");
    prisma.user.updateMany = jest.fn().mockResolvedValue({ count: 1 });

    await service.resetPassword("valid-token", "NewStrongPass123!");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { passwordResetToken: hashToken("valid-token") },
    });
    // single use (compare-and-set on the token) and the brute-force lock is lifted
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "user-1", passwordResetToken: hashToken("valid-token") },
      data: expect.objectContaining({
        passwordHash: "new-hash",
        passwordResetToken: null,
        failedLoginAttempts: 0,
        lockedUntil: null,
      }),
    });
  });

  it("lets only one of two simultaneous resets with the same link succeed", async () => {
    const { service, prisma, auditLogService } = createService();
    prisma.user.findUnique.mockResolvedValue({
      ...baseUser,
      passwordResetToken: hashToken("valid-token"),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
    });
    (bcrypt.hash as jest.Mock).mockResolvedValue("new-hash");
    prisma.user.updateMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const results = await Promise.allSettled([
      service.resetPassword("valid-token", "First123!"),
      service.resetPassword("valid-token", "Second123!"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", revokedAt: null },
      }),
    );
    expect(auditLogService.record).toHaveBeenCalledWith(expect.objectContaining({ action: "auth.password-reset" }));
  });

  it("rejects an expired password reset token", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue({
      ...baseUser,
      passwordResetToken: hashToken("valid-token"),
      passwordResetExpiresAt: new Date(Date.now() - 1000),
    });

    await expect(service.resetPassword("valid-token", "NewStrongPass123!")).rejects.toThrow("expired");
  });

  it("rejects an unknown password reset token", async () => {
    const { service, prisma } = createService();
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(service.resetPassword("missing", "NewStrongPass123!")).rejects.toThrow("Invalid password reset token");
  });
});
