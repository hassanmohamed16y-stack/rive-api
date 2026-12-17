import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

export class TwoFactorEnableDto {
  @ApiProperty({
    description: "6-digit TOTP code from authenticator app",
    example: "123456",
  })
  @IsString()
  @MaxLength(64)
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ description: "Current account password (P2b-S2-10)", example: "Password123!" })
  @IsString()
  @MaxLength(128)
  @IsNotEmpty()
  password!: string;
}
