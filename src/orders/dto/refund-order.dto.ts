import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsNumber, IsOptional, IsPositive } from "class-validator";

export class RefundOrderDto {
  @ApiPropertyOptional({
    example: 120.0,
    description:
      "Optional. Only the full order amount is accepted (partial refunds are rejected with code REFUND_PARTIAL_NOT_SUPPORTED); leave it out to refund the full amount.",
  })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  amount?: number;
}
