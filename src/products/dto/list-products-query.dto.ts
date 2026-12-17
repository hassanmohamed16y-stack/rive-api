import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsBooleanString, IsIn, IsNumberString, IsOptional, IsString, MaxLength, ValidateIf } from "class-validator";
import { PRODUCT_SORT_FIELDS, ProductSortField, SORT_ORDERS, SortOrder } from "../product-sort";
import { PaginationDto } from "../../common/dto/pagination.dto";

export class ListProductsQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: "Category slug to filter by",
    maxLength: 160,
  })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  category?: string;

  @ApiPropertyOptional({
    description: "Collection slug to filter by",
    maxLength: 160,
  })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  collection?: string;

  @ApiPropertyOptional({
    description: "Maximum price filter (e.g. 200 for Under 200 EGP)",
  })
  @IsOptional()
  @IsNumberString()
  maxPrice?: string;

  @ApiPropertyOptional({
    description: "Minimum price filter",
  })
  @IsOptional()
  @IsNumberString()
  minPrice?: string;

  @ApiPropertyOptional({
    description: "Filter by discounted items (offers)",
    type: Boolean,
  })
  @IsOptional()
  @Transform(({ value }) => value)
  @IsBooleanString()
  hasDiscount?: string;

  @ApiPropertyOptional({
    description: "Only products with at least one available variant in stock (applied before pagination)",
    type: Boolean,
  })
  @IsOptional()
  @Transform(({ value }) => value)
  @IsBooleanString()
  inStockOnly?: string;

  @ApiPropertyOptional({
    description: "Filter by featured flag",
    type: Boolean,
  })
  @IsOptional()
  @Transform(({ value }) => value)
  @IsBooleanString()
  isFeatured?: string;

  @ApiPropertyOptional({
    description: "Free-text search across name/description",
    maxLength: 200,
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({
    description: "Sort the list by this field (default: the shop's own order). Required when sortOrder is given.",
    enum: PRODUCT_SORT_FIELDS,
  })
  @ValidateIf((o: ListProductsQueryDto) => o.sortBy !== undefined || o.sortOrder !== undefined)
  @IsIn(PRODUCT_SORT_FIELDS as unknown as string[])
  sortBy?: ProductSortField;

  @ApiPropertyOptional({
    description: "Sort direction (default asc)",
    enum: SORT_ORDERS,
  })
  @IsOptional()
  @IsIn(SORT_ORDERS as unknown as string[])
  sortOrder?: SortOrder;
}
