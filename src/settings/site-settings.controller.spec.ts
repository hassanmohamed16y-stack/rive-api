import { Test, TestingModule } from "@nestjs/testing";
import { PUBLIC_SITE_SETTINGS_FIELDS, SiteSettingsController } from "./site-settings.controller";
import { SettingsService } from "./settings.service";

describe("SiteSettingsController", () => {
  let controller: SiteSettingsController;
  let settingsService: {
    getSiteSettings: jest.Mock;
    updateSiteSettings: jest.Mock;
  };

  beforeEach(async () => {
    settingsService = {
      getSiteSettings: jest.fn(),
      updateSiteSettings: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SiteSettingsController],
      providers: [{ provide: SettingsService, useValue: settingsService }],
    }).compile();

    controller = module.get<SiteSettingsController>(SiteSettingsController);
  });

  it("gets public site settings", async () => {
    const mockSettings = { id: "default", storeName: "RIVÉ", freeShippingThreshold: 500 };
    settingsService.getSiteSettings.mockResolvedValue(mockSettings);

    const res = await controller.getPublicSiteSettings();
    expect(res).toEqual({ ...mockSettings, cardPaymentAvailable: false });
    expect(settingsService.getSiteSettings).toHaveBeenCalled();
  });

  describe("cardPaymentAvailable (business switch AND server gate)", () => {
    const ENV = "PAYMOB_CARD_PAYMENTS_ENABLED";
    const saved = process.env[ENV];
    afterEach(() => {
      if (saved === undefined) delete process.env[ENV];
      else process.env[ENV] = saved;
    });

    it.each([
      [true, "true", true],
      [true, " true ", true],
      [true, undefined, false],
      [true, "", false],
      [true, "false", false],
      [true, "TRUE", false],
      [true, "True", false],
      [true, "1", false],
      [true, "yes", false],
      [true, "on", false],
      [false, "true", false],
      [false, undefined, false],
      [undefined, "true", false],
      [null, "true", false],
      ["true", "true", false],
      [1, "true", false],
    ])("cardPaymentEnabled=%p, gate=%p -> %p", async (enabled, gate, expected) => {
      if (gate === undefined) delete process.env[ENV];
      else process.env[ENV] = gate as string;
      settingsService.getSiteSettings.mockResolvedValue({ id: "default", cardPaymentEnabled: enabled });
      const res = await controller.getPublicSiteSettings();
      expect(res.cardPaymentAvailable).toBe(expected);
    });

    it("exposes only a boolean: no gate value, key or payment configuration", async () => {
      process.env[ENV] = "true";
      settingsService.getSiteSettings.mockResolvedValue({ id: "default", cardPaymentEnabled: true });
      const res = await controller.getPublicSiteSettings();
      expect(Object.keys(res).sort()).toEqual(["cardPaymentAvailable", "cardPaymentEnabled", "id"]);
      expect(JSON.stringify(res)).not.toMatch(/PAYMOB|hmac|secret|api_?key/i);
    });

    it("the admin endpoints return the settings plus the same boolean (GET and PATCH)", async () => {
      const raw = { id: "default", cardPaymentEnabled: true, someAdminOnlyField: "x" };
      settingsService.getSiteSettings.mockResolvedValue(raw);
      process.env[ENV] = "false";
      expect(await controller.getSiteSettings()).toEqual({
        ...raw,
        cardPaymentAvailable: false,
        cardPaymentGateOpen: false,
      });
      process.env[ENV] = "true";
      expect(await controller.getSiteSettings()).toEqual({
        ...raw,
        cardPaymentAvailable: true,
        cardPaymentGateOpen: true,
      });
      settingsService.updateSiteSettings.mockResolvedValue({ ...raw, cardPaymentEnabled: false });
      expect(await controller.updateSiteSettings({ cardPaymentEnabled: false } as never)).toEqual({
        ...raw,
        cardPaymentEnabled: false,
        cardPaymentAvailable: false,
        cardPaymentGateOpen: true, // the gate is open, the business switch is off
      });
    });

    it("the gate state is for the dashboard only: never in the public response", async () => {
      process.env[ENV] = "true";
      settingsService.getSiteSettings.mockResolvedValue({ id: "default", cardPaymentEnabled: false });
      expect(await controller.getPublicSiteSettings()).not.toHaveProperty("cardPaymentGateOpen");
    });
  });

  describe("public settings: explicit field list (REL-09)", () => {
    // Prisma 7 no longer exposes `Prisma.dmmf`; the scalar-field enum lists the same columns (SiteSettings has no relations).
    const { Prisma } = jest.requireActual("../generated/prisma/client");
    const modelFields: string[] = Object.keys(Prisma.SiteSettingsScalarFieldEnum);

    it("the public list is exactly today's SiteSettings columns (a new column must be reviewed here)", () => {
      expect([...PUBLIC_SITE_SETTINGS_FIELDS].sort()).toEqual([...modelFields].sort());
    });

    it("a field that is not on the list never reaches the public response", async () => {
      settingsService.getSiteSettings.mockResolvedValue({
        id: "default",
        storeName: "RIVÉ",
        codEnabled: true,
        cardPaymentEnabled: false,
        // not on the list (e.g. columns added later, or anything internal)
        paymobApiKey: "should-never-leak",
        hmacSecret: "should-never-leak",
        internalNote: "staff only",
        adminEmail: "owner@example.test",
        alertWebhookUrl: "https://hooks.example.test/x",
      });
      const res = await controller.getPublicSiteSettings();
      expect(res).toEqual({
        id: "default",
        storeName: "RIVÉ",
        codEnabled: true,
        cardPaymentEnabled: false,
        cardPaymentAvailable: false,
      });
      expect(JSON.stringify(res)).not.toMatch(/should-never-leak|staff only|owner@example|hooks\.example/);
    });

    it("every key of the public response is on the list (plus cardPaymentAvailable)", async () => {
      const row = Object.fromEntries(modelFields.map((f) => [f, null]));
      settingsService.getSiteSettings.mockResolvedValue({ ...row, extra: 1 });
      const keys = Object.keys(await controller.getPublicSiteSettings()).sort();
      expect(keys).toEqual([...PUBLIC_SITE_SETTINGS_FIELDS, "cardPaymentAvailable"].sort());
    });

    it("no listed field name looks like a credential", () => {
      for (const f of PUBLIC_SITE_SETTINGS_FIELDS)
        expect(f).not.toMatch(/secret|password|token|apikey|api_key|hmac|private/i);
    });
  });

  it("gets site settings for admin", async () => {
    const mockSettings = { id: "default", storeName: "RIVÉ", freeShippingThreshold: 500 };
    settingsService.getSiteSettings.mockResolvedValue(mockSettings);

    const res = await controller.getSiteSettings();
    expect(res).toEqual({ ...mockSettings, cardPaymentAvailable: false, cardPaymentGateOpen: false });
    expect(settingsService.getSiteSettings).toHaveBeenCalled();
  });

  it("updates site settings via PATCH with freeShippingThreshold number", async () => {
    const dto = { storeName: "RIVÉ", freeShippingThreshold: 350 };
    const mockResponse = { id: "default", ...dto };
    settingsService.updateSiteSettings.mockResolvedValue(mockResponse);

    const res = await controller.updateSiteSettings(dto);
    expect(res).toEqual({ ...mockResponse, cardPaymentAvailable: false, cardPaymentGateOpen: false });
    expect(settingsService.updateSiteSettings).toHaveBeenCalledWith(dto, { userId: undefined, source: "dashboard" });
  });

  it("updates site settings via PATCH with freeShippingThreshold null", async () => {
    const dto = { freeShippingThreshold: null };
    const mockResponse = { id: "default", storeName: "RIVÉ", freeShippingThreshold: null };
    settingsService.updateSiteSettings.mockResolvedValue(mockResponse);

    const res = await controller.updateSiteSettings(dto);
    expect(res).toEqual({ ...mockResponse, cardPaymentAvailable: false, cardPaymentGateOpen: false });
    expect(settingsService.updateSiteSettings).toHaveBeenCalledWith(dto, { userId: undefined, source: "dashboard" });
  });
});
