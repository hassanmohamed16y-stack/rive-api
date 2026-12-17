import "reflect-metadata";
import { ExecutionContext, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AdminSettingsController } from "../settings/admin-settings.controller";
import { SettingsService } from "../settings/settings.service";
import { AdminOrdersController } from "../orders/admin-orders.controller";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { JwtStrategy } from "./jwt.strategy";
import { PermissionsGuard } from "./permissions.guard";
import { RolesGuard } from "./roles.guard";

/**
 * R-01: "enforce 2FA for admins" must not lock admins out, and must not open a bypass.
 * Real guards and real route metadata; only AuthService/Prisma are faked.
 */
const VALID_KEY = "a".repeat(64); // 32 bytes as hex, test only

type U = { id: string; role: string; roleName?: string; twoFactorEnabledAt: Date | null; permissions?: string[] };
const fullAdminNo2fa: U = { id: "owner", role: "ADMIN", roleName: "full_admin", twoFactorEnabledAt: null };
const staffNo2fa: U = {
  id: "staff",
  role: "ADMIN",
  roleName: "support",
  twoFactorEnabledAt: null,
  permissions: ["settings.edit", "orders.view"],
};
const staffWith2fa: U = { ...staffNo2fa, id: "staff2", twoFactorEnabledAt: new Date(0) };

async function authenticate(user: U, enforced: boolean) {
  const strategy = new JwtStrategy({
    validateUser: jest.fn().mockResolvedValue(user),
    isSessionActive: jest.fn().mockResolvedValue(true),
    isTwoFactorEnforced: jest.fn().mockResolvedValue(enforced),
  } as unknown as AuthService);
  return strategy.validate({ sub: user.id });
}

