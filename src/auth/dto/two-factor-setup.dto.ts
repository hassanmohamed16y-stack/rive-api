import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

/** P2b-S2-10: starting 2FA enrolment re-checks the current password (a stolen session alone cannot enrol an authenticator). */
export class TwoFactorSetupDto {
  @ApiProperty({ description: "Current account password", example: "Password123!" })
  @IsString()
  @MaxLength(128)
  @IsNotEmpty()
  password!: string;
}
