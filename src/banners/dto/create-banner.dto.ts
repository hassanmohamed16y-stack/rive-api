import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_SORT_ORDER } from "../../common/dto/limits";
import { Transform, Type } from "class-transformer";
import {
  IsBoolean,
  IsDate,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Min,
  ValidateIf,
  MaxLength,
  Max,
} from "class-validator";

/** "" or null clears the field; anything else must be an https URL. */
const emptyToNull = ({ value }: { value: unknown }) => (value === "" || value === null ? null : value);

export class CreateBannerDto {
  @ApiProperty({
    description: "Banner title in Arabic",
    example: "تخفيضات الصيف الكبرى",
  })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  titleAr!: string;

  @ApiPropertyOptional({
    description: "Banner subtitle in Arabic",
    example: "خصم يصل إلى 50% على تشكيلة الصيف",
  })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  subtitleAr?: string;

  @ApiPropertyOptional({
    description: "Image Cloudinary URL (optional if image file is uploaded)",
    example: "https://res.cloudinary.com/demo/image/upload/v12345/banner.jpg",
  })
  @IsString()
  @MaxLength(2048)
  // P2b-S3-011: only an https URL (no javascript:/data:/http:); "" still means "no image".
  @ValidateIf((_, value) => value !== "" && value !== null && value !== undefined)
  @IsUrl({ protocols: ["https"], require_protocol: true })
  @IsOptional()
  imageUrl?: string;

  @ApiPropertyOptional({
    description: "Looping landscape hero video URL (desktop). Send an empty string to remove it.",
    example: "https://res.cloudinary.com/demo/video/upload/v12345/hero.mp4",
  })
  @Transform(emptyToNull)
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUrl({ protocols: ["https"], require_protocol: true })
  @IsOptional()
  videoUrl?: string | null;

  @ApiPropertyOptional({
    description: "Looping portrait (9:16) hero video URL for phones. Send an empty string to remove it.",
    example: "https://res.cloudinary.com/demo/video/upload/v12345/hero-mobile.mp4",
  })
  @Transform(emptyToNull)
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUrl({ protocols: ["https"], require_protocol: true })
  @IsOptional()
  mobileVideoUrl?: string | null;

  @ApiPropertyOptional({
    description: "Redirect link URL (e.g. link to a category or promo)",
    example: "/categories/summer-collection",
  })
  @IsString()
  @MaxLength(2048)
  @IsOptional()
  // Shown as the hero button's link on the storefront: an http(s) address or a path on the store ("/shop"), never javascript: / data: / "//host".
  @Matches(/^(https?:\/\/\S+|\/(?!\/)\S*)?$/, { message: "linkUrl must be an http(s) URL or a path starting with /" })
  linkUrl?: string;

  @ApiProperty({
    description: "Start date and time for promotional banner",
    example: "2025-06-01T00:00:00.000Z",
  })
  @Type(() => Date)
  @IsDate()
  startsAt!: Date;

  @ApiProperty({
    description: "End date and time for promotional banner",
    example: "2025-06-30T23:59:59.000Z",
  })
  @Type(() => Date)
  @IsDate()
  endsAt!: Date;

  @ApiPropertyOptional({
    description: "Scheduled publish date and time for content scheduling",
    example: "2025-06-01T00:00:00.000Z",
  })
  @Type(() => Date)
  @IsDate()
  @IsOptional()
  publishAt?: Date;

  @ApiPropertyOptional({
    description: "Scheduled unpublish date and time for content scheduling",
    example: "2025-06-30T23:59:59.000Z",
  })
  @Type(() => Date)
  @IsDate()
  @IsOptional()
  unpublishAt?: Date;

  @ApiPropertyOptional({
    description: "Display sort order index (ascending)",
    example: 0,
    default: 0,
  })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SORT_ORDER)
  @IsOptional()
  sortOrder?: number;

  @ApiPropertyOptional({
    description: "Whether the banner is active",
    example: true,
    default: true,
  })
  @Transform(({ value }) => {
    if (value === "true" || value === true) return true;
    if (value === "false" || value === false) return false;
    return value;
  })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}
