import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { UpdateSiteSettingsDto } from "./dto/update-site-settings.dto";
import { SettingsService } from "./settings.service";

describe("Meta Pixel ID setting", () => {
  const errors = (metaPixelId: string) =>
    validateSync(plainToInstance(UpdateSiteSettingsDto, { metaPixelId })).filter((e) => e.property === "metaPixelId");

  it("accepts the number from Events Manager, or empty to turn it off", () => {
    expect(errors("1234567890123456")).toHaveLength(0);
    expect(errors("")).toHaveLength(0);
  });

  it("refuses anything that is not a plain pixel number (no script can sneak in)", () => {
    expect(errors("123")).not.toHaveLength(0);
    expect(errors("12345678901'><script>")).not.toHaveLength(0);
    expect(errors("fbq('init','1')")).not.toHaveLength(0);
  });

  it("stores empty as null so the store loads no pixel", async () => {
    const prisma: any = {
      siteSettings: {
        findUnique: jest.fn().mockResolvedValue({ id: "default" }),
        upsert: jest.fn().mockImplementation(({ update }) => Promise.resolve({ id: "default", ...update })),
      },
      systemSettings: { upsert: jest.fn() },
    };
    const service = new SettingsService(prisma);
    const off = await service.updateSiteSettings({ metaPixelId: "  " } as UpdateSiteSettingsDto);
    expect(off.metaPixelId).toBeNull();
    const on = await service.updateSiteSettings({ metaPixelId: " 1234567890123456 " } as UpdateSiteSettingsDto);
    expect(on.metaPixelId).toBe("1234567890123456");
  });
});
