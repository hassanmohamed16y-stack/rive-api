import { NotificationsService, orderConfirmationEmail } from "./notifications.service";

describe("order confirmation e-mail", () => {
  it("is Arabic, carries the order number, total and tracking link, and escapes the name", () => {
    process.env.FRONTEND_URL = "https://riveeg.com,https://www.riveeg.com";
    const mail = orderConfirmationEmail({
      orderNumber: "RIV-20261105-0042",
      totalAmount: "350.00",
      customerName: "<b>سارة</b>",
      customerEmail: "sara@example.com",
      paymentMethod: "COD",
    });
    expect(mail.to).toBe("sara@example.com");
    expect(mail.subject).toContain("RIV-20261105-0042");
    expect(mail.html).toContain('dir="rtl"');
    expect(mail.html).toContain("350.00");
    expect(mail.html).toContain("https://riveeg.com/orders/RIV-20261105-0042");
    expect(mail.html).toContain("&lt;b&gt;سارة&lt;/b&gt;");
    expect(mail.html).not.toContain("<b>سارة</b>");
    expect(mail.html).toContain("هنكلمك قريب");
  });

  it("reminds transfer orders to upload the screenshot", () => {
    const mail = orderConfirmationEmail({
      orderNumber: "RIV-1",
      totalAmount: "100",
      customerEmail: "a@b.co",
      paymentMethod: "INSTAPAY",
    });
    expect(mail.html).toContain("صورة التحويل");
  });

  it("is sent only when the shopper gave an e-mail, and a failure never breaks the order", async () => {
    const email = { sendEmail: jest.fn().mockRejectedValue(new Error("down")) };
    const whatsapp = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const templates = { renderTemplate: jest.fn().mockResolvedValue(null) };
    const service = new NotificationsService(whatsapp as never, email as never, templates as never);

    await service.notifyOrderCreated({ orderNumber: "RIV-1", totalAmount: "100" });
    expect(email.sendEmail).not.toHaveBeenCalled();

    await expect(
      service.notifyOrderCreated({ orderNumber: "RIV-2", totalAmount: "100", customerEmail: "a@b.co" }),
    ).resolves.toBeUndefined();
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });
});
