import { ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_MONEY } from "../../common/dto/limits";
import {
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  Matches,
  IsUrl,
  ValidateIf,
  Max,
} from "class-validator";
import { Type } from "class-transformer";

export class UpdateSiteSettingsDto {
  @ApiPropertyOptional({ example: "RIVÉ Store" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  storeName?: string;

  @ApiPropertyOptional({ example: "https://example.com/logo.png" })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  logoUrl?: string;

  @ApiPropertyOptional({
    description: "Image beside the RIVÉ philosophy story on the home page. Empty string removes it.",
    example: "https://res.cloudinary.com/demo/image/upload/v12345/fabric.jpg",
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  brandStoryImageUrl?: string;

  @ApiPropertyOptional({ example: "+201000000000" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  phone?: string;

  @ApiPropertyOptional({ example: "contact@rive.com" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  email?: string;

  @ApiPropertyOptional({ example: "Cairo, Egypt" })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional({ example: "https://facebook.com/rive" })
  @IsOptional()
  @ValidateIf((_, value) => value !== "")
  @IsUrl(
    { require_protocol: true, protocols: ["http", "https"] },
    { message: "facebookUrl must be a valid http or https URL" },
  )
  @IsString()
  @MaxLength(2048)
  facebookUrl?: string;

  @ApiPropertyOptional({ example: "https://instagram.com/rive" })
  @IsOptional()
  @ValidateIf((_, value) => value !== "")
  @IsUrl(
    { require_protocol: true, protocols: ["http", "https"] },
    { message: "instagramUrl must be a valid http or https URL" },
  )
  @IsString()
  @MaxLength(2048)
  instagramUrl?: string;

  @ApiPropertyOptional({ example: "+201000000000" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  whatsappNumber?: string;

  @ApiPropertyOptional({ example: "https://tiktok.com/@rive" })
  @IsOptional()
  @ValidateIf((_, value) => value !== "")
  @IsUrl(
    { require_protocol: true, protocols: ["http", "https"] },
    { message: "tiktokUrl must be a valid http or https URL" },
  )
  @IsString()
  @MaxLength(2048)
  tiktokUrl?: string;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  isMaintenanceMode?: boolean;

  @ApiPropertyOptional({ example: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  minimumOrderAmount?: number;

  @ApiPropertyOptional({ example: 500.0, nullable: true })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  freeShippingThreshold?: number | null;

  @ApiPropertyOptional({ example: "كل يوم من 10 صباحًا لـ 10 مساءً" })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  businessHours?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  codEnabled?: boolean;

  @ApiPropertyOptional({ example: 25.0 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  codFee?: number;

  @ApiPropertyOptional({ example: 5000.0, nullable: true })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  codMaxAmount?: number | null;

  @ApiPropertyOptional({ example: false, description: "Show card payment (Paymob) at checkout" })
  @IsOptional()
  @IsBoolean()
  cardPaymentEnabled?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  instapayEnabled?: boolean;

  @ApiPropertyOptional({ example: "rive@instapay", description: "InstaPay address or phone shown to customers" })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  instapayAddress?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  vodafoneCashEnabled?: boolean;

  @ApiPropertyOptional({ example: "01012345678", description: "Wallet number customers send to" })
  @IsOptional()
  @IsString()
  @Matches(/^(01[0125]\d{8})?$/, { message: "Vodafone Cash number must be an Egyptian mobile number like 01012345678" })
  vodafoneCashNumber?: string;

  @ApiPropertyOptional({
    example: "1234567890123456",
    description: "Meta Pixel ID (digits only); empty turns the pixel off",
  })
  @IsOptional()
  @IsString()
  @Matches(/^(\d{10,20})?$/, { message: "Meta Pixel ID is the number from Events Manager (10 to 20 digits)" })
  metaPixelId?: string;
}
