import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_MONEY, MAX_SORT_ORDER } from "../../common/dto/limits";
import { IsBoolean, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Min, MaxLength, Max } from "class-validator";

export class CreateShippingZoneDto {
  @ApiProperty({
    description: "City label for the shipping zone (e.g. القاهرة, الإسكندرية, غير محدد)",
    example: "القاهرة",
  })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  cityLabel!: string;

  @ApiProperty({
    description: "Shipping fee price in EGP",
    example: 50.0,
  })
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  price!: number;

  @ApiPropertyOptional({
    description: "Estimated delivery time in days",
    example: 2,
  })
  @IsInt()
  @Min(0)
  @IsOptional()
  estimatedDays?: number;

  @ApiPropertyOptional({
    description: "Whether the shipping zone is active for selection",
    example: true,
    default: true,
  })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiPropertyOptional({
    description: "Sort order index",
    example: 0,
    default: 0,
  })
  @IsInt()
  @Min(0)
  @Max(MAX_SORT_ORDER)
  @IsOptional()
  sortOrder?: number;
}
