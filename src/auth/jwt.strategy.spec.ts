import { UnauthorizedException } from "@nestjs/common";
import { JwtStrategy } from "./jwt.strategy";
import { AuthService } from "./auth.service";

function build(overrides: Partial<Record<"validateUser" | "isSessionActive" | "isTwoFactorEnforced", jest.Mock>> = {}) {
  const authService = {
    validateUser: jest.fn().mockResolvedValue({ id: "u1", role: "ADMIN" }),
    isSessionActive: jest.fn().mockResolvedValue(true),
    isTwoFactorEnforced: jest.fn().mockResolvedValue(false),
    ...overrides,
  };
  return { strategy: new JwtStrategy(authService as unknown as AuthService), authService };
}

describe("JwtStrategy.validate", () => {
  it("accepts an access token and returns the loaded user", async () => {
    const { strategy, authService } = build();
    await expect(strategy.validate({ userId: "u1" })).resolves.toEqual({ id: "u1", userId: "u1", role: "ADMIN" });
    expect(authService.validateUser).toHaveBeenCalledWith("u1");
  });

  it.each([
    ["userId", { userId: "a" }, "a"],
    ["sub", { sub: "b" }, "b"],
    ["id", { id: "c" }, "c"],
  ])("reads the user id from %s", async (_k, payload, expected) => {
    const { strategy, authService } = build();
    await strategy.validate(payload);
    expect(authService.validateUser).toHaveBeenCalledWith(expected);
  });

  it("exposes userId (= the database id) for customer routes that read req.user.userId", async () => {
    const { strategy } = build({ validateUser: jest.fn().mockResolvedValue({ id: "db-id", role: "CUSTOMER" }) });
    await expect(strategy.validate({ sub: "db-id" })).resolves.toMatchObject({ id: "db-id", userId: "db-id" });
  });

  it("prefers userId over sub over id", async () => {
    const { strategy, authService } = build();
    await strategy.validate({ userId: "a", sub: "b", id: "c" });
    expect(authService.validateUser).toHaveBeenCalledWith("a");
  });

  it("accepts purpose=access explicitly", async () => {
    const { strategy } = build();
    await expect(strategy.validate({ userId: "u1", purpose: "access" })).resolves.toBeDefined();
  });

  it.each(["password-reset", "email-verification", "2fa", "refresh", "ACCESS"])(
    "rejects tokens minted for another purpose (%s) so they can't be used as a login",
    async (purpose) => {
      const { strategy, authService } = build();
      await expect(strategy.validate({ userId: "u1", purpose })).rejects.toThrow(UnauthorizedException);
      expect(authService.validateUser).not.toHaveBeenCalled();
    },
  );

  it("rejects a payload with no user identifier", async () => {
    const { strategy } = build();
    await expect(strategy.validate({ role: "ADMIN" })).rejects.toThrow("Invalid token payload");
    await expect(strategy.validate({})).rejects.toThrow(UnauthorizedException);
  });

  it("rejects deleted / deactivated users even with a valid signature", async () => {
    const { strategy } = build({ validateUser: jest.fn().mockResolvedValue(null) });
    await expect(strategy.validate({ userId: "gone" })).rejects.toThrow("User no longer exists or is inactive");
  });

  it("does not trust role/email claims inside the token (role comes from the database)", async () => {
    const { strategy } = build({ validateUser: jest.fn().mockResolvedValue({ id: "u1", role: "CUSTOMER" }) });
    const result = await strategy.validate({ userId: "u1", role: "ADMIN" });
    expect(result).toMatchObject({ role: "CUSTOMER" });
  });

  describe("sessions (sid)", () => {
    it("attaches sid to the user when the session is still active", async () => {
      const { strategy, authService } = build();
      await expect(strategy.validate({ userId: "u1", sid: "s1" })).resolves.toEqual({
        id: "u1",
        userId: "u1",
        role: "ADMIN",
        sid: "s1",
      });
      expect(authService.isSessionActive).toHaveBeenCalledWith("u1", "s1");
    });

    it("rejects a signed-out session immediately", async () => {
      const { strategy } = build({ isSessionActive: jest.fn().mockResolvedValue(false) });
      await expect(strategy.validate({ userId: "u1", sid: "s1" })).rejects.toThrow("Session signed out");
    });

    it("skips the session lookup for legacy tokens without sid", async () => {
      const { strategy, authService } = build();
      await strategy.validate({ userId: "u1" });
      expect(authService.isSessionActive).not.toHaveBeenCalled();
    });

    it("checks the user before the session, so a deleted user never reaches the session store", async () => {
      const { strategy, authService } = build({ validateUser: jest.fn().mockResolvedValue(null) });
      await expect(strategy.validate({ userId: "u1", sid: "s1" })).rejects.toThrow(UnauthorizedException);
      expect(authService.isSessionActive).not.toHaveBeenCalled();
    });
  });

  describe("enforce 2FA", () => {
    it("flags an admin without 2FA while enforcement is on", async () => {
      const { strategy } = build({
        validateUser: jest.fn().mockResolvedValue({ id: "a1", role: "ADMIN", twoFactorEnabledAt: null }),
        isTwoFactorEnforced: jest.fn().mockResolvedValue(true),
      });
      await expect(strategy.validate({ sub: "a1" })).resolves.toMatchObject({ twoFactorSetupRequired: true });
    });

    it("does not flag an admin who has 2FA, a customer, or anyone when enforcement is off", async () => {
      const cases = [
        { user: { id: "a1", role: "ADMIN", twoFactorEnabledAt: new Date() }, enforced: true },
        { user: { id: "c1", role: "CUSTOMER", twoFactorEnabledAt: null }, enforced: true },
        { user: { id: "a1", role: "ADMIN", twoFactorEnabledAt: null }, enforced: false },
      ];
      for (const c of cases) {
        const { strategy } = build({
          validateUser: jest.fn().mockResolvedValue(c.user),
          isTwoFactorEnforced: jest.fn().mockResolvedValue(c.enforced),
        });
        expect(await strategy.validate({ sub: c.user.id })).not.toHaveProperty("twoFactorSetupRequired");
      }
    });
  });
});
