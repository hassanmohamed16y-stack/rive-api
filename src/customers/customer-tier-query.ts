import { Prisma } from "../generated/prisma/client";
import { CUSTOMER_TIER_THRESHOLDS, CustomerTier } from "./customers.constants";

/**
 * RIV-REV-003: the customer tier filter runs in the DATABASE. It used to load every customer with all of their orders into
 * memory, filter there and slice the page. The definition of "spent" is the SAME as customerTotalSpent() (the ONE revenue definition,
 * financial-policy.ts): paid orders that are not CANCELLED / EXPIRED / REFUNDED, minus their CONFIRMED refunds; the thresholds come
 * from CUSTOMER_TIER_THRESHOLDS.
 */
export interface TierQueryDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface TierQueryOptions {
  tier: CustomerTier;
  search?: string;
  createdFrom?: Date;
  createdTo?: Date;
  skip: number;
  take: number;
}

const bounds = (tier: CustomerTier): { min: number; max: number | null } => {
  if (tier === "VIP") return { min: CUSTOMER_TIER_THRESHOLDS.VIP, max: null };
  if (tier === "REGULAR") return { min: CUSTOMER_TIER_THRESHOLDS.REGULAR, max: CUSTOMER_TIER_THRESHOLDS.VIP };
  return { min: Number.NEGATIVE_INFINITY, max: CUSTOMER_TIER_THRESHOLDS.REGULAR };
};

export async function queryCustomerIdsByTier(
  db: TierQueryDb,
  opts: TierQueryOptions,
): Promise<{ ids: string[]; total: number }> {
  const { min, max } = bounds(opts.tier);
  const search = opts.search?.trim();
  const like = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;

  const conditions: Prisma.Sql[] = [Prisma.sql`u."role" = 'CUSTOMER'::"UserRole"`];
  if (like) conditions.push(Prisma.sql`(u."fullName" ILIKE ${like} OR u."email" ILIKE ${like})`);
  if (opts.createdFrom) conditions.push(Prisma.sql`u."createdAt" >= ${opts.createdFrom}`);
  if (opts.createdTo) conditions.push(Prisma.sql`u."createdAt" <= ${opts.createdTo}`);
  if (Number.isFinite(min)) conditions.push(Prisma.sql`COALESCE(s.spent, 0) >= ${min}`);
  if (max !== null) conditions.push(Prisma.sql`COALESCE(s.spent, 0) < ${max}`);
  const whereSql = Prisma.join(conditions, " AND ");

  const base = Prisma.sql`
    FROM "User" u
    LEFT JOIN (
      SELECT o."userId",
             SUM(o."totalAmount" - LEAST(COALESCE(r.refunded, 0)::numeric / 100, o."totalAmount")) AS spent
      FROM "Order" o
      LEFT JOIN (
        SELECT f."orderId", SUM(f."amountCents") AS refunded
        FROM "Refund" f
        WHERE f."status" = 'CONFIRMED'::"RefundStatus"
        GROUP BY f."orderId"
      ) r ON r."orderId" = o."id"
      WHERE o."userId" IS NOT NULL
        AND o."paymentStatus" = 'PAID'::"PaymentStatus"
        AND o."status" NOT IN ('CANCELLED'::"OrderStatus", 'EXPIRED'::"OrderStatus", 'REFUNDED'::"OrderStatus")
      GROUP BY o."userId"
    ) s ON s."userId" = u."id"
    WHERE ${whereSql}`;

  const [rows, counted] = await Promise.all([
    db.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT u."id" ${base} ORDER BY u."createdAt" DESC, u."id" DESC LIMIT ${opts.take} OFFSET ${opts.skip}`,
    ),
    db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT COUNT(*)::bigint AS n ${base}`),
  ]);
  return { ids: rows.map((r) => r.id), total: Number(counted[0]?.n ?? 0) };
}
