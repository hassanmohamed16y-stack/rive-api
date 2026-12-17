import { escapeHtml } from "../common/utils/html";
import { Injectable, Logger } from "@nestjs/common";
import { EmailService } from "../email/email.service";
import { MessageTemplatesService } from "../message-templates/message-templates.service";
import { WhatsAppService } from "./whatsapp.service";

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly whatsAppService: WhatsAppService,
    private readonly emailService: EmailService,
    private readonly messageTemplatesService: MessageTemplatesService,
  ) {}

  async notifyOrderCreated(order: {
    orderNumber: string;
    totalAmount: any;
    customerName?: string;
    customerEmail?: string;
    shippingPhone?: string;
    paymentMethod?: string;
  }) {
    this.logger.log(`Notification: Order ${order.orderNumber} created`);

    if (order.customerEmail) {
      await this.emailService
        .sendEmail(orderConfirmationEmail(order))
        .catch((e) => this.logger.warn(`Order confirmation e-mail failed for ${order.orderNumber}`, e));
    }

    const rendered = await this.messageTemplatesService.renderTemplate("order_confirmed", {
      orderNumber: order.orderNumber,
      totalAmount: order.totalAmount.toString(),
      customerName: order.customerName ?? "",
    });

    if (order.shippingPhone) {
      const body =
        rendered?.renderedText ??
        `Thank you for your purchase from RIVÉ! Your order #${order.orderNumber} for total ${order.totalAmount.toString()} EGP has been received and is being processed.`;
      await this.whatsAppService
        .sendMessage(order.shippingPhone, body, "order_confirmation")
        .catch((e) => this.logger.warn("WhatsApp notification error", e));
    }
  }

  async notifyOrderShipped(order: {
    orderNumber: string;
    customerName?: string;
    shippingPhone?: string;
    trackingInfo?: string;
    trackingLink?: string;
  }) {
    this.logger.log(`Notification: Order ${order.orderNumber} shipped`);

    const trackingLink = order.trackingLink ?? (order.trackingInfo ? `Tracking: ${order.trackingInfo}` : "");
    const rendered = await this.messageTemplatesService.renderTemplate("order_shipped", {
      orderNumber: order.orderNumber,
      customerName: order.customerName ?? "",
      trackingLink,
      trackingInfo: order.trackingInfo ?? "",
    });

    if (order.shippingPhone) {
      const body =
        rendered?.renderedText ?? `Great news! Your RIVÉ order #${order.orderNumber} has been shipped. ${trackingLink}`;
      await this.whatsAppService
        .sendMessage(order.shippingPhone, body, "shipping")
        .catch((e) => this.logger.warn("WhatsApp notification error", e));
    }
  }

  async notifyOrderDelivered(order: { orderNumber: string; customerName?: string; shippingPhone?: string }) {
    this.logger.log(`Notification: Order ${order.orderNumber} delivered`);

    const rendered = await this.messageTemplatesService.renderTemplate("order_delivered", {
      orderNumber: order.orderNumber,
      customerName: order.customerName ?? "",
    });

    if (order.shippingPhone) {
      const body =
        rendered?.renderedText ?? `Your RIVÉ order #${order.orderNumber} has been delivered. Enjoy your luxury items!`;
      await this.whatsAppService
        .sendMessage(order.shippingPhone, body, "delivery")
        .catch((e) => this.logger.warn("WhatsApp notification error", e));
    }
  }

  async notifyOrderCancelled(order: { orderNumber: string; customerName?: string; shippingPhone?: string }) {
    this.logger.log(`Notification: Order ${order.orderNumber} cancelled`);

    const rendered = await this.messageTemplatesService.renderTemplate("order_cancelled", {
      orderNumber: order.orderNumber,
      customerName: order.customerName ?? "",
    });

    if (order.shippingPhone) {
      const body = rendered?.renderedText ?? `Order Update: Your RIVÉ order #${order.orderNumber} has been cancelled.`;
      await this.whatsAppService
        .sendMessage(order.shippingPhone, body, "order_cancelled")
        .catch((e) => this.logger.warn("WhatsApp notification error", e));
    }
  }

  async notifyLowStock(variantSku: string, stock: number) {
    this.logger.warn(`Notification: Variant ${variantSku} low stock level (${stock})`);

    const rendered = await this.messageTemplatesService.renderTemplate("low_stock_alert", {
      variantSku,
      stock,
    });

    if (rendered) {
      this.logger.log(`Low stock alert rendered: ${rendered.renderedText}`);
    }
  }
}

/** The store's public address (first entry of FRONTEND_URL), used for the tracking link. */
export function storeUrl(): string {
  const first = (process.env.FRONTEND_URL ?? "").split(",")[0]?.trim();
  return (first || "https://riveeg.com").replace(/\/+$/, "");
}

/** Arabic order confirmation sent to the shopper when she gave an e-mail at checkout. */
export function orderConfirmationEmail(order: {
  orderNumber: string;
  totalAmount: unknown;
  customerName?: string;
  customerEmail?: string;
  paymentMethod?: string;
}) {
  const name = escapeHtml((order.customerName ?? "").trim());
  const number = escapeHtml(order.orderNumber);
  const total = escapeHtml(String(order.totalAmount ?? ""));
  const link = `${storeUrl()}/orders/${encodeURIComponent(order.orderNumber)}`;
  const transfer = order.paymentMethod === "INSTAPAY" || order.paymentMethod === "VODAFONE_CASH";
  const next = transfer
    ? "لو لسه مبعتيش صورة التحويل، ارفعيها من صفحة الطلب. القطع محجوزة ليكي 24 ساعة."
    : "هنكلمك قريب نأكد الطلب ونبعتهولك.";
  const html =
    `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:1.8;color:#3b2a20">` +
    `<p>أهلًا${name ? " " + name : ""} 🤍</p>` +
    `<p>طلبك وصلنا. رقم الطلب: <strong dir="ltr">${number}</strong><br>الإجمالي: <strong>${total} ج.م</strong></p>` +
    `<p>${next}</p>` +
    `<p>تقدري تتابعي طلبك في أي وقت من هنا (هتحتاجي رقم الموبايل اللي طلبتي بيه):<br>` +
    `<a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>` +
    `<p>شكرًا إنك اخترتي RIVÉ</p></div>`;
  const text =
    `أهلًا${name ? " " + (order.customerName ?? "").trim() : ""}\n` +
    `طلبك وصلنا. رقم الطلب: ${order.orderNumber}\nالإجمالي: ${String(order.totalAmount ?? "")} ج.م\n${next}\n` +
    `تابعي طلبك: ${link}\nشكرًا إنك اخترتي RIVÉ`;
  return {
    to: order.customerEmail as string,
    subject: `تم استلام طلبك ${order.orderNumber} | RIVÉ`,
    html,
    text,
  };
}
