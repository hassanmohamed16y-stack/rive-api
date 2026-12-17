import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CreateBannerDto } from "../banners/dto/create-banner.dto";
import { UpdateBannerDto } from "../banners/dto/update-banner.dto";
import { UpdateSiteSettingsDto } from "../settings/dto/update-site-settings.dto";

const bad = [
  "javascript:alert(1)",
  "JAVASCRIPT:alert(1)",
  "data:text/html,x",
  "//evil.example/x",
  "vbscript:x",
  "evil.example/no-scheme",
];

const fails = async (cls: new () => object, field: string, value: unknown, base: object = {}) =>
  (await validate(plainToInstance(cls as never, { ...base, [field]: value }) as object)).some(
    (e) => e.property === field,
  );

describe("links stored by staff and rendered as <a href> on the public store", () => {
  describe.each(["facebookUrl", "instagramUrl", "tiktokUrl"])("site settings %s", (field) => {
    it.each(bad)("rejects %s", async (v) => expect(await fails(UpdateSiteSettingsDto, field, v)).toBe(true));
    it("accepts https, empty (clears) and omitted", async () => {
      expect(await fails(UpdateSiteSettingsDto, field, "https://instagram.com/rive")).toBe(false);
      expect(await fails(UpdateSiteSettingsDto, field, "")).toBe(false);
      expect(await fails(UpdateSiteSettingsDto, field, undefined)).toBe(false);
    });
  });

  describe.each([
    ["create", CreateBannerDto],
    ["update", UpdateBannerDto],
  ])("banner linkUrl (%s)", (_n, cls) => {
    it.each(bad.filter((v) => v !== "evil.example/no-scheme").concat(["evil.example/no-scheme"]))(
      "rejects %s",
      async (v) => expect(await fails(cls as never, "linkUrl", v)).toBe(true),
    );
    it.each(["/shop", "/categories/summer?x=1", "https://riveeg.com/offers", "http://localhost:3000/x", ""])(
      "accepts %s",
      async (v) => expect(await fails(cls as never, "linkUrl", v)).toBe(false),
    );
  });
});
