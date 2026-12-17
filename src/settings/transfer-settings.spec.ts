import { BadRequestException } from "@nestjs/common";
import { SettingsService } from "./settings.service";

/** A transfer method can only be switched on together with where to send the money. */
describe("SettingsService transfer payment settings", () => {
  let prisma: any;
  let service: SettingsService;

  beforeEach(() => {
    prisma = {
      siteSettings: {
        findUnique: jest.fn().mockResolvedValue({
          id: "default",
          instapayEnabled: false,
          instapayAddress: null,
          vodafoneCashEnabled: false,
          vodafoneCashNumber: null,
        }),
        upsert: jest.fn().mockImplementation(({ update }) => Promise.resolve({ id: "default", ...update })),
      },
      systemSettings: { upsert: jest.fn() },
    };
    service = new SettingsService(prisma);
  });

  it("refuses to turn InstaPay on without an address", async () => {
    await expect(service.updateSiteSettings({ instapayEnabled: true })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("refuses to turn Vodafone Cash on without a number", async () => {
    await expect(service.updateSiteSettings({ vodafoneCashEnabled: true })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("turns both on with their details (trimmed)", async () => {
    const res = await service.updateSiteSettings({
      instapayEnabled: true,
      instapayAddress: "  rive@instapay ",
      vodafoneCashEnabled: true,
      vodafoneCashNumber: "01012345678",
    });
    expect(res).toEqual(
      expect.objectContaining({ instapayAddress: "rive@instapay", vodafoneCashNumber: "01012345678" }),
    );
  });

  it("keeps an existing address when only the switch changes", async () => {
    prisma.siteSettings.findUnique.mockResolvedValue({ instapayEnabled: false, instapayAddress: "rive@instapay" });
    await expect(service.updateSiteSettings({ instapayEnabled: true })).resolves.toBeDefined();
  });

  it("clearing the address while InstaPay is on is refused", async () => {
    prisma.siteSettings.findUnique.mockResolvedValue({ instapayEnabled: true, instapayAddress: "rive@instapay" });
    await expect(service.updateSiteSettings({ instapayAddress: "  " })).rejects.toBeInstanceOf(BadRequestException);
  });
});
