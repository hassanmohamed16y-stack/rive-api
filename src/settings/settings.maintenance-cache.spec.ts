import { SettingsService, MAINTENANCE_CACHE_TTL_MS } from "./settings.service";

/** PERF-01: the guard asks for the maintenance flag on every public request; the database must not be hit each time. */
describe("SettingsService maintenance flag cache", () => {
  function build(initial = false) {
    const row = { id: "default", isMaintenanceMode: initial, instapayEnabled: false, vodafoneCashEnabled: false };
    const prisma = {
      siteSettings: {
        findUnique: jest.fn(async () => ({ ...row })),
        upsert: jest.fn(async ({ update }: { update: Record<string, unknown> }) => Object.assign(row, update)),
      },
      systemSettings: { upsert: jest.fn() },
    };
    return { service: new SettingsService(prisma as never), prisma, row };
  }

  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date("2026-12-01T10:00:00Z")));
  afterEach(() => jest.useRealTimers());

  it("reads the database once for many calls inside the TTL", async () => {
    const { service, prisma } = build();
    for (let i = 0; i < 50; i++) await service.getMaintenanceMode();
    expect(prisma.siteSettings.findUnique).toHaveBeenCalledTimes(1);
  });

  it("reads again after the TTL expires and sees a change made elsewhere", async () => {
    const { service, prisma, row } = build(false);
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: false });
    row.isMaintenanceMode = true; // changed by another instance
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: false }); // still cached
    jest.advanceTimersByTime(MAINTENANCE_CACHE_TTL_MS + 1);
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: true });
    expect(prisma.siteSettings.findUnique).toHaveBeenCalledTimes(2);
  });

  it("a change made through this instance is visible at once (cache cleared by the write)", async () => {
    const { service } = build(false);
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: false });
    await service.setMaintenanceMode(true);
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: true });
    await service.updateSiteSettings({ isMaintenanceMode: false });
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: false });
  });

  it("a database error is not cached", async () => {
    const { service, prisma } = build(true);
    prisma.siteSettings.findUnique.mockRejectedValueOnce(new Error("db down"));
    await expect(service.getMaintenanceMode()).rejects.toThrow("db down");
    expect(await service.getMaintenanceMode()).toEqual({ maintenanceMode: true });
  });
});
