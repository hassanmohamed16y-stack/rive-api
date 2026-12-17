import "reflect-metadata";
import { AuthController } from "./auth.controller";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { RolesGuard } from "./roles.guard";
import { ROLES_KEY } from "./roles.decorator";

const guardsOf = (method: keyof AuthController): unknown[] =>
  Reflect.getMetadata("__guards__", AuthController.prototype[method]) ?? [];
const rolesOf = (method: keyof AuthController): string[] | undefined =>
  Reflect.getMetadata(ROLES_KEY, AuthController.prototype[method]);

function build() {
  const names = [
    "register",
    "login",
    "refresh",
    "logout",
    "requestEmailVerification",
    "confirmEmailVerification",
    "me",
    "changePassword",
    "forgotPassword",
    "resetPassword",
    "setupTwoFactor",
    "enableTwoFactor",
    "disableTwoFactor",
    "regenerateRecoveryCodes",
    "getTwoFactorStatus",
    "verifyTwoFactorLogin",
  ];
  const service = Object.fromEntries(names.map((n) => [n, jest.fn().mockResolvedValue({ ok: n })]));
  return { controller: new AuthController(service as never), service };
}

describe("AuthController delegation", () => {
  beforeAll(() => {
    process.env.CUSTOMER_REGISTRATION_ENABLED = "true";
  });
  afterAll(() => {
    delete process.env.CUSTOMER_REGISTRATION_ENABLED;
  });
  it("register / refresh / logout / reset pass only the needed field", async () => {
    const { controller, service } = build();
    await controller.register({ email: "a@b.c" } as never);
    await controller.refresh({ refreshToken: "rt" } as never);
    await controller.logout({ refreshToken: "rt" } as never);
    await controller.forgotPassword({ email: "a@b.c" } as never);
    await controller.resetPassword({ token: "t", newPassword: "N" } as never);
    await controller.confirmEmailVerification({ token: "t" } as never);
    expect(service.register).toHaveBeenCalledWith({ email: "a@b.c" });
    expect(service.refresh).toHaveBeenCalledWith("rt");
    expect(service.logout).toHaveBeenCalledWith("rt");
    expect(service.forgotPassword).toHaveBeenCalledWith("a@b.c");
    expect(service.resetPassword).toHaveBeenCalledWith("t", "N");
    expect(service.confirmEmailVerification).toHaveBeenCalledWith("t");
  });

  it("login forwards ip and user-agent for session tracking", async () => {
    const { controller, service } = build();
    await controller.login({ email: "a" } as never, { ip: "1.2.3.4", headers: { "user-agent": "UA" } } as never);
    expect(service.login).toHaveBeenCalledWith({ email: "a" }, { ip: "1.2.3.4", userAgent: "UA" });
  });

  it("login tolerates a missing request and a non-string user-agent", async () => {
    const { controller, service } = build();
    await controller.login({ email: "a" } as never);
    await controller.login({ email: "a" } as never, { ip: "x", headers: { "user-agent": ["a", "b"] } } as never);
    expect(service.login).toHaveBeenNthCalledWith(1, { email: "a" }, { ip: undefined, userAgent: undefined });
    expect(service.login).toHaveBeenNthCalledWith(2, { email: "a" }, { ip: "x", userAgent: undefined });
  });

  it("2fa/verify forwards ip and user-agent too", async () => {
    const { controller, service } = build();
    await controller.verifyTwoFactorLogin(
      { code: "1" } as never,
      { ip: "9.9.9.9", headers: { "user-agent": "UA" } } as never,
    );
    expect(service.verifyTwoFactorLogin).toHaveBeenCalledWith({ code: "1" }, { ip: "9.9.9.9", userAgent: "UA" });
  });

  it("authenticated routes act on the token's user id, never a client-supplied one", async () => {
    const { controller, service } = build();
    const req = { user: { id: "me-1" } } as never;
    await controller.me(req);
    await controller.requestEmailVerification(req);
    await controller.changePassword(req, { currentPassword: "a", newPassword: "b" } as never);
    await controller.setupTwoFactor(req, { password: "pw" } as never);
    await controller.enableTwoFactor(req, { code: "1", password: "pw" } as never);
    await controller.disableTwoFactor(req, { code: "1", password: "pw" } as never);
    await controller.regenerateRecoveryCodes(req, { code: "1", password: "pw" } as never);
    await controller.getTwoFactorStatus(req);
    for (const fn of [
      "me",
      "requestEmailVerification",
      "changePassword",
      "setupTwoFactor",
      "enableTwoFactor",
      "disableTwoFactor",
      "regenerateRecoveryCodes",
      "getTwoFactorStatus",
    ]) {
      expect(service[fn].mock.calls[0][0]).toBe("me-1");
    }
  });
});

describe("AuthController route protection", () => {
  it.each(["me", "changePassword", "requestEmailVerification"] as const)("%s requires a login", (m) => {
    expect(guardsOf(m)).toContain(JwtAuthGuard);
  });

  it.each([
    "setupTwoFactor",
    "enableTwoFactor",
    "disableTwoFactor",
    "regenerateRecoveryCodes",
    "getTwoFactorStatus",
  ] as const)("%s requires login AND the ADMIN role", (m) => {
    expect(guardsOf(m)).toEqual(expect.arrayContaining([JwtAuthGuard, RolesGuard]));
    expect(rolesOf(m)).toEqual(["ADMIN"]);
  });

  it.each([
    "register",
    "login",
    "refresh",
    "forgotPassword",
    "resetPassword",
    "verifyTwoFactorLogin",
    "confirmEmailVerification",
  ] as const)("%s is public by design (no guard)", (m) => {
    expect(guardsOf(m)).toHaveLength(0);
  });
});

describe("AuthController brute-force throttles", () => {
  const limitOf = (m: keyof AuthController) =>
    Reflect.getMetadata("THROTTLER:LIMITdefault", AuthController.prototype[m]);
  const ttlOf = (m: keyof AuthController) => Reflect.getMetadata("THROTTLER:TTLdefault", AuthController.prototype[m]);

  it("login and 2fa/verify: 5 tries per 15 minutes", () => {
    for (const m of ["login", "verifyTwoFactorLogin"] as const) {
      expect([limitOf(m), ttlOf(m)]).toEqual([5, 900000]);
    }
  });
  it("forgot / reset password: 3 per hour (stops e-mail bombing and token guessing)", () => {
    for (const m of ["forgotPassword", "resetPassword"] as const) {
      expect([limitOf(m), ttlOf(m)]).toEqual([3, 3600000]);
    }
  });
  it("register and change-password: 5 per minute", () => {
    for (const m of ["register", "changePassword"] as const) {
      expect([limitOf(m), ttlOf(m)]).toEqual([5, 60000]);
    }
  });
  it("every route has an explicit throttle", () => {
    for (const name of Object.getOwnPropertyNames(AuthController.prototype).filter((n) => n !== "constructor")) {
      expect(limitOf(name as keyof AuthController)).toEqual(expect.any(Number));
    }
  });
});
