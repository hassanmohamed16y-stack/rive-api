process.env.JWT_SECRET = process.env.JWT_SECRET ?? "test-jwt-secret-min-32-characters-long!!";
import { UnauthorizedException } from "@nestjs/common";
import { JwtStrategy } from "./jwt.strategy";

describe("JwtStrategy session check", () => {
  const user = { id: "u1", email: "a@b.c", role: "ADMIN" };

  function make(active: boolean) {
    const auth: any = {
      validateUser: jest.fn().mockResolvedValue(user),
      isSessionActive: jest.fn().mockResolvedValue(active),
      isTwoFactorEnforced: jest.fn().mockResolvedValue(false),
    };
    return { auth, strategy: new JwtStrategy(auth) };
  }

  it("accepts a token whose login session is still active", async () => {
    const { strategy, auth } = make(true);
    await expect(strategy.validate({ sub: "u1", sid: "s1" })).resolves.toMatchObject({ id: "u1", sid: "s1" });
    expect(auth.isSessionActive).toHaveBeenCalledWith("u1", "s1");
  });

  it("rejects a token right after its device was signed out", async () => {
    const { strategy } = make(false);
    await expect(strategy.validate({ sub: "u1", sid: "s1" })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects refresh / 2FA tokens used as access tokens", async () => {
    const { strategy } = make(true);
    await expect(strategy.validate({ sub: "u1", purpose: "2fa" })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
