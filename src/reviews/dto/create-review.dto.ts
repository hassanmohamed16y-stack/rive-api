import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, IsOptional, IsString, Max, Min, MaxLength } from "class-validator";

/** Limits of what a shopper may write (the service also cuts to these). */
export const REVIEW_AUTHOR_MAX = 80;
export const REVIEW_COMMENT_MAX = 2000;

export class CreateReviewDto {
  @ApiProperty({ example: 5, minimum: 1, maximum: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiPropertyOptional({ example: "Exquisite silk quality and perfect fit!" })
  @IsOptional()
  @IsString()
  @MaxLength(REVIEW_COMMENT_MAX)
  comment?: string;

  @ApiPropertyOptional({ example: "Aisha R." })
  @IsOptional()
  @IsString()
  @MaxLength(REVIEW_AUTHOR_MAX)
  authorName?: string;
}
