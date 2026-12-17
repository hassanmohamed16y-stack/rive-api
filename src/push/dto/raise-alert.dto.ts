import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsOptional, IsString, MaxLength } from "class-validator";

export class RaiseAlertDto {
  @ApiProperty({ enum: ["RED", "YELLOW", "GREEN", "SALE", "DRAFT"] })
  @IsIn(["RED", "YELLOW", "GREEN", "SALE", "DRAFT"])
  level!: string;

  @ApiProperty({ example: "SITE_DOWN" })
  @IsString()
  @MaxLength(80)
  code!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  detail?: string;

  @ApiPropertyOptional({ description: "Same key = same notification (sent once)" })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  dedupe_key?: string;
}
