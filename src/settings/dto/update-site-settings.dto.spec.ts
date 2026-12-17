import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UpdateSiteSettingsDto } from "./update-site-settings.dto";

async function errorsFor(payload: Record<string, unknown>) {
  return validate(plainToInstance(UpdateSiteSettingsDto, payload));
}

describe("UpdateSiteSettingsDto businessHours", () => {
  it("accepts the plain text typed in the admin", async () => {
    expect(await errorsFor({ businessHours: "كل يوم من 10 صباحًا لـ 10 مساءً" })).toHaveLength(0);
  });

  it("accepts the field being absent", async () => {
    expect(await errorsFor({ storeName: "RIVÉ" })).toHaveLength(0);
  });

  it("rejects an object and over-long text", async () => {
    expect(await errorsFor({ businessHours: { sunday: "9-5" } })).not.toHaveLength(0);
    expect(await errorsFor({ businessHours: "x".repeat(501) })).not.toHaveLength(0);
  });
});
