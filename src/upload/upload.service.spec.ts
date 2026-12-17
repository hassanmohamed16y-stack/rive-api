import { BadRequestException } from "@nestjs/common";
import { UploadService } from "./upload.service";
import { detectImageMime } from "./image-signature";
import { detectVideoMime } from "./video-signature";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100af5b9c4a0000000049454e44ae426082",
  "hex",
);
const JPEG = Buffer.concat([Buffer.from("ffd8ffe000104a464946", "hex"), Buffer.alloc(20)]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x24, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
  Buffer.alloc(20),
]);

describe("detectImageMime", () => {
  it("detects png / jpeg / webp from leading bytes", () => {
    expect(detectImageMime(PNG)).toBe("image/png");
    expect(detectImageMime(JPEG)).toBe("image/jpeg");
    expect(detectImageMime(WEBP)).toBe("image/webp");
  });

  it("rejects other content (exe, gif, wav riff, too short)", () => {
    expect(detectImageMime(Buffer.from("MZ header executable code..."))).toBeUndefined();
    expect(detectImageMime(Buffer.from("GIF89a" + "x".repeat(20)))).toBeUndefined();
    expect(
      detectImageMime(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(8)])),
    ).toBeUndefined();
    expect(detectImageMime(Buffer.alloc(4))).toBeUndefined();
    expect(detectImageMime(undefined)).toBeUndefined();
  });
});

describe("UploadService.validateMimeType", () => {
  const service = new UploadService();
  const check = (buffer: Buffer, mimetype: string) =>
    (service as any).validateMimeType({ buffer, mimetype, size: buffer.length });

  it("accepts genuine PNG, JPEG and WEBP", async () => {
    await expect(check(PNG, "image/png")).resolves.toBeUndefined();
    await expect(check(JPEG, "image/jpeg")).resolves.toBeUndefined();
    await expect(check(WEBP, "image/webp")).resolves.toBeUndefined();
  });

  it("rejects disallowed declared mimetypes", async () => {
    await expect(check(PNG, "image/gif")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("rejects a file whose bytes are not a supported image", async () => {
    await expect(check(Buffer.from("MZ header executable code..."), "image/png")).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("rejects files over 4MB (Vercel request body ceiling)", async () => {
    await expect(
      (service as any).validateMimeType({ buffer: JPEG, mimetype: "image/jpeg", size: 4.5 * 1024 * 1024 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(20)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(20)]);

describe("detectVideoMime", () => {
  it("detects mp4 and webm from leading bytes", () => {
    expect(detectVideoMime(MP4)).toBe("video/mp4");
    expect(detectVideoMime(WEBM)).toBe("video/webm");
  });

  it("rejects images, executables and short buffers", () => {
    expect(detectVideoMime(PNG)).toBeUndefined();
    expect(detectVideoMime(Buffer.from("MZ header executable code..."))).toBeUndefined();
    expect(detectVideoMime(Buffer.alloc(4))).toBeUndefined();
    expect(detectVideoMime(undefined)).toBeUndefined();
  });
});

describe("UploadService.validateVideo", () => {
  const service = new UploadService();
  const check =
    (buffer: Buffer, mimetype: string, size = buffer.length) =>
    () =>
      (service as any).validateVideo({ buffer, mimetype, size });

  it("accepts genuine MP4 and WEBM", () => {
    expect(check(MP4, "video/mp4")).not.toThrow();
    expect(check(WEBM, "video/webm")).not.toThrow();
  });

  it("rejects other declared types, spoofed bytes and files over 4MB", () => {
    expect(check(MP4, "video/quicktime")).toThrow(BadRequestException);
    expect(check(PNG, "video/mp4")).toThrow(BadRequestException);
    expect(check(MP4, "video/mp4", 5 * 1024 * 1024)).toThrow(BadRequestException);
  });
});

describe("UploadService private images (transfer screenshots)", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { v2: cloudinary } = require("cloudinary");
  const service = new UploadService();
  afterEach(() => jest.restoreAllMocks());

  it("stores a reference, never a public link, and uploads as private", async () => {
    const spy = jest.spyOn(service, "uploadImage").mockResolvedValue({
      url: "https://res.cloudinary.com/x/private/p.png",
      public_id: "rive-payment-proofs/abc",
      format: "png",
    });
    const { ref } = await service.uploadPrivateImage(
      { buffer: PNG, mimetype: "image/png", size: PNG.length } as never,
      "rive-payment-proofs",
    );
    expect(spy).toHaveBeenCalledWith(expect.anything(), "rive-payment-proofs", "private");
    expect(ref).toBe("cloudinary-private:rive-payment-proofs/abc.png");
  });

  it("turns the reference into a link that expires in an hour", () => {
    const sign = jest
      .spyOn(cloudinary.utils, "private_download_url")
      .mockReturnValue("https://api.cloudinary.com/v1_1/x/image/download?sig");
    const before = Math.floor(Date.now() / 1000);
    expect(service.privateImageUrl("cloudinary-private:rive-payment-proofs/abc.png")).toBe(
      "https://api.cloudinary.com/v1_1/x/image/download?sig",
    );
    const [publicId, format, opts] = sign.mock.calls[0] as [string, string, { type: string; expires_at: number }];
    expect(publicId).toBe("rive-payment-proofs/abc");
    expect(format).toBe("png");
    expect(opts.type).toBe("private");
    expect(opts.expires_at - before).toBeGreaterThanOrEqual(3600);
    expect(opts.expires_at - before).toBeLessThan(3700);
  });

  it("leaves old public links and empty values alone", () => {
    expect(service.privateImageUrl("https://res.cloudinary.com/x/old.jpg")).toBe(
      "https://res.cloudinary.com/x/old.jpg",
    );
    expect(service.privateImageUrl(null)).toBeNull();
  });
});
