import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import {
  CONFIRMED_REFUNDS_SELECT,
  INACTIVE_ORDER_STATUSES,
  piastersToEgp,
  summarizeFinancials,
  withRefundTotals,
} from "../common/utils/financial-policy";
import { PrismaService } from "../prisma/prisma.service";
import { cairoDate, cairoDayRange } from "../telegram/telegram.format";
import { PushService } from "./push.service";

/**
 * Numbers for the admin app: today's sales vs the goal, order profit after product cost,
 * weekly / monthly summaries. Only real data: when a product has no cost the profit says
 * so instead of guessing.
 */

const DAY_MS = 24 * 60 * 60_000;

export const round2 = (n: number) => Math.round(n * 100) / 100;
const egp = (n: number) => `${round2(n).toLocaleString("en-US", { maximumFractionDigits: 2 })} ج.م`;

/** Cairo hour (0-23) and weekday (0 = Sunday) for an instant. */
export function cairoClock(at: Date): { date: string; hour: number; weekday: number; day: number } {
  const date = cairoDate(at);
  const [y, m, d] = date.split("-").map(Number);
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", hourCycle: "h23" }).format(at),
  );
  return { date, hour, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay(), day: d };
}

type ItemRow = {
  quantity: number;
  unitPrice: unknown;
  productVariant: { productId: string; product: { name: string } | null } | null;
};

export type ProfitResult = {
  revenue: number;
  cost: number;
  profit: number | null;
  marginPercent: number | null;
  missingCostProducts: string[];
};

/** Goods revenue (items − discount, shipping excluded) minus product cost × qty. */
export function computeProfit(items: ItemRow[], discount: number, costs: Map<string, number>): ProfitResult {
  let revenue = 0;
  let cost = 0;
  const missing = new Set<string>();
  for (const it of items) {
    revenue += Number(it.unitPrice) * it.quantity;
    const productId = it.productVariant?.productId;
    const c = productId ? costs.get(productId) : undefined;
    if (c === undefined) missing.add(it.productVariant?.product?.name ?? productId ?? "?");
    else cost += c * it.quantity;
  }
  revenue = Math.max(0, revenue - discount);
  if (missing.size > 0) {
    return {
      revenue: round2(revenue),
      cost: round2(cost),
      profit: null,
      marginPercent: null,
      missingCostProducts: [...missing],
    };
  }
  const profit = revenue - cost;
  return {
    revenue: round2(revenue),
    cost: round2(cost),
    profit: round2(profit),
    marginPercent: revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : null,
    missingCostProducts: [],
  };
}

