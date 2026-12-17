import { BadRequestException, Injectable } from "@nestjs/common";
import { v2 as cloudinary } from "cloudinary";
import * as streamifier from "streamifier";
import { detectImageMime } from "./image-signature";
import { detectVideoMime } from "./video-signature";
import { UploadedImageFile } from "./uploaded-image-file.type";

/**
 * The API runs as a Vercel function, which rejects request bodies above ~4.5MB, so uploads
 * larger than this would fail before reaching our code. Keep limits under that ceiling.
 */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Short looping hero videos only: 5-10 seconds is about 2MB. */
export const MAX_VIDEO_BYTES = 4 * 1024 * 1024;
/** Marks a stored value as a private Cloudinary image (see uploadPrivateImage). */
export const PRIVATE_PREFIX = "cloudinary-private:";

@Injectable()
export class UploadService {
  constructor() {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      secure: true,
    });
  }

  private async validateMimeType(file: UploadedImageFile) {
    const allowed = ["image/jpeg", "image/png", "image/webp"];

    if (!file || !file.mimetype || !allowed.includes(file.mimetype)) {
      throw new BadRequestException("Only JPEG, PNG, and WEBP images are allowed");
    }

    if (file.size > MAX_IMAGE_BYTES) {
      throw new BadRequestException("Image size must be 4MB or less");
    }

    // Validate magic bytes to prevent spoofed file uploads
    const detected = detectImageMime(file.buffer);
    if (!detected) {
      throw new BadRequestException(
        "File magic bytes do not match declared MIME type. Only JPEG, PNG, and WEBP are allowed.",
      );
    }
  }

  /**
   * Uploads an image nobody can open from a link alone (transfer screenshots carry the
   * shopper's bank details). Returns a reference, not a URL: `privateImageUrl()` turns it
   * into a link that works for one hour, made fresh each time the dashboard asks.
   */
  async uploadPrivateImage(file: UploadedImageFile, folder: string): Promise<{ ref: string }> {
    const { public_id, format } = await this.uploadImage(file, folder, "private");
    return { ref: `${PRIVATE_PREFIX}${public_id}.${format ?? "jpg"}` };
  }

  /**
   * Best-effort removal of a private image that no order points to (the order changed while the
   * file was uploading). Never throws: a failed delete only leaves the file where it was, and the
   * caller already has its own error to report. UNCONFIRMED against the real storage provider.
   */
  async deletePrivateImage(ref: string): Promise<boolean> {
    if (!ref || !ref.startsWith(PRIVATE_PREFIX)) return false;
    const rest = ref.slice(PRIVATE_PREFIX.length);
    const dot = rest.lastIndexOf(".");
    const publicId = dot > 0 ? rest.slice(0, dot) : rest;
    try {
      const res = await cloudinary.uploader.destroy(publicId, { type: "private", resource_type: "image" });
      return res?.result === "ok";
    } catch {
      return false;
    }
  }

  /** A one-hour link for a private image reference; any other value comes back unchanged. */
  privateImageUrl(ref: string | null | undefined, ttlSeconds = 3600): string | null {
    if (!ref) return null;
    if (!ref.startsWith(PRIVATE_PREFIX)) return ref;
    const rest = ref.slice(PRIVATE_PREFIX.length);
    const dot = rest.lastIndexOf(".");
    const publicId = dot > 0 ? rest.slice(0, dot) : rest;
    const format = dot > 0 ? rest.slice(dot + 1) : "jpg";
    return cloudinary.utils.private_download_url(publicId, format, {
      type: "private",
      resource_type: "image",
      expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
    });
  }

  async uploadImage(
    file: UploadedImageFile,
    folder = "rive-products",
    type: "upload" | "private" = "upload",
  ): Promise<{ url: string; public_id: string; format?: string }> {
    await this.validateMimeType(file);

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          type,
          resource_type: "image",
          transformation: [{ quality: "auto", fetch_format: "auto" }],
        },
        (error, result) => {
          if (error || !result) {
            reject(new BadRequestException("Failed to upload image to Cloudinary."));
            return;
          }

          resolve({
            url: result.secure_url,
            public_id: result.public_id,
            format: result.format,
          });
        },
      );

      const bufferStream = streamifier.createReadStream(file.buffer);
      bufferStream.pipe(uploadStream);
    });
  }

  private validateVideo(file: UploadedImageFile) {
    const allowed = ["video/mp4", "video/webm"];

    if (!file || !file.mimetype || !allowed.includes(file.mimetype)) {
      throw new BadRequestException("Only MP4 and WEBM videos are allowed");
    }

    if (file.size > MAX_VIDEO_BYTES) {
      throw new BadRequestException("Video size must be 4MB or less");
    }

    if (!detectVideoMime(file.buffer)) {
      throw new BadRequestException("File magic bytes do not match a video. Only MP4 and WEBM are allowed.");
    }
  }

  /** Uploads a short hero video. Audio is stripped: hero videos always play muted. */
  async uploadVideo(file: UploadedImageFile): Promise<{ url: string; public_id: string }> {
    this.validateVideo(file);

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: "rive-banners",
          resource_type: "video",
          transformation: [{ audio_codec: "none", quality: "auto" }],
        },
        (error, result) => {
          if (error || !result) {
            reject(new BadRequestException("Failed to upload video to Cloudinary."));
            return;
          }

          resolve({
            url: result.secure_url,
            public_id: result.public_id,
          });
        },
      );

      const bufferStream = streamifier.createReadStream(file.buffer);
      bufferStream.pipe(uploadStream);
    });
  }
}
