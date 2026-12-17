import { cairoDate, cairoDayRange, egp, formatDailyReport, formatEvent } from "./telegram.format";

describe("telegram format", () => {
  const order = { order_number: "RIV-1", total_piasters: 104950, payment_method: "COD", phone: "01000000000" };

  it("formats money in EGP", () => {
    expect(egp(104950)).toBe("1,049.5 ج.م");
    expect(egp(0)).toBe("0 ج.م");
    expect(egp("x")).toBe("-");
  });

  it("announces a new order with items, customer and campaign", () => {
    const text = formatEvent({
      type: "order.created",
      data: {
        order,
        customer_name: "سارة",
        address: { city: "القاهرة" },
        lines: [{ name: "روب", size: "M", qty: 2 }],
        utm: { source: "facebook", campaign: "winter" },
      },
    })!;
    expect(text).toContain("🛍️ طلب جديد");
    expect(text).toContain("RIV-1 | 1,049.5 ج.م | كاش عند الاستلام");
    expect(text).toContain("سارة - القاهرة");
    expect(text).toContain("روب (M) ×2");
    expect(text).toContain("facebook / winter");
  });

  it("marks test events and formats payments, cancels and logins", () => {
    expect(formatEvent({ type: "payment.failed", test: true, data: { order } })).toMatch(/^🧪 تجربة \| ⚠️ دفع فشل/);
    expect(formatEvent({ type: "order.cancelled", data: { order, actor: "customer", was_paid: true } })).toContain(
      "بواسطة: العميلة | ⚠️ كان مدفوع",
    );
    expect(formatEvent({ type: "admin.login", data: { success: false, ip: "1.2.3.4" } })).toContain(
      "محاولة دخول فاشلة",
    );
  });

  it("only reports stock when a variant runs out", () => {
    expect(formatEvent({ type: "stock.changed", data: { sku: "S1", available: 3, delta: -1 } })).toBeNull();
    expect(formatEvent({ type: "stock.changed", data: { sku: "S1", available: 0, delta: 2 } })).toBeNull();
    expect(formatEvent({ type: "stock.changed", data: { sku: "S1", available: 0, delta: -1 } })).toContain("S1");
    expect(formatEvent({ type: "order.status_changed", data: {} })).toBeNull();
  });

  it("computes Cairo days across summer time", () => {
    expect(cairoDate(new Date("2026-07-01T21:30:00Z"))).toBe("2026-07-02"); // UTC+3
    expect(cairoDate(new Date("2026-12-01T21:30:00Z"))).toBe("2026-12-01"); // UTC+2
    const summer = cairoDayRange("2026-07-02");
    expect(summer.start.toISOString()).toBe("2026-07-01T21:00:00.000Z");
    expect(summer.end.toISOString()).toBe("2026-07-02T21:00:00.000Z");
    const winter = cairoDayRange("2026-12-01");
    expect(winter.start.toISOString()).toBe("2026-11-30T22:00:00.000Z");
  });

  it("builds the daily report with comparison", () => {
    const day = (orders: number, rev: number) => ({
      orders,
      cancelled: 1,
      activeOrders: orders,
      activeOrderValuePiasters: rev,
      paidRevenuePiasters: 0,
      refundedPiasters: 0,
      codCollectedPiasters: 0,
      codUncollectedPiasters: rev,
      pendingPaymentPiasters: 0,
      topProduct: { name: "روب", qty: 3 },
    });
    const text = formatDailyReport("2026-10-28", day(5, 500000), day(2, 200000), 4);
    expect(text).toContain("📊 تقرير يوم 2026-10-28");
    expect(text).toContain("الطلبات: 5 ⬆️ (امبارح 2)");
    // RIV-REV-047: active value, paid revenue, COD collected / uncollected and pending payment are shown separately
    expect(text).toContain("قيمة الطلبات النشطة: 5,000 ج.م");
    expect(text).toContain("المدفوع فعلًا: 0 ج.م");
    expect(text).toContain("كاش اتحصّل: 0 ج.م | كاش لسه معلّق: 5,000 ج.م");
    expect(text).toContain("مستني دفع (أونلاين/تحويل): 0 ج.م");
    expect(text).toContain("أكتر منتج: روب (×3)");
    expect(text).toContain("مقاسات/ألوان خلصت: 4");
  });
});