@Injectable()
export class ReportsService implements OnModuleInit {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
  ) {}

  onModuleInit() {
    this.push.registerCheck((now) => this.runChecks(now));
  }

  private async settings() {
    return this.prisma.alertSettings.findUnique({ where: { id: "default" } }).catch(() => null);
  }

  private async costsFor(productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await this.prisma.productCost.findMany({
      where: { productId: { in: [...new Set(productIds)] } },
      select: { productId: true, costPrice: true },
    });
    return new Map(rows.map((r) => [r.productId, Number(r.costPrice)]));
  }

  async today(now = new Date()) {
    const date = cairoDate(now);
    const { start, end } = cairoDayRange(date);
    const [agg, settings] = await Promise.all([
      this.prisma.order.findMany({
        where: { createdAt: { gte: start, lt: end } },
        select: {
          status: true,
          paymentMethod: true,
          paymentStatus: true,
          totalAmount: true,
          refunds: CONFIRMED_REFUNDS_SELECT,
        },
      }),
      this.settings(),
    ]);
    // RIV-REV-049: same financial policy as the Telegram report. The daily target is measured on the value of ACTIVE
    // orders (booked sales); the money actually received is reported next to it, never mixed into it.
    const fin = summarizeFinancials(withRefundTotals(agg));
    const revenue = piastersToEgp(fin.activeOrderValuePiasters);
    const target = settings?.dailySalesTarget != null ? Number(settings.dailySalesTarget) : null;
    return {
      date,
      revenue,
      activeOrderValue: revenue,
      paidRevenue: piastersToEgp(fin.paidRevenuePiasters),
      codCollected: piastersToEgp(fin.codCollectedPiasters),
      codUncollected: piastersToEgp(fin.codUncollectedPiasters),
      pendingPayment: piastersToEgp(fin.pendingPaymentPiasters),
      orders: fin.activeOrders,
      target,
      progressPercent: target && target > 0 ? Math.min(100, Math.round((revenue / target) * 100)) : null,
    };
  }

  async orderProfit(orderId: string): Promise<ProfitResult | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        discount: true,
        items: {
          select: {
            quantity: true,
            unitPrice: true,
            productVariant: { select: { productId: true, product: { select: { name: true } } } },
          },
        },
      },
    });
    if (!order) return null;
    const items = order.items as unknown as ItemRow[];
    const costs = await this.costsFor(items.map((i) => i.productVariant?.productId ?? "").filter(Boolean));
    return computeProfit(items, Number(order.discount ?? 0), costs);
  }

  /** Revenue, orders, goods profit, expenses and top products for [start, end). */
  /**
   * Profit report. NOT a revenue report: profit is computed on the goods value of booked (ACTIVE) orders against product cost, so unpaid
   * orders are in it on purpose. The money received (revenue, minus confirmed refunds) is `paidRevenue` from the ONE definition below.
   */
  async period(start: Date, end: Date) {
    const orders = await this.prisma.order.findMany({
      where: { createdAt: { gte: start, lt: end }, status: { notIn: [...INACTIVE_ORDER_STATUSES] } },
      select: {
        totalAmount: true,
        status: true,
        paymentMethod: true,
        paymentStatus: true,
        discount: true,
        refunds: CONFIRMED_REFUNDS_SELECT,
        items: {
          select: {
            quantity: true,
            unitPrice: true,
            productVariant: { select: { productId: true, product: { select: { name: true } } } },
          },
        },
      },
    });
    const allItems = orders.flatMap((o) => o.items as unknown as ItemRow[]);
    const costs = await this.costsFor(allItems.map((i) => i.productVariant?.productId ?? "").filter(Boolean));
    let goodsRevenue = 0;
    let cost = 0;
    const missing = new Set<string>();
    const qty = new Map<string, number>();
    for (const o of orders) {
      const p = computeProfit(o.items as unknown as ItemRow[], Number(o.discount ?? 0), costs);
      goodsRevenue += p.revenue;
      cost += p.cost;
      p.missingCostProducts.forEach((m) => missing.add(m));
      for (const it of o.items as unknown as ItemRow[]) {
        const name = it.productVariant?.product?.name ?? "منتج";
        qty.set(name, (qty.get(name) ?? 0) + it.quantity);
      }
    }
    const expenses = await this.prisma.operationalExpense
      .aggregate({ where: { date: { gte: start, lt: end } }, _sum: { amount: true } })
      .then((r) => Number(r._sum.amount ?? 0))
      .catch(() => 0);
    const fin = summarizeFinancials(withRefundTotals(orders));
    const grossProfit = missing.size === 0 ? round2(goodsRevenue - cost) : null;
    return {
      orders: orders.length,
      // Same policy as today() and the Telegram report; profit below is computed over the same ACTIVE orders.
      revenue: piastersToEgp(fin.activeOrderValuePiasters),
      paidRevenue: piastersToEgp(fin.paidRevenuePiasters),
      codCollected: piastersToEgp(fin.codCollectedPiasters),
      codUncollected: piastersToEgp(fin.codUncollectedPiasters),
      pendingPayment: piastersToEgp(fin.pendingPaymentPiasters),
      goodsRevenue: round2(goodsRevenue),
      cost: round2(cost),
      grossProfit,
      expenses: round2(expenses),
      netProfit: grossProfit !== null ? round2(grossProfit - expenses) : null,
      missingCostProducts: [...missing],
      top: [...qty.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3),
    };
  }

  private periodText(p: Awaited<ReturnType<ReportsService["period"]>>, withExpenses: boolean): string {
    const lines = [
      `🛍️ ${p.orders} طلب | قيمة الطلبات النشطة ${egp(p.revenue)}`,
      `✅ مدفوع فعلًا: ${egp(p.paidRevenue)} | كاش معلّق: ${egp(p.codUncollected)} | مستني دفع: ${egp(p.pendingPayment)}`,
    ];
    if (p.grossProfit !== null) lines.push(`💰 ربح البضاعة: ${egp(p.grossProfit)}`);
    else if (p.missingCostProducts.length > 0)
      lines.push(`⚠️ ناقص تكلفة ${p.missingCostProducts.length} منتج، فالربح مش محسوب`);
    if (withExpenses) {
      lines.push(`🧾 المصاريف: ${egp(p.expenses)}`);
      if (p.netProfit !== null) lines.push(`📊 الصافي: ${egp(p.netProfit)}`);
    }
    if (p.top.length > 0) lines.push(`🏆 ${p.top.map(([n, q]) => `${n} (${q})`).join("، ")}`);
    return lines.join("\n");
  }

  /** Runs every minute from the push dispatcher. Each notification is created once (sourceKey). */
  async runChecks(now = new Date()): Promise<number> {
    let added = 0;
    const settings = await this.settings();
    const clock = cairoClock(now);

    // Daily goal reached.
    const target = settings?.dailySalesTarget != null ? Number(settings.dailySalesTarget) : 0;
    if (target > 0) {
      const t = await this.today(now);
      if (t.revenue >= target) {
        const ok = await this.push.notify(
          `target:${t.date}`,
          this.push.draft(
            "sales.target",
            "🎉 وصلنا لهدف مبيعات النهارده",
            `${egp(t.revenue)} من ${egp(target)} | ${t.orders} طلب`,
            "/dashboard/stats",
          ),
        );
        if (ok) added += 1;
      }
    }

    // Weekly summary: Sundays from 10:00 Cairo, for the 7 days before today.
    if (clock.weekday === 0 && clock.hour >= 10) {
      const end = cairoDayRange(clock.date).start;
      const p = await this.period(new Date(end.getTime() - 7 * DAY_MS), end);
      if (
        await this.push.notify(
          `report:week:${clock.date}`,
          this.push.draft("report.weekly", "📈 تقرير الأسبوع اللي فات", this.periodText(p, false), "/dashboard/stats"),
        )
      ) {
        added += 1;
      }
    }

    // Monthly summary: the 1st from 10:00 Cairo, for the previous month.
    if (clock.day === 1 && clock.hour >= 10) {
      const end = cairoDayRange(clock.date).start;
      const prevMonthDay = cairoDate(new Date(end.getTime() - 12 * 60 * 60_000));
      const [py, pm] = prevMonthDay.split("-");
      const start = cairoDayRange(`${py}-${pm}-01`).start;
      const p = await this.period(start, end);
      if (
        await this.push.notify(
          `report:month:${py}-${pm}`,
          this.push.draft("report.monthly", `📅 تقرير شهر ${pm}/${py}`, this.periodText(p, true), "/dashboard/stats"),
        )
      ) {
        added += 1;
      }
    }

    // Low-profit orders (last 2 hours), when a threshold is set.
    const threshold = settings?.lowProfitPercent ?? null;
    if (threshold && threshold > 0) {
      const recent = await this.prisma.order.findMany({
        where: {
          createdAt: { gt: new Date(now.getTime() - 2 * 60 * 60_000) },
          status: { notIn: [...INACTIVE_ORDER_STATUSES] },
        },
        select: { id: true, orderNumber: true },
        take: 50,
      });
      for (const o of recent) {
        const p = await this.orderProfit(o.id);
        if (!p || p.marginPercent === null || p.marginPercent >= threshold) continue;
        const ok = await this.push.notify(
          `lowprofit:${o.id}`,
          this.push.draft(
            "order.low_profit",
            `📉 ربح طلب ${o.orderNumber} ${p.marginPercent}% بس`,
            `المبيعات ${egp(p.revenue)} | التكلفة ${egp(p.cost)} | الربح ${egp(p.profit ?? 0)} (الحد ${threshold}%)`,
            `/dashboard/orders/${encodeURIComponent(o.id)}`,
          ),
        );
        if (ok) added += 1;
      }
    }
    return added;
  }
}
