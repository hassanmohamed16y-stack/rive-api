/**
 * RIV-REV-033: ONE classification of a Paymob transaction, used by the webhook and by the reconciliation run.
 * Voids, refunds and child transactions are never a payment of an order; pending is not a result yet; success needs
 * success=true and no error flag. Flags may arrive as booleans or as the strings "true"/"false".
 */
export type PaymobVerdict = "success" | "failed" | "pending" | "not_a_payment";

export const paymobFlag = (v: unknown): boolean => v === true || String(v) === "true";

/** The only fields of a Paymob transaction object the classification reads (all optional, any shape may arrive). */
export interface PaymobTransactionFlags {
  is_voided?: unknown;
  is_refunded?: unknown;
  has_parent_transaction?: unknown;
  pending?: unknown;
  success?: unknown;
  error_occured?: unknown;
}

export function classifyPaymobTransaction(obj: PaymobTransactionFlags | null | undefined): PaymobVerdict {
  if (paymobFlag(obj?.is_voided) || paymobFlag(obj?.is_refunded) || paymobFlag(obj?.has_parent_transaction))
    return "not_a_payment";
  if (paymobFlag(obj?.pending)) return "pending";
  if (paymobFlag(obj?.success) && !paymobFlag(obj?.error_occured)) return "success";
  return "failed";
}
