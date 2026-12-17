/** The wording of the "your payment was verified" message sent late by the reconciliation (free text, inside the 24-hour window only). */
export function buildPaymentVerifiedLateText(orderNumber: string): string {
  return (
    `تأكيد: تم التحقق من دفع طلبك رقم #${orderNumber} وتسجيله بنجاح. ` +
    `وصل هذا التأكيد متأخرًا عن وقت الدفع ونعتذر عن ذلك، ولا يلزمك أي إجراء. ` +
    `Your payment for order #${orderNumber} was verified and recorded. This confirmation is later than usual; no action is needed.`
  );
}
