import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from "class-validator";

export const MANUAL_ORDER_CHANNELS = [
  "WHATSAPP",
  "INSTAGRAM",
  "FACEBOOK",
  "TIKTOK",
  "PHONE",
  "STORE",
  "OTHER",
] as const;

class ManualOrderItemDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @Length(10, 128)
  productVariantId!: string;

  @ApiProperty({ minimum: 1, maximum: 50 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity!: number;
}

/** Order entered by staff for a sale made outside the website (WhatsApp, Instagram, shop...). */
export class CreateManualOrderDto {
  @ApiProperty({ enum: MANUAL_ORDER_CHANNELS })
  @IsIn(MANUAL_ORDER_CHANNELS)
  channel!: (typeof MANUAL_ORDER_CHANNELS)[number];

  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString()
  @Length(2, 120)
  customerName!: string;

  @ApiProperty({ maxLength: 30 })
  @IsString()
  @IsNotEmpty()
  @Length(1, 30)
  shippingPhone!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  customerEmail?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 255)
  shippingAddress?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 100)
  shippingCity?: string;

  @ApiPropertyOptional({ description: "Shipping fee in EGP, set by staff (default 0)" })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  shippingFee?: number;

  @ApiPropertyOptional({ description: "Discount amount in EGP (default 0)" })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  discount?: number;

  @ApiPropertyOptional({ description: "True when the money was already received" })
  @IsOptional()
  @IsBoolean()
  paid?: boolean;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Length(0, 500)
  notes?: string;

  @ApiProperty({ type: [ManualOrderItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ManualOrderItemDto)
  items!: ManualOrderItemDto[];
}
