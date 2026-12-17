import { ForbiddenException } from "@nestjs/common";
import { SettingsService } from "./settings.service";
import { AdminSettingsController } from "./admin-settings.controller";
import { SiteSettingsController } from "./site-settings.controller";

/** P2b-S2-3: settings writes leave an audit trail. P2b-S2-8: only a Full Admin may switch global 2FA enforcement off. */
describe("settings audit (P2b-S2-3)", () => {
  const before: any = {
    id: "default",
    instapayAddress: "old@instapay",
    vodafoneCashNumber: "01000000000",
    metaPixelId: null,
    instapayEnabled: true,
    vodafoneCashEnabled: true,
    isMaintenanceMode: false,
    codFee: { toNumber: () => 10 },
  };
  const build = (afterOver: Record<string, unknown> = {}) => {
    const after = { ...before, ...afterOver };
    const prisma: any = {
      siteSettings: { findUnique: jest.fn(async () => before), upsert: jest.fn(async () => after) },
      systemSettings: { upsert: jest.fn(async () => ({})), findUnique: jest.fn(async () => null) },
      alertSettings: {
        findUnique: jest.fn(async () => ({ id: "default", alertEmails: ["a@x.test"], lowStockThreshold: 5 })),
        upsert: jest.fn(async () => ({ id: "default", alertEmails: ["evil@x.test"], lowStockThreshold: 5 })),
      },
    };
    const audit: any = { record: jest.fn() };
    return { service: new SettingsService(prisma, audit), audit, prisma };
  };

  it("changing the payment recipients writes one audit row with old and new values and the actor", async () => {
    const { service, audit } = build({
      instapayAddress: "attacker@instapay",
      vodafoneCashNumber: "01999999999",
      metaPixelId: "123",
    });
    await service.updateSiteSettings(
      { instapayAddress: "attacker@instapay", vodafoneCashNumber: "01999999999", metaPixelId: "123" } as any,
      { userId: "staff-1", source: "dashboard" },
    );
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      userId: "staff-1",
      action: "settings.site-updated",
      entityType: "SiteSettings",
      changes: {
        instapayAddress: { from: "old@instapay", to: "attacker@instapay" },
        vodafoneCashNumber: { from: "01000000000", to: "01999999999" },
        metaPixelId: { from: null, to: "123" },
      },
    });
  });

  it("a write that changes nothing writes no audit row", async () => {
    const { service, audit } = build();
    await service.updateSiteSettings({ instapayAddress: "old@instapay" } as any, { userId: "s1" });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("maintenance mode flips are audited, including the owner's Telegram toggle (no user id, source named)", async () => {
    const { service, audit } = build({ isMaintenanceMode: true });
    await service.setMaintenanceMode(true, { source: "telegram" });
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      action: "settings.site-updated",
      changes: { isMaintenanceMode: { from: false, to: true }, _source: "telegram" },
    });
  });

  it("alert recipients changes are audited", async () => {
    const { service, audit } = build();
    await service.updateAlertSettings({ alertEmails: ["evil@x.test"] } as any, { userId: "s1" });
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      userId: "s1",
      action: "settings.alerts-updated",
      changes: { alertEmails: { from: ["a@x.test"], to: ["evil@x.test"] } },
    });
  });

  it("the controllers pass the signed-in user to the service", async () => {
    const svc: any = {
      updateSiteSettings: jest.fn(async () => ({})),
      updateAlertSettings: jest.fn(async () => ({})),
      setMaintenanceMode: jest.fn(async () => ({})),
    };
    const req = { user: { id: "staff-7" } };
    await new SiteSettingsController(svc).updateSiteSettings({ storeName: "x" } as any, req);
    await new AdminSettingsController(svc).updateAlertSettings({} as any, req);
    await new AdminSettingsController(svc).updateMaintenanceMode({ maintenanceMode: true } as any, req);
    expect(svc.updateSiteSettings.mock.calls[0][1]).toMatchObject({ userId: "staff-7" });
    expect(svc.updateAlertSettings.mock.calls[0][1]).toMatchObject({ userId: "staff-7" });
    expect(svc.setMaintenanceMode.mock.calls[0][1]).toMatchObject({ userId: "staff-7" });
  });
});

describe("enforce-2fa off needs a Full Admin (P2b-S2-8)", () => {
  const build = () => {
    const prisma: any = {
      systemSettings: {
        upsert: jest.fn(async ({ update }: any) => ({ enforce2FAGlobally: update.enforce2FAGlobally })),
      },
    };
    const audit: any = { record: jest.fn() };
    return { service: new SettingsService(prisma, audit), audit, prisma };
  };

  it("a role that only has settings.edit cannot switch enforcement off, and the attempt is audited", async () => {
    const { service, audit, prisma } = build();
    await expect(service.setEnforce2FA(false, "staff-1", "settings_editor")).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.systemSettings.upsert).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      action: "settings.enforce-2fa-disable-rejected",
      userId: "staff-1",
    });
  });

  it("the controller treats a missing role as not full_admin", async () => {
    const { service, prisma } = build();
    const controller = new AdminSettingsController(service);
    await expect(
      controller.updateEnforce2FA({ enforce2FAGlobally: false } as any, { user: { id: "s1" } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.systemSettings.upsert).not.toHaveBeenCalled();
  });

  it("a Full Admin can switch it off, and the change is audited", async () => {
    const { service, audit } = build();
    await expect(service.setEnforce2FA(false, "owner", "full_admin")).resolves.toEqual({ enforce2FAGlobally: false });
    expect(audit.record.mock.calls[0][0]).toMatchObject({ action: "settings.enforce-2fa-updated" });
  });

  it("switching it ON stays open to settings.edit (it only strengthens security)", async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = "a".repeat(64);
    const { service } = build();
    await expect(service.setEnforce2FA(true, "staff-1", "settings_editor")).resolves.toEqual({
      enforce2FAGlobally: true,
    });
  });
});
