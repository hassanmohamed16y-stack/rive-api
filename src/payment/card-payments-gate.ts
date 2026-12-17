/**
 * C-01 gate. Card checkout and card payment confirmation through Paymob are OFF unless this is
 * exactly "true". Missing, empty, "TRUE", "1", "yes" or anything else keeps them off. It stays off
 * until the Create Intention `intention_order_id` is proven equal to the webhook's signed
 * `obj.order.id` in the Paymob sandbox. COD, transfers and refunds do not depend on it.
 */
export const PAYMOB_CARD_PAYMENTS_ENV = "PAYMOB_CARD_PAYMENTS_ENABLED";

/** The server-side gate: true only when PAYMOB_CARD_PAYMENTS_ENABLED is exactly "true". */
export function isCardPaymentsGateOpen(): boolean {
  return (process.env[PAYMOB_CARD_PAYMENTS_ENV] ?? "").trim() === "true";
}

/** Error code of an ONLINE (card) order refused because card payment is not available. */
export const CARD_PAYMENT_UNAVAILABLE = "CARD_PAYMENT_UNAVAILABLE";

/**
 * Card payment is available only when BOTH switches are on: the business switch
 * (SiteSettings.cardPaymentEnabled, set in the dashboard) and the server gate above.
 * Anything else (no settings row, null, a non-boolean) is "not available".
 */
export function isCardPaymentAvailable(siteSettings: { cardPaymentEnabled?: unknown } | null | undefined): boolean {
  return siteSettings?.cardPaymentEnabled === true && isCardPaymentsGateOpen();
}
