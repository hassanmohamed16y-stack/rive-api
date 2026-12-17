import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import { LIVE_PRODUCT_STATUSES } from "../products/product-visibility";
import { PrismaService } from "../prisma/prisma.service";
import {
  CONFIRMED_REFUNDS_PER_ORDER_SQL,
  INACTIVE_STATUSES_SQL,
  netRevenue,
  ORDER_NET_PIASTERS_SQL,
} from "../common/utils/revenue-query";
import { refundsNeedingReviewWhere } from "../refunds/refunds.service";
import { DASHBOARD_RECENT_MAX_LIMIT } from "./dto/dashboard-limit-query.dto";
import { computeBreakdowns } from "./dashboard-breakdowns";
import { computeVisitStats } from "./dashboard-visits";
import { computeKpis } from "./dashboard-kpis";
import { KpiPeriod, KpiPeriodError, resolvePeriod } from "./kpi-period";

/**
 * RIV-REV-035: orders that count as a SALE for product rankings. PENDING (not confirmed / not paid yet), CANCELLED, EXPIRED
 * and REFUNDED orders never did, or no longer do, and must not inflate "top products".
 */
export const SOLD_ORDER_STATUSES = ["CONFIRMED", "PROCESSING", "PAID", "SHIPPED", "DELIVERED"] as const;

function clampRecentLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) return 5;
  return Math.min(limit, DASHBOARD_RECENT_MAX_LIMIT);
}

@Injectable()
export class AdminDashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverviewStats() {
    const [
      ordersCount,
      customersCount,
      productsCount,
      pendingOrdersCount,
      lowStockVariants,
      totalRevenueAggregate,
      totalDiscountsAggregate,
    ] = await Promise.all([
      this.prisma.order.count(),
      this.prisma.user.count({ where: { role: "CUSTOMER" } }),
      this.prisma.product.count({ where: { status: { in: LIVE_PRODUCT_STATUSES } } }),
      this.prisma.order.count({ where: { status: "PENDING" } }),
      this.prisma.productVariant.count({
        where: { stock: { lte: 5 }, product: { deletedAt: null } },
      }),
      // P4-NEW-2: the ONE revenue definition (paid, active, minus confirmed refunds), see financial-policy.ts
      netRevenue(this.prisma),
      this.prisma.order.aggregate({
        _sum: { discount: true },
      }),
    ]);

    const totalSales = totalRevenueAggregate.revenue;
    const totalDiscounts = totalDiscountsAggregate._sum.discount ? totalDiscountsAggregate._sum.discount.toNumber() : 0;

