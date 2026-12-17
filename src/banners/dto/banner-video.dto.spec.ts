import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CreateBannerDto } from "./create-banner.dto";
import { UpdateBannerDto } from "./update-banner.dto";

const base = { titleAr: "عنوان", startsAt: "2026-01-01", endsAt: "2026-02-01" };

async function errorsFor(cls: typeof CreateBannerDto | typeof UpdateBannerDto, body: object) {
  const dto = plainToInstance(cls, body);
  return { dto, errors: (await validate(dto)).map((e) => e.property) };
}

describe("banner video fields", () => {
  it.each([CreateBannerDto, UpdateBannerDto])("%p accepts https video URLs", async (cls) => {
    const { errors } = await errorsFor(cls, {
      ...base,
      videoUrl: "https://res.cloudinary.com/x/video/upload/hero.mp4",
      mobileVideoUrl: "https://res.cloudinary.com/x/video/upload/hero-m.mp4",
    });
    expect(errors).toEqual([]);
  });

  it.each([CreateBannerDto, UpdateBannerDto])("%p turns an empty string into null (remove)", async (cls) => {
    const { dto, errors } = await errorsFor(cls, { ...base, videoUrl: "", mobileVideoUrl: "" });
    expect(errors).toEqual([]);
    expect(dto.videoUrl).toBeNull();
    expect(dto.mobileVideoUrl).toBeNull();
  });

  it.each([CreateBannerDto, UpdateBannerDto])("%p rejects non-https or non-URL values", async (cls) => {
    const { errors } = await errorsFor(cls, {
      ...base,
      videoUrl: "http://example.com/a.mp4",
      mobileVideoUrl: "javascript:alert(1)",
    });
    expect(errors.sort()).toEqual(["mobileVideoUrl", "videoUrl"]);
  });
});
