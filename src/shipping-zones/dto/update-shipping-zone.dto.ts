import { ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_MONEY, MAX_SORT_ORDER } from "../../common/dto/limits";
import { IsBoolean, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Min, MaxLength, Max } from "class-validator";

export class UpdateShippingZoneDto {
  @ApiPropertyOptional({
    description: "City label for the shipping zone",
    example: "القاهرة الكبرى",
  })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  @IsOptional()
  cityLabel?: string;

  @ApiPropertyOptional({
    description: "Shipping fee price in EGP",
    example: 60.0,
  })
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  @IsOptional()
  price?: number;

  @ApiPropertyOptional({
    description: "Estimated delivery time in days",
    example: 3,
  })
  @IsInt()
  @Min(0)
  @IsOptional()
  estimatedDays?: number;

  @ApiPropertyOptional({
    description: "Whether the shipping zone is active for selection",
    example: true,
  })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiPropertyOptional({
    description: "Sort order index",
    example: 1,
  })
  @IsInt()
  @Min(0)
  @Max(MAX_SORT_ORDER)
  @IsOptional()
  sortOrder?: number;
}
