import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsBoolean, IsOptional, IsString, MaxLength } from "class-validator";

export class UpdateStaticPageDto {
  @ApiPropertyOptional({ description: "Page title in Arabic" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  titleAr?: string;

  @ApiPropertyOptional({ description: "Page title in English" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  titleEn?: string;

  @ApiPropertyOptional({ description: "Page content in Arabic" })
  @IsOptional()
  @IsString()
  @MaxLength(100000)
  contentAr?: string;

  @ApiPropertyOptional({ description: "Page content in English" })
  @IsOptional()
  @IsString()
  @MaxLength(100000)
  contentEn?: string;

  @ApiPropertyOptional({ description: "SEO Title (omit to keep, null or empty to clear)", nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  seoTitle?: string | null;

  @ApiPropertyOptional({ description: "SEO Description (omit to keep, null or empty to clear)", nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  seoDescription?: string | null;

  @ApiPropertyOptional({ description: "Whether the static page is published" })
  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;
}
