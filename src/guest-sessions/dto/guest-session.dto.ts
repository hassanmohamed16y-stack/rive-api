import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, Matches, MaxLength } from "class-validator";

export class AppendGuestEntryDto {
  @ApiProperty({ example: "RV-20261209-0001" })
  @IsString()
  @Matches(/^[A-Za-z0-9_.:-]{1,128}$/)
  orderNumber!: string;

  @ApiProperty({ description: "The guest access token of that order (verified before anything is stored)" })
  @IsString()
  @MaxLength(512)
  token!: string;
}

export class ClearGuestEntriesDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_.:-]{1,128}$/)
  orderNumber?: string;
}
