import { parseResetAdminArgs } from "../../scripts/reset-admin-args";

/** P2b-S3-007: `npm run reset-admin 'Pass'` used to create a full_admin whose e-mail WAS the password, and print it. */
describe("reset-admin argument parsing", () => {
  const STRONG = "Correct-Horse-9";
  it("takes e-mail then password", () => {
    expect(parseResetAdminArgs(["a@b.co", STRONG], {})).toEqual({ email: "a@b.co", password: STRONG });
  });
  it("takes the password from ADMIN_INITIAL_PASSWORD when only an e-mail is given (keeps it off the process list)", () => {
    expect(parseResetAdminArgs(["A@B.co"], { ADMIN_INITIAL_PASSWORD: STRONG })).toEqual({
      email: "a@b.co",
      password: STRONG,
    });
  });
  it("P3-5-S3-007a: a single argument that is not an e-mail is refused, never used as an e-mail or a password", () => {
    expect(() => parseResetAdminArgs([STRONG], {})).toThrow(/e-mail/i);
    expect(() => parseResetAdminArgs([STRONG], { ADMIN_INITIAL_PASSWORD: STRONG })).toThrow(/e-mail/i);
  });
  it("P3-5-S3-007b: no password anywhere = error, never a built-in default", () => {
    expect(() => parseResetAdminArgs(["a@b.co"], {})).toThrow(/password/i);
  });
  it("P3-5-S3-007c: a short password is refused", () => {
    expect(() => parseResetAdminArgs(["a@b.co", "short"], {})).toThrow(/12/);
  });
  it("A8: uses ADMIN_EMAIL, then SEED_ADMIN_EMAIL, when no argument is given; there is no built-in address", () => {
    expect(parseResetAdminArgs([], { ADMIN_INITIAL_PASSWORD: STRONG, ADMIN_EMAIL: "o@x.co" }).email).toBe("o@x.co");
    expect(parseResetAdminArgs([], { ADMIN_INITIAL_PASSWORD: STRONG, SEED_ADMIN_EMAIL: "S@X.co" }).email).toBe(
      "s@x.co",
    );
    expect(() => parseResetAdminArgs([], { ADMIN_INITIAL_PASSWORD: STRONG })).toThrow(/e-mail/i);
  });
  it("ignores flags such as --verbose", () => {
    expect(parseResetAdminArgs(["--x", "a@b.co", STRONG], {}).email).toBe("a@b.co");
  });
});
