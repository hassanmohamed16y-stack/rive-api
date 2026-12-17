import { classifyRefundReconciliation as c } from "./refund-reconcile";

/** F2 / NEW-5: the decision table. UNCONFIRMED against the real provider (the mock follows the documented transaction fields). */
describe("F2 NEW-5 refund reconciliation decision table", () => {
  const base = { paidCents: 10000, paymobIsRefunded: true };

  it("no refund on either side", () => {
    expect(
      c({ paidCents: 10000, paymobIsRefunded: false, paymobRefundedCents: 0, recordedConfirmedCents: 0 }),
    ).toMatchObject({
      verdict: "no_refund",
      needsReview: false,
      expectedPaymentStatus: "PAID",
    });
  });
  it("a partial refund recorded here and at Paymob is consistent and the order stays PAID", () => {
    expect(c({ ...base, paymobRefundedCents: 3000, recordedConfirmedCents: 3000 })).toMatchObject({
      verdict: "consistent",
      needsReview: false,
      expectedPaymentStatus: "PAID",
      gapCents: 0,
    });
  });
  it("a partial refund then the rest: consistent and now REFUNDED", () => {
    expect(c({ ...base, paymobRefundedCents: 10000, recordedConfirmedCents: 10000 })).toMatchObject({
      verdict: "consistent",
      expectedPaymentStatus: "REFUNDED",
    });
  });
  it("Paymob refunded more than we recorded (for example done in the Paymob dashboard): reported, never auto-recorded", () => {
    const r = c({ ...base, paymobRefundedCents: 5000, recordedConfirmedCents: 3000 });
    expect(r).toMatchObject({
      verdict: "paymob_refunded_more",
      needsReview: true,
      gapCents: 2000,
      expectedPaymentStatus: "PAID",
    });
    expect(r.details).toContain("2000");
  });
  it("we recorded more than Paymob refunded (a confirmation that Paymob never made)", () => {
    expect(c({ ...base, paymobRefundedCents: 3000, recordedConfirmedCents: 5000 })).toMatchObject({
      verdict: "recorded_more_than_paymob",
      needsReview: true,
      gapCents: -2000,
    });
    expect(
      c({ paidCents: 10000, paymobIsRefunded: false, paymobRefundedCents: 0, recordedConfirmedCents: 4000 }),
    ).toMatchObject({
      verdict: "recorded_more_than_paymob",
      needsReview: true,
    });
  });
  it("Paymob says more was refunded than was paid: needs a person at once", () => {
    expect(c({ ...base, paymobRefundedCents: 10001, recordedConfirmedCents: 10000 })).toMatchObject({
      verdict: "over_refunded_at_paymob",
      needsReview: true,
    });
  });
  it("an unreadable refunded amount is never guessed", () => {
    for (const bad of [null, undefined, NaN, -5, 12.5, Infinity]) {
      expect(c({ ...base, paymobRefundedCents: bad as never, recordedConfirmedCents: 3000 })).toMatchObject({
        verdict: "unreadable",
        needsReview: true,
      });
    }
    expect(c({ paidCents: 0, paymobIsRefunded: true, paymobRefundedCents: 0, recordedConfirmedCents: 0 }).verdict).toBe(
      "unreadable",
    );
  });
  it("exhaustive grid: the verdict only depends on the amounts, and a difference is always flagged", () => {
    for (const paid of [10000, 25050]) {
      for (const paymob of [0, 1, paid / 2, paid - 1, paid]) {
        for (const rec of [0, 1, paid / 2, paid]) {
          const r = c({
            paidCents: paid,
            paymobIsRefunded: paymob > 0,
            paymobRefundedCents: paymob,
            recordedConfirmedCents: rec,
          });
          expect(r.needsReview).toBe(paymob !== rec);
          expect(r.gapCents).toBe(paymob - rec);
          expect(r.expectedPaymentStatus).toBe(paymob >= paid ? "REFUNDED" : "PAID");
        }
      }
    }
  });
});
