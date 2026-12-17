import { Injectable } from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import { buildPaginationMeta, PaginationInput, resolvePagination } from "../common/utils/pagination";
import { PrismaService } from "../prisma/prisma.service";
import { SyncCartDto } from "./dto/sync-cart.dto";

@Injectable()
export class CartSessionsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Public route: a cart is only updated by whoever owns it (the same account, or a guest for a
   * guest cart). A known session id alone can no longer overwrite someone's cart or move it to
   * another account; the caller just gets a new cart. Only the id is returned.
   */
  async syncCart(dto: SyncCartDto, customerId?: string) {
    const owner = customerId ?? null;
    const select = { id: true, lastActivityAt: true } as const;
    if (dto.sessionId) {
      const updated = await this.prisma.cartSession.updateMany({
        where: { id: dto.sessionId, customerId: owner },
        data: {
          items: dto.items as unknown as Prisma.InputJsonValue,
          lastActivityAt: new Date(),
        },
      });
      if (updated.count === 1) {
        return this.prisma.cartSession.findUniqueOrThrow({ where: { id: dto.sessionId }, select });
      }
    }

    return this.prisma.cartSession.create({
      data: {
        customerId: owner,
        items: dto.items as unknown as Prisma.InputJsonValue,
        lastActivityAt: new Date(),
      },
      select,
    });
  }

  /** P2-E-002: carts not touched for 30 days are deleted (run daily by the internal cron job). */
  async purgeStaleCarts(now = new Date()): Promise<{ deleted: number }> {
    const result = await this.prisma.cartSession.deleteMany({
      where: { lastActivityAt: { lt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) } },
    });
    return { deleted: result.count };
  }

  async getAbandonedCarts(inactivityMinutes = 30, pagination?: PaginationInput) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const cutoffDate = new Date(Date.now() - inactivityMinutes * 60 * 1000);

    const where = {
      lastActivityAt: { lte: cutoffDate },
    };

    const [data, total] = await Promise.all([
      this.prisma.cartSession.findMany({
        where,
        include: {
          customer: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
        },
        orderBy: { lastActivityAt: "desc" },
        skip,
        take,
      }),
      this.prisma.cartSession.count({ where }),
    ]);

    // Phone from the customer's latest order, so the team can message them (wa.me).
    const customerIds = [...new Set(data.map((c) => c.customerId).filter((id): id is string => Boolean(id)))];
    const phones = new Map<string, string>();
    if (customerIds.length > 0) {
      const orders = await this.prisma.order
        .findMany({
          where: { userId: { in: customerIds }, shippingPhone: { not: null } },
          orderBy: { createdAt: "desc" },
          select: { userId: true, shippingPhone: true },
          take: 500,
        })
        .catch(() => []);
      for (const o of orders) {
        if (o.userId && o.shippingPhone && !phones.has(o.userId)) phones.set(o.userId, o.shippingPhone);
      }
    }
    const enriched = data.map((cart) => ({
      ...cart,
      customerPhone: cart.customerId ? (phones.get(cart.customerId) ?? null) : null,
    }));

    return { data: enriched, meta: buildPaginationMeta(page, limit, total) };
  }
}
