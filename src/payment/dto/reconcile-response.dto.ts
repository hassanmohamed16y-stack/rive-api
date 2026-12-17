import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

/** Documentation shapes for POST /payments/reconcile and POST /internal/reconcile-paymob (what PaymobService.reconcilePayments returns). */

export class ReconcileMismatchDto {
  @ApiProperty() orderId!: string;
  @ApiProperty() orderNumber!: string;
  @ApiProperty() dbStatus!: string;
  @ApiProperty() dbPaymentStatus!: string;
  @ApiProperty() paymobStatus!: string;
  @ApiPropertyOptional() paymobTransactionId?: string;
  @ApiProperty() details!: string;
}

export class ReconcileScanDto {
  @ApiProperty({ description: "Pages of candidates read in this run (one page = 200 candidates)." }) pages!: number;
  @ApiProperty({ description: "Candidates read in this run." }) scanned!: number;
  @ApiProperty({
    description:
      "true when candidates remain after this run (the scan stopped at its per-run limit). The result is then NOT complete.",
  })
  hasMore!: boolean;
  @ApiProperty({
    nullable: true,
    type: String,
    description: "Opaque cursor to pass as ?cursor= to continue exactly here; null when the scan finished.",
  })
  nextCursor!: string | null;
  @ApiProperty({
    description:
      "true when this run continued from where the previous scan of the same look-back window stopped (no cursor was given).",
  })
  resumed!: boolean;
  @ApiProperty({
    nullable: true,
    enum: ["page_limit", "time_budget", "rate_limited"],
    type: String,
    description:
      "Why the run stopped before the end of the scan (null when it finished). The checkpoint only covers fully checked batches.",
  })
  stoppedReason!: string | null;
}

export class RefundRecoveryDto {
  @ApiProperty({ description: "Stale PENDING refunds moved to FAILED (they were never sent to Paymob)." })
  released!: number;
  @ApiProperty({
    description:
      "Stale PROCESSING refunds moved to UNKNOWN (no answer was recorded); they need a person to check Paymob.",
  })
  markedUnknown!: number;
  @ApiProperty({
    description: "Refunds that could not be moved in this run (they stay as they were and are tried again next run).",
  })
  failed!: number;
  @ApiProperty({ description: "true when stale refunds remain after this run's bounded batches." }) hasMore!: boolean;
}

export class UnconfirmedRefundDto {
  @ApiProperty() orderId!: string;
  @ApiProperty() orderNumber!: string;
  @ApiProperty({ description: "Journal name of the last entry (claimed / unconfirmed)." }) lastEntry!: string;
  @ApiProperty({ type: String, format: "date-time" }) at!: string;
  @ApiPropertyOptional() refundId?: string;
  @ApiPropertyOptional({ enum: ["PENDING", "PROCESSING", "CONFIRMED", "FAILED", "UNKNOWN"] }) status?: string;
}

export class ReconcilePhasesDto {
  @ApiProperty({ enum: ["ok", "failed", "not_configured"] }) paymob!: string;
  @ApiProperty({ enum: ["ok", "failed"] }) refundRecovery!: string;
}

export class ReconcileResponseDto {
  @ApiProperty() checkedCount!: number;
  @ApiProperty() repairedCount!: number;
  @ApiProperty() manualReviewCount!: number;
  @ApiProperty() mismatchesCount!: number;
  @ApiProperty({
    description: "Orders with a Paymob intention but no transaction (checked for the audit trail, never fetched).",
  })
  unlinkedIntentions!: number;
  @ApiProperty() failedChecks!: number;
  @ApiProperty({
    description:
      "Orders whose stored Paymob transaction id is not safe to use in a URL; they were not fetched and need a person. Makes the result not complete.",
  })
  invalidRecords!: number;
  @ApiProperty({
    description:
      'Orders Paymob answered "not found" / refused the reference for: a case for a person (manual review), never counted as a network failure.',
  })
  providerRejected!: number;
  @ApiProperty({
    description:
      "Lookups that could not be completed (timeout, 5xx, network, unreadable answer, rate limit). They are NOT verified: the result is not complete, and they are looked at again in the next scan cycle.",
  })
  deferredChecks!: number;
  @ApiProperty({ type: [ReconcileMismatchDto] }) mismatches!: ReconcileMismatchDto[];
  @ApiProperty({ type: ReconcileScanDto }) scan!: ReconcileScanDto;
  @ApiProperty({
    type: RefundRecoveryDto,
    nullable: true,
    description: "null when the recovery itself failed (never an empty result).",
  })
  refundRecovery!: RefundRecoveryDto | null;
  @ApiProperty({
    type: [UnconfirmedRefundDto],
    nullable: true,
    description: 'null when the list could not be read (never "none").',
  })
  unconfirmedRefunds!: UnconfirmedRefundDto[] | null;
  @ApiProperty({ type: ReconcilePhasesDto }) phases!: ReconcilePhasesDto;
  @ApiProperty({
    description:
      "true only when both phases succeeded AND nothing is unverified: scan.hasMore false, deferredChecks 0, invalidRecords 0, refundRecovery.hasMore false and failed 0.",
  })
  complete!: boolean;
}

/** Body of a 502 / 503 answer of the reconcile routes: the standard error plus what the refund recovery did on its own. */
export class ReconcilePartialErrorDto {
  @ApiProperty() statusCode!: number;
  @ApiProperty() message!: string;
  @ApiPropertyOptional({ type: ReconcilePhasesDto }) phases?: ReconcilePhasesDto;
  @ApiPropertyOptional() complete?: boolean;
  @ApiPropertyOptional({ type: RefundRecoveryDto, nullable: true }) refundRecovery?: RefundRecoveryDto | null;
  @ApiPropertyOptional({ type: [UnconfirmedRefundDto], nullable: true }) unconfirmedRefunds?:
    UnconfirmedRefundDto[] | null;
}
