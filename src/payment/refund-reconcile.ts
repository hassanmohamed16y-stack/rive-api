/**
 * F2 / NEW-5: what a Paymob transaction says about refunds versus what this system recorded, as a pure decision table (no database,
 * no network). UNCONFIRMED against the real provider: `refunded_amount_cents` is the documented field of a transaction, the real sandbox
 * must show that it behaves as assumed here (see docs/DAY_ONE_SERVER_CHECKLIST.md).
 *
 * Money is never moved or recorded automatically from this decision: a difference is only REPORTED for a person (needs_review).
 */
export type RefundReconcileVerdict =
  | "consistent" // the refunds recorded here add up to what Paymob says
  | "no_refund" // neither side has a refund
  | "paymob_refunded_more" // Paymob refunded money this system does not know about
  | "recorded_more_than_paymob" // this system recorded more than Paymob refunded
  | "over_refunded_at_paymob" // Paymob says more was refunded than was paid: must never happen, needs a person at once
  | "unreadable"; // Paymob gave no usable amount: do not guess

export interface RefundReconcileInput {
  /** the transaction's amount_cents as Paymob reports it (what was paid) */
  paidCents: number;
  /** Paymob's is_refunded flag (true for partial refunds too) */
  paymobIsRefunded: boolean;
  /** Paymob's refunded_amount_cents, when present */
  paymobRefundedCents: number | null | undefined;
  /** sum of the CONFIRMED refunds of the order in this system */
  recordedConfirmedCents: number;
}

export interface RefundReconcileResult {
  verdict: RefundReconcileVerdict;
  needsReview: boolean;
  /** Paymob minus recorded (positive = money refunded that we did not record) */
  gapCents: number;
  /** the payment status the order SHOULD have given the refunds Paymob reports: REFUNDED only for a full refund, otherwise PAID */
  expectedPaymentStatus: "PAID" | "REFUNDED";
  details: string;
}

const isMoney = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

export function classifyRefundReconciliation(i: RefundReconcileInput): RefundReconcileResult {
  const recorded = i.recordedConfirmedCents;
  if (!i.paymobIsRefunded && (i.paymobRefundedCents ?? 0) === 0) {
    return {
      verdict: recorded === 0 ? "no_refund" : "recorded_more_than_paymob",
      needsReview: recorded !== 0,
      gapCents: 0 - recorded,
      expectedPaymentStatus: "PAID",
      details:
        recorded === 0
          ? "No refund on either side"
          : `This system recorded ${recorded} piasters refunded but Paymob shows none`,
    };
  }
  const refunded = i.paymobRefundedCents;
  if (!isMoney(refunded) || !isMoney(i.paidCents) || i.paidCents <= 0) {
    return {
      verdict: "unreadable",
      needsReview: true,
      gapCents: 0,
      expectedPaymentStatus: "PAID",
      details: "Paymob says the transaction was refunded but gave no usable refunded amount; not guessing",
    };
  }
  if (refunded > i.paidCents) {
    return {
      verdict: "over_refunded_at_paymob",
      needsReview: true,
      gapCents: refunded - recorded,
      expectedPaymentStatus: "REFUNDED",
      details: `Paymob refunded ${refunded} piasters but only ${i.paidCents} were paid`,
    };
  }
  const expectedPaymentStatus = refunded >= i.paidCents ? "REFUNDED" : "PAID";
  const gap = refunded - recorded;
  if (gap === 0) {
    return {
      verdict: "consistent",
      needsReview: false,
      gapCents: 0,
      expectedPaymentStatus,
      details: "Refunds match Paymob",
    };
  }
  return gap > 0
    ? {
        verdict: "paymob_refunded_more",
        needsReview: true,
        gapCents: gap,
        expectedPaymentStatus,
        details: `Paymob refunded ${refunded} piasters, this system recorded ${recorded}: ${gap} piasters refunded outside the system`,
      }
    : {
        verdict: "recorded_more_than_paymob",
        needsReview: true,
        gapCents: gap,
        expectedPaymentStatus,
        details: `This system recorded ${recorded} piasters refunded but Paymob shows only ${refunded}`,
      };
}
