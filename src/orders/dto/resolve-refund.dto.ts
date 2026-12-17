import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength } from "class-validator";

/**
 * What an admin found in the Paymob dashboard for a refund whose outcome was unknown.
 * The service checks the rules again (note length, reference required / refused by outcome,
 * confirmVerified must be true) and answers with a machine-readable code.
 */
export class ResolveRefundDto {
  @ApiProperty({ enum: ["CONFIRMED", "FAILED"], description: "CONFIRMED = the money went back; FAILED = it did not" })
  @IsIn(["CONFIRMED", "FAILED"])
  outcome!: "CONFIRMED" | "FAILED";

  @ApiProperty({ minLength: 5, maxLength: 500, description: "What was checked in Paymob and why this decision" })
  @IsString()
  @MaxLength(500)
  note!: string;

  @ApiPropertyOptional({
    maxLength: 64,
    description: "Paymob refund transaction id. Required for CONFIRMED; must be empty for FAILED",
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]*$/, { message: "paymobReference may contain only letters, digits, _ and -" })
  paymobReference?: string;

  @ApiProperty({ description: "The admin checked this refund in the Paymob dashboard (must be true)" })
  @IsBoolean()
  confirmVerified!: boolean;
}
