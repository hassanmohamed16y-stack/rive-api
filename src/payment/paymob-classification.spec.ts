import { classifyPaymobTransaction } from "./paymob-classification";

/** RIV-REV-033: one verdict function for the webhook and the reconciliation run. */
describe("classifyPaymobTransaction", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["plain success", { success: true, pending: false }, "success"],
    ["success flags as strings", { success: "true", pending: "false" }, "success"],
    ["success but error_occured", { success: true, pending: false, error_occured: true }, "failed"],
    ["pending", { success: false, pending: true }, "pending"],
    ["pending wins over success", { success: true, pending: "true" }, "pending"],
    ["declined", { success: false, pending: false }, "failed"],
    ["missing flags are not a success", {}, "failed"],
    ["voided", { success: true, pending: false, is_voided: true }, "not_a_payment"],
    ["refunded", { success: true, pending: false, is_refunded: "true" }, "not_a_payment"],
    [
      "child transaction (refund / capture leg)",
      { success: true, pending: false, has_parent_transaction: true },
      "not_a_payment",
    ],
  ];
  it.each(cases)("%s -> %s", (_n, obj, verdict) => {
    expect(classifyPaymobTransaction(obj)).toBe(verdict);
  });
});
