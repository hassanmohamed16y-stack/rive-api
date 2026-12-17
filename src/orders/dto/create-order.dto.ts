import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { PaymentMethod } from "../../generated/prisma/client";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
} from "class-validator";

class OrderItemDto {
  @ApiProperty({ example: "cm3r5xj4g0000s7d7f1q2n9v" })
  @IsString()
  @IsNotEmpty()
  @Length(10, 128)
  productVariantId!: string;

  @ApiProperty({ example: 1, minimum: 1, maximum: 50 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity!: number;
}

export class CreateOrderDto {
  @ApiProperty({ example: "Aisha Rahman", minLength: 2, maxLength: 120 })
  @IsString()
  @IsNotEmpty()
  @Length(2, 120)
  customerName!: string;

  @ApiPropertyOptional({ example: "aisha@example.com", maxLength: 254 })
  @IsOptional()
  @IsEmail()
  @IsString()
  @Length(3, 254)
  customerEmail?: string;

  /** Required for every payment method (all products are physical); enforced in OrdersService before stock is reserved (RIV-REV-076). */
  @ApiPropertyOptional({
    example: "123 Nile Street",
    maxLength: 255,
    description: "Required for every payment method (RIV-REV-076).",
  })
  @IsOptional()
  @IsString()
  @Length(1, 255)
  shippingAddress?: string;

  @ApiPropertyOptional({ example: "Cairo", maxLength: 100 })
  @IsOptional()
  @IsString()
  @Length(1, 100)
  shippingCity?: string;

  @ApiPropertyOptional({ example: "Egypt", maxLength: 100 })
  @IsOptional()
  @IsString()
  @Length(1, 100)
  shippingCountry?: string;

  @ApiProperty({ example: "+201000000000", maxLength: 30 })
  @IsString()
  @IsNotEmpty()
  @Length(1, 30)
  shippingPhone!: string;

  @ApiPropertyOptional({ example: "11511", maxLength: 20 })
  @IsOptional()
  @IsString()
  @Length(1, 20)
  shippingZipCode?: string;

  @ApiPropertyOptional({ example: "Gift wrap requested", maxLength: 500 })
  @IsOptional()
  @IsString()
  @Length(0, 500)
  notes?: string;

  // Marketing consent: only true when the customer ticked the box (unchecked by default).
  @ApiPropertyOptional({ example: false, default: false })
  @IsOptional()
  @IsBoolean()
  marketingOptIn?: boolean;

  // Ads-measurement consent (Meta Conversions API): a separate box, unchecked by default. Only an explicit true counts.
  @ApiPropertyOptional({ example: false, default: false })
  @IsOptional()
  @IsBoolean()
  adsConsent?: boolean;

  // Ad attribution (UTM) captured by the store on landing. Used by the AI
  // agent for cost-per-order reports (P4-01). Free text, trimmed and capped.
  @ApiPropertyOptional({ example: "facebook", maxLength: 100 })
  @IsOptional()
  @IsString()
  @Length(0, 100)
  utmSource?: string;

  @ApiPropertyOptional({ example: "paid_social", maxLength: 100 })
  @IsOptional()
  @IsString()
  @Length(0, 100)
  utmMedium?: string;

  @ApiPropertyOptional({ example: "winter_robes", maxLength: 150 })
  @IsOptional()
  @IsString()
  @Length(0, 150)
  utmCampaign?: string;

  @ApiPropertyOptional({ example: "video_a", maxLength: 150 })
  @IsOptional()
  @IsString()
  @Length(0, 150)
  utmContent?: string;

  @ApiPropertyOptional({ example: "idemp_1234567890", minLength: 16, maxLength: 255 })
  @IsOptional()
  @IsString()
  @Length(16, 255)
  @Matches(/^[A-Za-z0-9_-]+$/)
  idempotencyKey?: string;

  @ApiPropertyOptional({ example: "SUMMER20", maxLength: 50 })
  @IsOptional()
  @IsString()
  @Length(1, 50)
  couponCode?: string;

  @ApiPropertyOptional({ enum: PaymentMethod, example: PaymentMethod.ONLINE })
  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @ApiProperty({ type: [OrderItemDto], maxItems: 50 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];
}