/** Runs RolesGuard + PermissionsGuard exactly as the route's decorators declare them. */
type Ctor = { prototype: object; name: string };
function canReach(user: object, controller: Ctor, method: string): string {
  const handler = (controller.prototype as Record<string, (...args: unknown[]) => unknown>)[method];
  const ctx = {
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  try {
    new RolesGuard(new Reflector()).canActivate(ctx);
    new PermissionsGuard(new Reflector()).canActivate(ctx);
    return "allowed";
  } catch (e) {
    return (e as Error).message;
  }
}

function settingsService(stored = { enforce2FAGlobally: true }) {
  const prisma: any = {
    systemSettings: {
      findUnique: jest.fn().mockResolvedValue(stored),
      upsert: jest.fn(async ({ update }: any) => ({ ...stored, ...update })),
    },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return { service: new SettingsService(prisma, audit as any), prisma, audit };
}

describe("R-01 2FA enforcement without lockout", () => {
  const saved = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    else process.env.TWO_FACTOR_ENCRYPTION_KEY = saved;
  });

  it("R01-01 an admin without 2FA can reach the 2FA setup flow", async () => {
    const user = await authenticate(staffNo2fa, true);
    expect(user).toMatchObject({ twoFactorSetupRequired: true });
    for (const m of ["setupTwoFactor", "enableTwoFactor", "getTwoFactorStatus"]) {
      expect(canReach(user, AuthController, m)).toBe("allowed");
    }
  });

  it("R01-02 an admin without 2FA cannot use business routes, a full_admin neither", async () => {
    for (const u of [staffNo2fa, fullAdminNo2fa]) {
      const user = await authenticate(u, true);
      expect(canReach(user, AdminOrdersController, "findAll")).toBe("Two-factor authentication setup is required");
    }
  });

  it("R01-02b the full_admin recovery mark exists only on PUT settings/enforce-2fa", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("fs"),
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      path = require("path");
    const walk = (d: string): string[] =>
      fs
        .readdirSync(d, { withFileTypes: true })
        .flatMap((e: { name: string; isDirectory(): boolean }) =>
          e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)],
        );
    const uses = walk(path.join(__dirname, ".."))
      .filter((f) => f.endsWith(".controller.ts"))
      .flatMap((f) =>
        (
          fs
            .readFileSync(f, "utf8")
            .match(/@AllowFullAdminTwoFactorRecovery\(\)[\s\S]{0,80}?@(Get|Post|Put|Patch|Delete)\("([^"]+)"\)/g) ?? []
        ).map((m: string) => `${path.basename(f)} ${m.replace(/\s+/g, " ")}`),
      );
    expect(uses).toEqual([
      'admin-settings.controller.ts @AllowFullAdminTwoFactorRecovery() @Put("settings/enforce-2fa")',
    ]);
  });

  it("R01-03 key missing: a full_admin without 2FA can switch enforcement OFF (emergency) and it is audited", async () => {
    delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    const user = await authenticate(fullAdminNo2fa, true);
    expect(canReach(user, AdminSettingsController, "updateEnforce2FA")).toBe("allowed");
    const { service, audit, prisma } = settingsService();
    const controller = new AdminSettingsController(service);
    await expect(controller.updateEnforce2FA({ enforce2FAGlobally: false }, { user } as any)).resolves.toEqual({
      enforce2FAGlobally: false,
    });
    expect(prisma.systemSettings.upsert).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner",
        action: "settings.enforce-2fa-updated",
        changes: { enforce2FAGlobally: false },
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "owner", action: "settings.enforce-2fa-emergency-disabled" }),
    );
  });

  it("R01-03b in recovery mode a full_admin cannot (re-)enable enforcement or do anything else", async () => {
    delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    const user = await authenticate(fullAdminNo2fa, true);
    const { service, prisma, audit } = settingsService();
    const controller = new AdminSettingsController(service);
    await expect(controller.updateEnforce2FA({ enforce2FAGlobally: true }, { user } as any)).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.systemSettings.upsert).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "settings.enforce-2fa-emergency-rejected",
        changes: { requested: true, reason: "only_disable_allowed" },
      }),
    );
    expect(canReach(user, AdminSettingsController, "updateMaintenanceMode")).toBe(
      "Two-factor authentication setup is required",
    );
  });

  it("R01-03c RV-01 key configured: a full_admin without 2FA cannot switch enforcement OFF; the attempt is audited", async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = VALID_KEY;
    const user = await authenticate(fullAdminNo2fa, true);
    const { service, prisma, audit } = settingsService();
    const controller = new AdminSettingsController(service);
    await expect(controller.updateEnforce2FA({ enforce2FAGlobally: false }, { user } as any)).rejects.toThrow(
      "Two-factor authentication setup is required",
    );
    expect(prisma.systemSettings.upsert).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner",
        action: "settings.enforce-2fa-emergency-rejected",
        changes: { requested: false, reason: "two_factor_configured" },
      }),
    );
    // the setup flow is the way forward
    for (const m of ["setupTwoFactor", "enableTwoFactor", "getTwoFactorStatus"]) {
      expect(canReach(user, AuthController, m)).toBe("allowed");
    }
  });

  it("R01-03d RV-01 key configured: a full_admin WITH 2FA still switches enforcement OFF normally", async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = VALID_KEY;
    const user = await authenticate({ ...fullAdminNo2fa, twoFactorEnabledAt: new Date(0) }, true);
    expect(user).not.toHaveProperty("twoFactorSetupRequired");
    const { service, audit } = settingsService();
    const controller = new AdminSettingsController(service);
    await expect(controller.updateEnforce2FA({ enforce2FAGlobally: false }, { user } as any)).resolves.toEqual({
      enforce2FAGlobally: false,
    });
    expect(audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "settings.enforce-2fa-emergency-disabled" }),
    );
  });

  it("R01-03e invalid key counts as missing (emergency OFF allowed); the service refuses direct misuse", async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = "too-short";
    const ok = settingsService();
    await expect(ok.service.emergencyDisableEnforce2FA(false, "owner")).resolves.toEqual({ enforce2FAGlobally: false });
    process.env.TWO_FACTOR_ENCRYPTION_KEY = VALID_KEY;
    const refused = settingsService();
    await expect(refused.service.emergencyDisableEnforce2FA(false, "owner")).rejects.toThrow(ForbiddenException);
    expect(refused.prisma.systemSettings.upsert).not.toHaveBeenCalled();
  });

  it("R01-04 a non-full_admin without 2FA cannot switch enforcement off, even holding settings.edit", async () => {
    const user = await authenticate(staffNo2fa, true);
    expect(canReach(user, AdminSettingsController, "updateEnforce2FA")).toBe(
      "Two-factor authentication setup is required",
    );
  });

  it("R01-05 enforcing 2FA is refused while TWO_FACTOR_ENCRYPTION_KEY is missing or invalid", async () => {
    for (const key of [undefined, "", "too-short"]) {
      if (key === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
      else process.env.TWO_FACTOR_ENCRYPTION_KEY = key;
      const { service, prisma } = settingsService({ enforce2FAGlobally: false });
      await expect(service.setEnforce2FA(true, "owner")).rejects.toThrow(ServiceUnavailableException);
      expect(prisma.systemSettings.upsert).not.toHaveBeenCalled();
      await expect(service.getEnforce2FA()).resolves.toMatchObject({ twoFactorConfigured: false });
    }
  });

  it("R01-05b switching enforcement OFF always works without a key; ON works with a valid key", async () => {
    delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    await expect(settingsService().service.setEnforce2FA(false, "owner")).resolves.toEqual({
      enforce2FAGlobally: false,
    });
    process.env.TWO_FACTOR_ENCRYPTION_KEY = VALID_KEY;
    const s = settingsService({ enforce2FAGlobally: false });
    await expect(s.service.setEnforce2FA(true, "owner")).resolves.toEqual({ enforce2FAGlobally: true });
    await expect(s.service.getEnforce2FA()).resolves.toMatchObject({ twoFactorConfigured: true });
  });

  it("R01-05c the setup endpoint itself reports the missing key clearly (503, no silent downgrade)", async () => {
    delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    const auth = new AuthService({} as any, {} as any, {} as any, {} as any);
    await expect(auth.setupTwoFactor("owner", { password: "pw" })).rejects.toThrow(
      "Two-factor authentication is not configured",
    );
    // enforcement stays in force for business routes (fail closed)
    const user = await authenticate(staffNo2fa, true);
    expect(canReach(user, AdminOrdersController, "findAll")).toBe("Two-factor authentication setup is required");
  });

  it("R01-06 admins who have 2FA keep normal access while enforcement is on", async () => {
    const user = await authenticate(staffWith2fa, true);
    expect(user).not.toHaveProperty("twoFactorSetupRequired");
    expect(canReach(user, AdminOrdersController, "findAll")).toBe("allowed");
    expect(canReach(user, AdminSettingsController, "updateEnforce2FA")).toBe("allowed");
  });

  it("R01-06b with enforcement off nobody is flagged and permissions work as before", async () => {
    const user = await authenticate(staffNo2fa, false);
    expect(user).not.toHaveProperty("twoFactorSetupRequired");
    expect(canReach(user, AdminSettingsController, "updateEnforce2FA")).toBe("allowed");
    expect(canReach({ ...user, permissions: [] }, AdminSettingsController, "updateEnforce2FA")).toBe(
      "Insufficient permissions to perform this action",
    );
  });

  it("R01-07 the 2FA login step is unchanged: public, throttled 5 per 15 min, not affected by enforcement", () => {
    const guards = Reflect.getMetadata("__guards__", AuthController.prototype.verifyTwoFactorLogin) ?? [];
    expect(guards).toHaveLength(0);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", AuthController.prototype.verifyTwoFactorLogin)).toBe(5);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", AuthController.prototype.verifyTwoFactorLogin)).toBe(900000);
  });
});