    return {
      totalSales,
      ordersCount,
      customersCount,
      productsCount,
      lowStockProductsCount: lowStockVariants,
      pendingOrdersCount,
      revenue: totalSales,
      discounts: totalDiscounts,
    };
  }

  /**
   * D2: "needs attention now". Counts only (no customer data); every group is shown only to someone who may open its page, so the
   * block never reveals more than the pages do. All numbers come from the database.
   */
  async getAttention(user: { roleName?: string; permissions?: string[] } | undefined, now = new Date()) {
    const can = (...keys: string[]) =>
      user?.roleName === "full_admin" || keys.some((k) => (user?.permissions ?? []).includes(k));
    const items: Array<{ key: string; count: number; url: string; oldestAt?: string | null }> = [];

    if (can("orders.view")) {
      const [pending, proofs, oldest, returnsOpen] = await Promise.all([
        this.prisma.order.count({ where: { status: "PENDING", deletedAt: null } }),
        this.prisma.order.count({
          where: { status: "PENDING", paymentStatus: "PENDING", deletedAt: null, NOT: { paymentProofUrl: null } },
        }),
        this.prisma.order.findFirst({
          where: { status: "PENDING", deletedAt: null },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
        this.prisma.returnRequest.count({ where: { status: { in: ["REQUESTED", "RECEIVED", "INSPECTED"] } } }),
      ]);
      items.push(
        {
          key: "ordersAwaitingConfirmation",
          count: pending,
          url: "/dashboard/orders?status=pending",
          oldestAt: oldest?.createdAt.toISOString() ?? null,
        },
        { key: "transferProofsToReview", count: proofs, url: "/dashboard/orders?status=pending" },
        { key: "returnsOpen", count: returnsOpen, url: "/dashboard/returns" },
      );
    }
    if (can("refunds.view")) {
      items.push({
        key: "refundsNeedReview",
        count: await this.prisma.refund.count({ where: refundsNeedingReviewWhere(now) }),
        url: "/dashboard/refunds",
      });
    }
    if (can("products.view")) {
      items.push({
        key: "lowStock",
        count: await this.prisma.productVariant.count({ where: { stock: { lte: 5 }, product: { deletedAt: null } } }),
        url: "/dashboard/stock",
      });
    }
    if (can("orders.update_status")) {
      // the same numbers as the notification outbox summary: FAILED and UNKNOWN need a person
      const failed = await this.prisma.notificationOutbox.count({ where: { status: { in: ["FAILED", "UNKNOWN"] } } });
      items.push({ key: "failedNotifications", count: failed, url: "/dashboard/notification-outbox" });
    }
    return { items, total: items.reduce((s, i) => s + i.count, 0), generatedAt: now.toISOString() };
  }

  /** D1: cards with previous-period comparison and daily series (see dashboard-kpis.ts for the definitions). */
  async getKpis(period: KpiPeriod = "30d", custom?: { from?: string; to?: string }, now = new Date()) {
    let resolved;
    try {
      resolved = resolvePeriod(period, now, custom);
    } catch (e) {
      if (e instanceof KpiPeriodError) throw new BadRequestException(e.message);
      throw e;
    }
    return computeKpis(this.prisma, resolved);
  }

  /** D4: top products / cities / payment split with previous-period comparison, plus today at a glance. */
  async getBreakdowns(period: KpiPeriod = "30d", custom?: { from?: string; to?: string }, now = new Date()) {
    let resolved;
    try {
      resolved = resolvePeriod(period, now, custom);
    } catch (e) {
      if (e instanceof KpiPeriodError) throw new BadRequestException(e.message);
      throw e;
    }
    return computeBreakdowns(this.prisma, resolved, now);
  }

  /** D3: visitors, page views and conversion rate (same period rules as getKpis). */
  async getVisitStats(period: KpiPeriod = "30d", custom?: { from?: string; to?: string }, now = new Date()) {
    let resolved;
    try {
      resolved = resolvePeriod(period, now, custom);
    } catch (e) {
      if (e instanceof KpiPeriodError) throw new BadRequestException(e.message);
      throw e;
    }
    return computeVisitStats(this.prisma, resolved);
  }

  /** P2b-S3-001/002: explicit allow-list (no guest credentials, no address/phone, no provider references) and a capped limit. */
  async getRecentOrders(limit = 5) {
    const rows = await this.prisma.order.findMany({
      take: clampRecentLimit(limit),
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        orderNumber: true,
        customerName: true,
        status: true,
        paymentStatus: true,
        paymentMethod: true,
        totalAmount: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({ ...row, totalAmount: row.totalAmount.toNumber() }));
  }

  async getRecentCustomers(limit = 5) {
    return this.prisma.user.findMany({
      where: { role: "CUSTOMER" },
      take: clampRecentLimit(limit),
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        fullName: true,
        email: true,
        createdAt: true,
        emailVerifiedAt: true,
      },
    });
  }

  async getLowStockProducts(threshold = 5) {
    return this.prisma.productVariant.findMany({
      where: { stock: { lte: threshold }, product: { deletedAt: null } },
      include: { product: true },
      orderBy: { stock: "asc" },
    });
  }

  async getOrderStatusStatistics() {
    const grouped = await this.prisma.order.groupBy({
      by: ["status"],
      _count: { _all: true },
    });
    return grouped.map((g) => ({
      status: g.status,
      count: g._count._all,
    }));
  }

  async getPaymentStatusStatistics() {
    const grouped = await this.prisma.order.groupBy({
      by: ["paymentStatus"],
      _count: { _all: true },
    });
    return grouped.map((g) => ({
      paymentStatus: g.paymentStatus,
      count: g._count._all,
    }));
  }

  async getTopProducts(limit = 5) {
    const orderItems = await this.prisma.orderItem.groupBy({
      by: ["productVariantId"],
      where: { order: { status: { in: [...SOLD_ORDER_STATUSES] } } },
      _sum: { quantity: true, totalPrice: true },
      orderBy: { _sum: { quantity: "desc" } },
      take: limit,
    });

    const variantIds = orderItems.map((i) => i.productVariantId);
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      include: { product: true },
    });
    const variantsMap = new Map(variants.map((v) => [v.id, v]));

    return orderItems.map((item) => {
      const variant = variantsMap.get(item.productVariantId);
      return {
        variantId: item.productVariantId,
        productName: variant?.product.name ?? "Unknown",
        sku: variant?.sku ?? "N/A",
        totalQuantitySold: item._sum.quantity ?? 0,
        totalRevenue: item._sum.totalPrice ? item._sum.totalPrice.toNumber() : 0,
      };
    });
  }

  async getSalesReport(days = 30) {
    const periodDays = Number.isFinite(days) && days >= 1 ? Math.min(Math.floor(days), 365) : 30;
    const [overview, orderStatusStats, paymentStatusStats, topProducts, chartData] = await Promise.all([
      this.getOverviewStats(),
      this.getOrderStatusStatistics(),
      this.getPaymentStatusStatistics(),
      this.getTopProducts(10),
      this.getDailySales(periodDays),
    ]);

    return {
      overview,
      orderStatusStats,
      paymentStatusStats,
      topProducts,
      days: periodDays,
      chartData,
      totalRevenue: chartData.reduce((sum, d) => sum + d.sales, 0),
      orderCount: chartData.reduce((sum, d) => sum + d.orders, 0),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Daily buckets (Africa/Cairo calendar days) for the last `days` days, zero-filled.
   * `sales` = paid orders' total, `orders` = non-cancelled orders created that day.
   */
  async getDailySales(days: number) {
    const dayKey = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(d);

    const now = new Date();
    const buckets = new Map<string, { date: string; sales: number; orders: number }>();
    for (let i = days - 1; i >= 0; i--) {
      const key = dayKey(new Date(now.getTime() - i * 24 * 60 * 60 * 1000));
      buckets.set(key, { date: key, sales: 0, orders: 0 });
    }

    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    // P4-NEW-3: `sales` is the ONE revenue definition per day (paid, active, minus confirmed refunds); `orders` counts ACTIVE orders.
    // P5: grouped by the database (Africa/Cairo calendar day), not by loading every order.
    const rows = await this.prisma.$queryRaw<Array<{ day: string; orders: number; piasters: bigint }>>`
      SELECT to_char((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD') AS day, COUNT(*)::int AS orders,
        COALESCE(SUM(CASE WHEN o."paymentStatus" = 'PAID' THEN ${ORDER_NET_PIASTERS_SQL} ELSE 0 END), 0)::bigint AS piasters
      FROM "Order" o LEFT JOIN ${CONFIRMED_REFUNDS_PER_ORDER_SQL} r ON r."orderId" = o.id
      WHERE o."deletedAt" IS NULL AND o."createdAt" >= ${since} AND o.status NOT IN (${INACTIVE_STATUSES_SQL})
      GROUP BY 1`;
    for (const row of rows) {
      const bucket = buckets.get(row.day);
      if (!bucket) continue;
      bucket.orders += row.orders;
      bucket.sales += Number(row.piasters) / 100;
    }

    return [...buckets.values()];
  }

  /**
   * P4-NEW-5: only orders that count as revenue (paid, active) are included, and a confirmed refund is taken off the order's items
   * in proportion to their value. This report is about PRODUCT value, so shipping and order-level discounts are not part of it and its
   * total is intentionally not the same number as the order revenue of the other reports.
   */
  async getSalesByCategory(days?: number) {
    const since =
      days && days > 0
        ? Prisma.sql`AND o."createdAt" >= ${new Date(Date.now() - days * 24 * 60 * 60 * 1000)}`
        : Prisma.empty;
    // P5: one grouped statement (it used to load every paid order line into Node: ~14 s and a 500 above 32,767 orders).
    const rows = await this.prisma.$queryRaw<Array<{ id: string; name: string; revenue: number; qty: number }>>`
      SELECT c.id, c.name, COALESCE(SUM(oi.quantity), 0)::int AS qty,
        ROUND(SUM(oi."totalPrice" * (1 - CASE WHEN o."totalAmount" > 0 THEN LEAST(COALESCE(r.cents, 0) / 100.0 / o."totalAmount", 1) ELSE 0 END)), 2)::float8 AS revenue
      FROM "OrderItem" oi
      JOIN "Order" o ON o.id = oi."orderId"
      LEFT JOIN ${CONFIRMED_REFUNDS_PER_ORDER_SQL} r ON r."orderId" = o.id
      JOIN "ProductVariant" v ON v.id = oi."productVariantId"
      JOIN "Product" p ON p.id = v."productId"
      JOIN "Category" c ON c.id = p."categoryId"
      WHERE o."deletedAt" IS NULL AND o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) ${since}
      GROUP BY c.id, c.name`;
    return rows
      .map((c) => ({ categoryId: c.id, categoryName: c.name, totalRevenue: c.revenue, totalQuantitySold: c.qty }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue);
  }

  /**
   * P4-NEW-5: revenue per region is the ONE revenue definition (paid, active, minus confirmed refunds). Unpaid, expired,
   * cancelled and refunded orders are not revenue and no longer inflate a region. `totalOrders` counts the orders that count.
   */
  async getSalesByRegion(days?: number) {
    const since =
      days && days > 0
        ? Prisma.sql`AND o."createdAt" >= ${new Date(Date.now() - days * 24 * 60 * 60 * 1000)}`
        : Prisma.empty;
    // P5: grouped by the database (it used to load every paid order and its refunds into Node).
    const rows = await this.prisma.$queryRaw<Array<{ region: string; orders: number; piasters: bigint }>>`
      SELECT COALESCE(NULLIF(regexp_replace(o."shippingCity", '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), 'Unspecified') AS region, COUNT(*)::int AS orders,
        SUM(${ORDER_NET_PIASTERS_SQL})::bigint AS piasters
      FROM "Order" o LEFT JOIN ${CONFIRMED_REFUNDS_PER_ORDER_SQL} r ON r."orderId" = o.id
      WHERE o."deletedAt" IS NULL AND o."paymentStatus" = 'PAID' AND o.status NOT IN (${INACTIVE_STATUSES_SQL}) ${since}
      GROUP BY 1`;
    return rows
      .map((r) => ({ region: r.region, totalRevenue: Number(r.piasters) / 100, totalOrders: r.orders }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue);
  }

  /**
   * Cash on delivery money: what the carrier still has to collect (shipped), and what was
   * delivered in the last 30 days (collected by the carrier; remittance follows the carrier's statement).
   */
  // Intentionally NOT the revenue definition: this is the cash the courier still holds / has collected, not money received by the shop.
  async getCodSummary(now = new Date()) {
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
    const [inTransit, delivered] = await Promise.all([
      this.prisma.order.aggregate({
        where: { paymentMethod: "COD", status: "SHIPPED" },
        _sum: { totalAmount: true },
        _count: { _all: true },
      }),
      this.prisma.order.aggregate({
        where: { paymentMethod: "COD", status: "DELIVERED", updatedAt: { gte: since } },
        _sum: { totalAmount: true },
        _count: { _all: true },
      }),
    ]);
    return {
      inTransit: { orders: inTransit._count._all, amount: Number(inTransit._sum.totalAmount ?? 0) },
      deliveredLast30Days: { orders: delivered._count._all, amount: Number(delivered._sum.totalAmount ?? 0) },
    };
  }
}
