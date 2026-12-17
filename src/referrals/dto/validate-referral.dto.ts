import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

export class ValidateReferralDto {
  @ApiProperty({ example: "REF-AISH12" })
  @IsString()
  @MaxLength(64)
  @IsNotEmpty()
  code!: string;
}
