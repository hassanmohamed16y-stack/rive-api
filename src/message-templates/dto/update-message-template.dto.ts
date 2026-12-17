import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsBoolean, IsOptional, IsString, Matches, MaxLength } from "class-validator";

export class UpdateMessageTemplateDto {
  @ApiPropertyOptional({ description: "Subject line (primarily for email templates)" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  subject?: string;

  @ApiPropertyOptional({ description: "Arabic body template with placeholders" })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @Matches(/\S/, { message: "bodyAr must not be empty" })
  bodyAr?: string;

  @ApiPropertyOptional({ description: "English body template with placeholders" })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @Matches(/\S/, { message: "bodyEn must not be empty" })
  bodyEn?: string;

  @ApiPropertyOptional({ description: "Whether the message template is active" })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
