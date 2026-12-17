/**
 * B2: the default customer / staff message templates (WhatsApp). One file, so the wording can be reviewed and tested in one place.
 *
 * Rules (pinned by src/message-templates/default-templates.spec.ts):
 *  - only placeholders the code really passes (see NOTIFICATION_VARIABLES), never an unknown one;
 *  - each message reads correctly when a value is EMPTY (customerName is optional on an order): no name is needed to make sense;
 *  - Modern Standard Arabic, polite and short, no emoji and no promise the shop cannot keep (no delivery date, no refund terms);
 *  - at most 600 characters (WhatsApp free text is cut far above that; short messages are read).
 * The seed only CREATES a missing template: it never overwrites one the owner edited.
 */
export const NOTIFICATION_VARIABLES: Record<string, readonly string[]> = {
  order_confirmed: ["orderNumber", "totalAmount", "customerName"],
  order_shipped: ["orderNumber", "customerName", "trackingLink", "trackingInfo"],
  order_delivered: ["orderNumber", "customerName"],
  order_cancelled: ["orderNumber", "customerName"],
  low_stock_alert: ["variantSku", "stock"],
};

export const DEFAULT_MESSAGE_TEMPLATES = [
  {
    key: "order_confirmed",
    channel: "whatsapp" as const,
    subject: null,
    bodyAr:
      "شكرًا لتسوّقكم من RIVÉ. استلمنا طلبكم رقم {{orderNumber}} بإجمالي {{totalAmount}} ج.م، وسنتواصل معكم لتأكيده قبل الشحن.",
    bodyEn:
      "Thank you for shopping at RIVÉ. We received your order {{orderNumber}} for a total of {{totalAmount}} EGP and will contact you to confirm it before shipping.",
    isActive: true,
  },
  {
    key: "order_shipped",
    channel: "whatsapp" as const,
    subject: null,
    bodyAr: "تم شحن طلبكم رقم {{orderNumber}} من RIVÉ. يمكنكم متابعته من هنا: {{trackingLink}}",
    bodyEn: "Your RIVÉ order {{orderNumber}} has been shipped. Track it here: {{trackingLink}}",
    isActive: true,
  },
  {
    key: "order_delivered",
    channel: "whatsapp" as const,
    subject: null,
    bodyAr: "تم تسليم طلبكم رقم {{orderNumber}} من RIVÉ. نتمنى أن ينال إعجابكم، ويسعدنا سماع رأيكم.",
    bodyEn:
      "Your RIVÉ order {{orderNumber}} has been delivered. We hope you like it and would love to hear your feedback.",
    isActive: true,
  },
  {
    key: "order_cancelled",
    channel: "whatsapp" as const,
    subject: null,
    bodyAr: "تم إلغاء طلبكم رقم {{orderNumber}} من RIVÉ. إن لم يكن الإلغاء بطلب منكم فنرجو مراسلتنا وسنساعدكم.",
    bodyEn:
      "Your RIVÉ order {{orderNumber}} has been cancelled. If you did not ask for this, please message us and we will help.",
    isActive: true,
  },
  {
    key: "low_stock_alert",
    channel: "whatsapp" as const,
    subject: null,
    bodyAr: "تنبيه مخزون: الصنف {{variantSku}} متبقٍ منه {{stock}} قطعة فقط.",
    bodyEn: "Stock alert: item {{variantSku}} has only {{stock}} units left.",
    isActive: true,
  },
];
