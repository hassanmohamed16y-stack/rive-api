import { ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_SORT_ORDER } from "../../common/dto/limits";
import { IsBoolean, IsInt, IsOptional, IsString, Min, MaxLength, Max } from "class-validator";

export class UpdateListItemDto {
  @ApiPropertyOptional({
    description: "Unique key within the ListType",
    example: "winter_clothing",
  })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  key?: string;

  @ApiPropertyOptional({
    description: "Arabic label for the list item",
    example: "ملابس شتوية",
  })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  labelAr?: string;

  @ApiPropertyOptional({
    description: "English label for the list item",
    example: "Winter Clothing",
  })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  labelEn?: string;

  @ApiPropertyOptional({
    description: "Sort order index",
    example: 0,
  })
  @IsInt()
  @Min(0)
  @Max(MAX_SORT_ORDER)
  @IsOptional()
  sortOrder?: number;

  @ApiPropertyOptional({
    description: "Active status flag",
    example: true,
  })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}
