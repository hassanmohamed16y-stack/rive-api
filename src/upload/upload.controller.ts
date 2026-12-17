import { createHash } from "node:crypto";
import { Controller, Post, Req, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuditLogService } from "../audit-log/audit-log.service";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { AuthenticatedRequest } from "../common/types/authenticated-request";
import { detectImageMime } from "./image-signature";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, UploadService } from "./upload.service";
import { UploadedImageFile } from "./uploaded-image-file.type";

@ApiTags("upload")
@Controller("api/v1")
export class UploadController {
  constructor(
    private readonly uploadService: UploadService,
    private readonly auditLogService: AuditLogService,
  ) {}

  /**
   * Who uploaded what: the actor, the kind, the detected type, the size and the SHA-256 of the bytes. Never the content, and not the
   * original file name (it can carry personal data). Runs after the upload succeeded; a failed audit write never fails the upload.
   */
  private async auditUpload(
    kind: "image" | "video",
    file: UploadedImageFile,
    result: { public_id?: string } | undefined,
    req: AuthenticatedRequest,
  ) {
    const buffer = file?.buffer;
    await this.auditLogService.record({
      userId: req.user?.id,
      action: "media.upload",
      entityType: "Media",
      entityId: result?.public_id ?? "unknown",
      changes: {
        kind,
        detectedType: kind === "image" ? (detectImageMime(buffer) ?? null) : (file?.mimetype ?? null),
        sizeBytes: buffer ? buffer.length : (file?.size ?? null),
        sha256: buffer ? createHash("sha256").update(buffer).digest("hex") : null,
      },
    });
  }

  @Post("upload/image")
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles("ADMIN")
  @RequirePermission("media.upload")
  @ApiBearerAuth()
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_IMAGE_BYTES } }))
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "Upload an image to Cloudinary (ADMIN only)" })
  @ApiResponse({ status: 201, description: "Image uploaded successfully." })
  @ApiResponse({
    status: 400,
    description: "Invalid file type or file too large.",
  })
  @ApiResponse({ status: 401, description: "Unauthorized." })
  @ApiResponse({ status: 403, description: "Forbidden. ADMIN role required." })
  @ApiBody({
    schema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          format: "binary",
        },
      },
    },
  })
  async uploadImage(@UploadedFile() file: UploadedImageFile, @Req() req: AuthenticatedRequest) {
    const result = await this.uploadService.uploadImage(file);
    await this.auditUpload("image", file, result, req);
    return result;
  }

  @Post("upload/video")
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @Roles("ADMIN")
  @RequirePermission("media.upload")
  @ApiBearerAuth()
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_VIDEO_BYTES } }))
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "Upload a short hero video (MP4/WEBM, up to 4MB) to Cloudinary (ADMIN only)" })
  @ApiResponse({ status: 201, description: "Video uploaded successfully." })
  @ApiResponse({ status: 400, description: "Invalid file type or file too large." })
  @ApiResponse({ status: 401, description: "Unauthorized." })
  @ApiResponse({ status: 403, description: "Forbidden. ADMIN role required." })
  @ApiBody({
    schema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          format: "binary",
        },
      },
    },
  })
  async uploadVideo(@UploadedFile() file: UploadedImageFile, @Req() req: AuthenticatedRequest) {
    const result = await this.uploadService.uploadVideo(file);
    await this.auditUpload("video", file, result, req);
    return result;
  }
}
