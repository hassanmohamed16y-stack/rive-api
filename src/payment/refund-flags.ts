/**
 * F2 (NEW-5 / NEW-6): two features that depend on how the REAL Paymob behaves are built against the contract-faithful mock and stay OFF
 * until the real sandbox has been checked (docs/DAY_ONE_SERVER_CHECKLIST.md, section "Paymob sandbox"). UNCONFIRMED against the real provider.
 */
const isTrue = (value: string | undefined): boolean => (value ?? "").trim().toLowerCase() === "true";

/** NEW-6: when a refund that was made for an approved return is CONFIRMED, the return moves APPROVED -> CLOSED by itself. */
export const returnAutoCloseOnRefundEnabled = (): boolean => isTrue(process.env.RETURN_AUTO_CLOSE_ON_REFUND);

/** NEW-5: the reconciliation compares the amount Paymob says was refunded with the confirmed refunds here, instead of treating any `is_refunded` as a full refund. */
export const partialRefundReconcileEnabled = (): boolean => isTrue(process.env.PAYMOB_PARTIAL_REFUND_RECONCILE);
