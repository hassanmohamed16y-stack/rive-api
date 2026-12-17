import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

/** P2-E-002: one cart line. Every field is small and typed, so a cart can never carry arbitrary nested JSON. */
export class CartItemDto {
  @ApiProperty({ example: "var_1" })
  @IsString()
  @MaxLength(64)
  variantId!: string;

  @ApiPropertyOptional({ example: "prod_1" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  productId?: string;

  @ApiPropertyOptional({ example: "Silk Gown" })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ example: "Silk Gown" })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  productName?: string;

  @ApiPropertyOptional({ example: "M" })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  size?: string;

  @ApiProperty({ example: 2, minimum: 1, maximum: 50 })
  @IsInt()
  @Min(1)
  @Max(50)
  quantity!: number;

  @ApiPropertyOptional({ example: 150, minimum: 0 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  price?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  image?: string;
}

export class SyncCartDto {
  @ApiPropertyOptional({ example: "cm3r5xj4g0000s7d7f1q2n9v" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  sessionId?: string;

  @ApiProperty({ type: [CartItemDto], example: [{ variantId: "var_1", quantity: 2, price: 150 }] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CartItemDto)
  items!: CartItemDto[];
}
