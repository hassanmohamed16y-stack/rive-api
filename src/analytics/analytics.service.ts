import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { orderNetRevenuePiasters } from "../common/utils/financial-policy";
import { confirmedRefundsByOrder, netRevenue, REVENUE_ORDER_WHERE } from "../common/utils/revenue-query";

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverview() {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [sales30DaysAggregate, orderItemsGrouped, ordersCount30Days, cartSessionsCount30Days, recentOrders] =
      await Promise.all([
        // P4-NEW-2: the ONE revenue definition (paid, active, minus confirmed refunds), see financial-policy.ts
        netRevenue(this.prisma, { since: thirtyDaysAgo }),
        this.prisma.orderItem.groupBy({
          by: ["productVariantId"],
          where: {
            order: REVENUE_ORDER_WHERE,
          },
          _sum: { quantity: true, totalPrice: true },
          orderBy: { _sum: { quantity: "desc" } },
          take: 10,
        }),
        this.prisma.order.count({
          where: { createdAt: { gte: thirtyDaysAgo } },
        }),
        this.prisma.cartSession.count({
          where: { createdAt: { gte: thirtyDaysAgo } },
        }),
        this.prisma.order.findMany({
          where: {
            createdAt: { gte: thirtyDaysAgo },
          },
          select: {
            id: true,
            createdAt: true,
            totalAmount: true,
            paymentStatus: true,
            paymentMethod: true,
            status: true,
          },
        }),
      ]);

    const totalSales30Days = sales30DaysAggregate.revenue;
    const paidOrdersCount30Days = sales30DaysAggregate.orders;

    const variantIds = orderItemsGrouped.map((item) => item.productVariantId);
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      include: {
        product: { select: { id: true, name: true, slug: true, price: true } },
      },
    });
    const variantMap = new Map(variants.map((v) => [v.id, v]));

    const top10Products = orderItemsGrouped.map((item) => {
      const v = variantMap.get(item.productVariantId);
      return {
        variantId: item.productVariantId,
        productId: v?.product?.id ?? null,
        productName: v?.product?.name ?? "Unknown Product",
        sku: v?.sku ?? "N/A",
        quantitySold: item._sum.quantity ?? 0,
        totalRevenue: item._sum.totalPrice ? item._sum.totalPrice.toNumber() : 0,
      };
    });

    const baseSessions = Math.max(cartSessionsCount30Days, ordersCount30Days, 1);
    const conversionRatePercent = Number(((paidOrdersCount30Days / baseSessions) * 100).toFixed(2));

    const refunds = await confirmedRefundsByOrder(
      this.prisma,
      recentOrders.filter((o) => o.paymentStatus === "PAID").map((o) => o.id),
    );
    const dailySalesMap: Record<string, number> = {};
    for (const order of recentOrders) {
      const piasters = orderNetRevenuePiasters({ ...order, refundedPiasters: refunds.get(order.id) });
      if (piasters > 0) {
        const dateKey = order.createdAt.toISOString().split("T")[0];
        dailySalesMap[dateKey] = Math.round(((dailySalesMap[dateKey] || 0) + piasters / 100) * 100) / 100;
      }
    }

    const chartData = Object.entries(dailySalesMap).map(([date, revenue]) => ({
      date,
      revenue,
    }));

    return {
      totalSales30Days,
      totalPaidOrders30Days: paidOrdersCount30Days,
      totalOrders30Days: ordersCount30Days,
      totalCartSessions30Days: cartSessionsCount30Days,
      conversionRatePercent,
      top10Products,
      chartData,
    };
  }
}
