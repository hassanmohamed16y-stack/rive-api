import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, Matches, MaxLength } from "class-validator";

/** P2b-S1-002: optionally the Paymob transaction id staff found in the Paymob dashboard. */
export class SettleCardPaymentDto {
  @ApiPropertyOptional({
    maxLength: 32,
    description: "Paymob transaction id. Left out: Paymob is asked for the transaction of this order.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(/^[0-9]+$/, { message: "paymobTransactionId must contain digits only" })
  paymobTransactionId?: string;
}
