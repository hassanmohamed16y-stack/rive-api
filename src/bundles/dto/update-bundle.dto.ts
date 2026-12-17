import { ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_MONEY } from "../../common/dto/limits";
import { Type } from "class-transformer";
import { ArrayMinSize, IsArray, IsBoolean, IsNumber, IsOptional, IsString, Min, MaxLength, Max } from "class-validator";

export class UpdateBundleDto {
  @ApiPropertyOptional({ example: "Luxury Lingerie Set Bundle" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @ApiPropertyOptional({ example: ["prod_1", "prod_2"], type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  @MaxLength(128, { each: true })
  productIds?: string[];

  @ApiPropertyOptional({ example: 450 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_MONEY)
  bundlePrice?: number;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
