import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_MONEY, MAX_STOCK } from "../../common/dto/limits";
import { Size } from "../../generated/prisma/client";
import { Type } from "class-transformer";
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  Max,
} from "class-validator";

export class CreateProductVariantDto {
  @ApiProperty({ example: "LUNA-SET-S-BEIGE", maxLength: 128 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128, { message: "SKU must be 128 characters or less" })
  sku!: string;

  @ApiPropertyOptional({ example: "#945958", default: "#945958" })
  @IsOptional()
  @IsString()
  @Matches(/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/)
  colorHex?: string;

  @ApiProperty({ enum: Size, example: Size.S })
  @IsEnum(Size)
  size!: Size;

  @ApiProperty({ example: 280 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_MONEY)
  price!: number;

  @ApiPropertyOptional({ example: 12, default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_STOCK)
  stock?: number;

  @ApiPropertyOptional({ example: true, default: true })
  @IsOptional()
  @IsBoolean()
  isAvailable?: boolean;
}
