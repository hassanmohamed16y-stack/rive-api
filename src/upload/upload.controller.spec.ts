import { Test, TestingModule } from "@nestjs/testing";
import { createHash } from "node:crypto";
import { AuditLogService } from "../audit-log/audit-log.service";
import { UploadController } from "./upload.controller";
import { UploadService } from "./upload.service";
import { UploadedImageFile } from "./uploaded-image-file.type";

describe("UploadController", () => {
  let controller: UploadController;
  let uploadService: jest.Mocked<UploadService>;
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const req = { user: { id: "admin-1" } } as never;

  beforeEach(async () => {
    const mockUploadService = {
      uploadImage: jest.fn(),
      uploadVideo: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UploadController],
      providers: [
        { provide: UploadService, useValue: mockUploadService },
        { provide: AuditLogService, useValue: audit },
      ],
    }).compile();

    controller = module.get<UploadController>(UploadController);
    uploadService = module.get(UploadService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("uploadImage", () => {
    it("delegates image upload to UploadService", async () => {
      const mockFile: UploadedImageFile = {
        originalname: "test.png",
        mimetype: "image/png",
        buffer: Buffer.from("test-image"),
        size: 100,
      };

      const mockResponse = {
        public_id: "rive/test-public-id",
        url: "https://res.cloudinary.com/demo/image/upload/v123456/test.png",
      };

      uploadService.uploadImage.mockResolvedValue(mockResponse);

      const res = await controller.uploadImage(mockFile, req);

      expect(uploadService.uploadImage).toHaveBeenCalledWith(mockFile);
      expect(res).toBe(mockResponse);
    });
  });

  describe("audit (item 8)", () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("rest-of-the-image"),
    ]);
    const file: UploadedImageFile = {
      originalname: "private-name.png",
      mimetype: "image/png",
      buffer: png,
      size: png.length,
    };

    it("UA-1 an image upload is audited with actor, kind, detected type, size and hash, and never the content or file name", async () => {
      uploadService.uploadImage.mockResolvedValue({ public_id: "rive/abc", url: "https://x/y.png" } as never);
      await controller.uploadImage(file, req);
      expect(audit.record).toHaveBeenCalledTimes(1);
      const entry = audit.record.mock.calls[0][0];
      expect(entry).toMatchObject({
        userId: "admin-1",
        action: "media.upload",
        entityType: "Media",
        entityId: "rive/abc",
      });
      expect(entry.changes).toEqual({
        kind: "image",
        detectedType: "image/png",
        sizeBytes: png.length,
        sha256: createHash("sha256").update(png).digest("hex"),
      });
      const text = JSON.stringify(entry);
      expect(text).not.toContain("private-name");
      expect(text).not.toContain("rest-of-the-image");
    });

    it("UA-2 a video upload is audited the same way", async () => {
      const mp4 = Buffer.from("....ftypisom-video-bytes");
      uploadService.uploadVideo.mockResolvedValue({ public_id: "rive/vid", url: "https://x/v.mp4" } as never);
      await controller.uploadVideo(
        { originalname: "a.mp4", mimetype: "video/mp4", buffer: mp4, size: mp4.length },
        req,
      );
      expect(audit.record.mock.calls[0][0].changes).toMatchObject({
        kind: "video",
        detectedType: "video/mp4",
        sizeBytes: mp4.length,
      });
    });

    it("UA-3 a refused upload leaves no audit entry and the error reaches the caller", async () => {
      uploadService.uploadImage.mockRejectedValue(new Error("Only JPEG, PNG, and WEBP images are allowed"));
      await expect(controller.uploadImage(file, req)).rejects.toThrow("Only JPEG");
      expect(audit.record).not.toHaveBeenCalled();
    });
  });
});
