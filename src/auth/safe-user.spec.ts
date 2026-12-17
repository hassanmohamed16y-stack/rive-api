import { SENSITIVE_USER_FIELDS, toSafeUser } from "./safe-user";

describe("toSafeUser", () => {
  const user = {
    id: "u1",
    email: "a@b.c",
    role: "ADMIN",
    twoFactorEnabledAt: new Date(0),
    passwordHash: "h",
    emailVerificationToken: "t",
    emailVerificationExpiresAt: new Date(),
    passwordResetToken: "r",
    passwordResetExpiresAt: new Date(),
    failedLoginAttempts: 3,
    lockedUntil: new Date(),
    twoFactorSecretEnc: "enc",
    twoFactorLastUsedStep: 1,
  };

  it("drops every sensitive field", () => {
    const safe = toSafeUser(user) as Record<string, unknown>;
    for (const field of SENSITIVE_USER_FIELDS) expect(safe).not.toHaveProperty(field);
  });

  it("keeps the public fields, including whether 2FA is on", () => {
    expect(toSafeUser(user)).toEqual({ id: "u1", email: "a@b.c", role: "ADMIN", twoFactorEnabledAt: new Date(0) });
  });

  it("does not mutate the input", () => {
    toSafeUser(user);
    expect(user.passwordHash).toBe("h");
  });
});
