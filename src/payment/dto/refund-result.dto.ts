import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

/** Documentation shape of a successful refund request (PaymobService.refundTransaction). Only the FULL order amount can be refunded. */
export class RefundResultDto {
  @ApiProperty({ enum: [true] }) success!: true;
  @ApiProperty() orderId!: string;
  @ApiProperty() refundId!: string;
  @ApiProperty({
    enum: ["PENDING", "PROCESSING", "CONFIRMED", "FAILED", "UNKNOWN"],
    description:
      "Lifecycle: PENDING -> PROCESSING -> CONFIRMED | FAILED | UNKNOWN. A request that succeeds returns CONFIRMED (the order is REFUNDED only then). A repeated Idempotency-Key of a CONFIRMED refund returns the same result with replayed=true; of a FAILED / UNKNOWN one it is refused (REFUND_FAILED / REFUND_OUTCOME_UNKNOWN).",
  })
  status!: string;
  @ApiProperty({ description: "Amount refunded, in pounds. Always the full order amount." }) refundedAmount!: number;
  @ApiPropertyOptional({
    description: "Present when the same Idempotency-Key was already confirmed: nothing was sent to Paymob again.",
  })
  replayed?: boolean;
  @ApiPropertyOptional({ type: Object, description: "Paymob's own answer (admin only; absent on a replay)." })
  paymobResponse?: Record<string, unknown>;
}

export class ResolveRefundResultDto {
  @ApiProperty() refundId!: string;
  @ApiProperty() orderId!: string;
  @ApiProperty({ enum: ["CONFIRMED", "FAILED"] }) status!: string;
  @ApiProperty({ type: String, nullable: true, format: "date-time" }) resolvedAt!: string | null;
  @ApiPropertyOptional({
    description: "true when the same decision had already been recorded (nothing changed, no second event).",
  })
  replayed?: boolean;
}
