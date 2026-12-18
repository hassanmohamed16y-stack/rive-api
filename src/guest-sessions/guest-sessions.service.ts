import { BadRequestException, Injectable, UnauthorizedException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { isOrderOwnedByActor } from "../common/utils/order-ownership";
import { GUEST_SESSION_ID, hashSessionId } from "./guest-session-id";

export { hashSessionId };

/** RIV-REV-090. Opaque browser session id -> the orders that browser may open. */
export const MAX_GUEST_SESSION_ENTRIES = 10;
export const GUEST_SESSION_TTL_DAYS = 30;

/** What a browser session may open. No token is returned: the order is opened by sending the same X-Guest-Session header. */
export interface GuestSessionEntryView {
  orderNumber: string;
  orderId: string;
}

@Injectable()
export class GuestSessionsService {
  constructor(private readonly prisma: PrismaService) {}

  private hashOf(sessionId: string | undefined): string {
    if (!sessionId || !GUEST_SESSION_ID.test(sessionId)) throw new BadRequestException("Invalid guest session");
    return hashSessionId(sessionId);
  }

  /**
   * Adds (or refreshes) one order for this browser session. The token is verified against the order first - nothing unverified is
   * stored. The write is serialised per session by a transaction-scoped advisory lock, so two orders created at the same moment
   * from the same browser can never overwrite each other: both rows exist afterwards, and only the newest MAX entries are kept.
   */
  async append(
    sessionId: string | undefined,
    orderNumber: string,
    token: string,
    now: Date = new Date(),
  ): Promise<{ count: number }> {
    const sessionHash = this.hashOf(sessionId);
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      select: { id: true, userId: true, guestAccessTokenHash: true, guestAccessTokenExpiresAt: true },
    });
    if (!order || !isOrderOwnedByActor(order, { guestAccessToken: token }, now))
      throw new UnauthorizedException("Invalid order access");
    const sessionExpiry = new Date(now.getTime() + GUEST_SESSION_TTL_DAYS * 86_400_000);
    const expiresAt =
      order.guestAccessTokenExpiresAt && order.guestAccessTokenExpiresAt < sessionExpiry
        ? order.guestAccessTokenExpiresAt
        : sessionExpiry;

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${sessionHash}, 0))`;
      await tx.guestSessionEntry.deleteMany({ where: { sessionHash, expiresAt: { lte: now } } });
      await tx.guestSessionEntry.upsert({
        where: { sessionHash_orderNumber: { sessionHash, orderNumber } },
        create: { sessionHash, orderNumber, orderId: order.id, expiresAt, createdAt: now },
        update: { orderId: order.id, expiresAt, createdAt: now },
      });
      const surplus = await tx.guestSessionEntry.findMany({
        where: { sessionHash },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: MAX_GUEST_SESSION_ENTRIES,
        select: { id: true },
      });
      if (surplus.length) await tx.guestSessionEntry.deleteMany({ where: { id: { in: surplus.map((s) => s.id) } } });
      return { count: await tx.guestSessionEntry.count({ where: { sessionHash } }) };
    });
  }

  /** The live (unexpired) entries of this browser session, newest first. An unknown session simply has none. */
  async list(sessionId: string | undefined, now: Date = new Date()): Promise<GuestSessionEntryView[]> {
    const sessionHash = this.hashOf(sessionId);
    const rows = await this.prisma.guestSessionEntry.findMany({
      where: { sessionHash, expiresAt: { gt: now } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: MAX_GUEST_SESSION_ENTRIES,
      select: {
        orderNumber: true,
        orderId: true,
        order: { select: { guestAccessTokenHash: true, guestAccessTokenExpiresAt: true } },
      },
    });
    // No token is kept or returned (only its hash exists); an order whose token expired or was removed is left out of the list.
    return rows.flatMap((r) =>
      r.order.guestAccessTokenHash && !!r.order.guestAccessTokenExpiresAt && r.order.guestAccessTokenExpiresAt > now
        ? [{ orderNumber: r.orderNumber, orderId: r.orderId }]
        : [],
    );
  }

  /** Daily purge (internal cron job): every expired entry of every session. */
  async purgeExpired(now: Date = new Date()): Promise<{ deleted: number }> {
    const r = await this.prisma.guestSessionEntry.deleteMany({ where: { expiresAt: { lte: now } } });
    return { deleted: r.count };
  }

  async clear(
    sessionId: string | undefined,
    orderNumber?: string,
    now: Date = new Date(),
  ): Promise<{ cleared: number; remaining: number }> {
    const sessionHash = this.hashOf(sessionId);
    const r = await this.prisma.guestSessionEntry.deleteMany({
      where: { sessionHash, ...(orderNumber ? { orderNumber } : {}) },
    });
    return {
      cleared: r.count,
      remaining: await this.prisma.guestSessionEntry.count({ where: { sessionHash, expiresAt: { gt: now } } }),
    };
  }
}
