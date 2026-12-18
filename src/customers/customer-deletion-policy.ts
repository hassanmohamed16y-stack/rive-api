/**
 * RIV-REV-080/081/082/083/085/086: ONE policy for erasing a customer, shared by the direct admin delete and the
 * deletion-request approval, and by order creation (which takes the same customer-row lock).
 *
 * Lock order (always): User row  ->  Order / DataDeletionRequest rows. Order creation takes a SHARED lock on the
 * user row (many orders of one customer may run together); erasure takes an EXCLUSIVE lock. So an order either
 * commits before the erasure check (and the check sees it) or starts after the erasure and sees a deleted user.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { OrderStatus, Prisma, UserRole } from "../generated/prisma/client";

/**
 * Orders that still need fulfilment, payment resolution or refund handling. PAID is live (stock is still held and the
 * goods still have to ship); SHIPPED can still be refused/returned. Terminal states (DELIVERED, CANCELLED, REFUNDED,
 * EXPIRED) may be anonymised: the financial rows are kept, only the personal data on them is blanked.
 */
export const DELETION_BLOCKING_ORDER_STATUSES: readonly OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.PAID,
  OrderStatus.SHIPPED,
];

export const DELETION_BLOCKED_MESSAGE =
  "Cannot delete a customer who has orders that are still being processed (PENDING, CONFIRMED, PROCESSING, PAID, SHIPPED)";

interface LockedUser {
  id: string;
  role: string;
  isActive: boolean;
  isBlocked: boolean;
  deletedAt: Date | null;
}

type Tx = Prisma.TransactionClient;

async function lockUser(tx: Tx, userId: string, mode: "SHARE" | "UPDATE"): Promise<LockedUser | null> {
  // P2b-S1-011: never fail open. Without raw-query support (unit-test doubles) the account is still READ and checked
  // (no row lock); a client that can do neither refuses, so a missing capability can never skip the check.
  if (typeof (tx as { $queryRaw?: unknown }).$queryRaw !== "function") {
    const findUnique = (tx as { user?: { findUnique?: unknown } }).user?.findUnique;
    if (typeof findUnique !== "function") throw new Error("Cannot verify the customer account: no way to read it");
    return (await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, isActive: true, isBlocked: true, deletedAt: true },
    })) as LockedUser | null;
  }
  const rows =
    mode === "SHARE"
      ? await tx.$queryRaw<
          LockedUser[]
        >`SELECT "id","role","isActive","isBlocked","deletedAt" FROM "User" WHERE "id" = ${userId} FOR SHARE`
      : await tx.$queryRaw<
          LockedUser[]
        >`SELECT "id","role","isActive","isBlocked","deletedAt" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
  return rows[0] ?? null;
}

/** Order creation: lock the customer (shared) and re-check the account INSIDE the order transaction. */
export async function assertCustomerMayPlaceOrder(tx: Tx, userId: string): Promise<void> {
  const user = await lockUser(tx, userId, "SHARE");
  if (!user || user.deletedAt || !user.isActive || user.isBlocked) {
    // Same answer as an unauthenticated/invalid account: nothing about the account's state is revealed.
    throw new BadRequestException("This account can no longer place orders");
  }
}

/**
 * Erasure guard: exclusive customer lock, then re-check the account and its orders in the same transaction. Throws
 * before anything is anonymised, so a refusal leaves no partial change.
 */
export async function assertCustomerMayBeErased(tx: Tx, userId: string): Promise<void> {
  const locked = await lockUser(tx, userId, "UPDATE");
  if (!locked) throw new BadRequestException("Customer not found");
  if (locked.role !== UserRole.CUSTOMER)
    throw new BadRequestException("Admins or staff accounts cannot be blocked or deleted");
  if (locked.deletedAt) throw new ConflictException("This customer was already deleted");
  const active = await tx.order.count({
    where: { userId, status: { in: [...DELETION_BLOCKING_ORDER_STATUSES] } },
  });
  if (active > 0) throw new BadRequestException(DELETION_BLOCKED_MESSAGE);
}

/**
 * The irreversible part. Call ONLY after assertCustomerMayBeErased in the same transaction.
 *
 * P2-B-005 / P2b-S1-008: what is erased is decided by docs/PRIVACY_AND_RETENTION.md section 6 and proven by
 * customer-erasure.p3-4.db.integration.spec.ts, which scans every text/JSON column of the schema. In short: the
 * personal data goes everywhere (orders of the account AND finished guest orders placed with the account's verified
 * e-mail, their history/return/note free text, proof of payment, WhatsApp/Messenger copies, outbox events, the deletion
 * request's own free text); the money rows (amounts, status, dates, refunds) stay, and so does the AuditLog.
 */
export async function anonymizeCustomer(tx: Tx, userId: string, opts: { clearBlocked?: boolean } = {}): Promise<void> {
  const email = `anonymized_${userId}@deleted.local`;
  const before = await tx.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true } });
  const accountOrders = await tx.order.findMany({ where: { userId }, select: { id: true, shippingPhone: true } });
  // Guest orders placed with the account's (verified) e-mail belong to the same person. Unfinished ones are kept
  // until they finish: fulfilment still needs the address.
  const guestOrders =
    before?.email && before.emailVerifiedAt
      ? await tx.order.findMany({
          where: {
            userId: null,
            customerEmail: { equals: before.email, mode: "insensitive" },
            status: { notIn: [...DELETION_BLOCKING_ORDER_STATUSES] },
          },
          select: { id: true, shippingPhone: true },
        })
      : [];
  const orders = [...accountOrders, ...guestOrders];
  const orderIds = [...new Set(orders.map((o) => o.id))];
  const phones = [...new Set(orders.map((o) => o.shippingPhone).filter((p): p is string => !!p))];

  await tx.user.update({
    where: { id: userId },
    data: {
      fullName: "Anonymized User",
      email,
      passwordHash: `UNUSABLE_PASSWORD_HASH_${Math.random().toString(36).substring(2)}_${Date.now()}`,
      isActive: false,
      ...(opts.clearBlocked ? { isBlocked: false } : {}),
      deletedAt: new Date(),
      emailVerifiedAt: null,
      emailVerificationToken: null,
      passwordResetToken: null,
      passwordResetExpiresAt: null,
      emailVerificationExpiresAt: null,
      lockedUntil: null,
      failedLoginAttempts: 0,
    },
  });
  await tx.order.updateMany({
    where: { id: { in: orderIds } },
    data: {
      customerName: "Anonymized Customer",
      customerEmail: email,
      shippingPhone: null,
      shippingAddress: "Anonymized Address",
      shippingCity: null,
      shippingCountry: null,
      shippingZipCode: null,
      carrier: null,
      trackingNumber: null,
      trackingUrl: null,
      notes: null,
      paymentProofUrl: null,
      paymentProofAt: null,
      guestAccessTokenHash: null,
      guestAccessTokenExpiresAt: null,
    },
  });
  if (orderIds.length > 0) {
    await tx.orderStatusHistory.updateMany({ where: { orderId: { in: orderIds } }, data: { notes: null } });
    await tx.returnRequest.updateMany({
      where: { orderId: { in: orderIds } },
      data: {
        reason: "Redacted (customer erased)",
        note: null,
        receivedNote: null,
        inspectionNote: null,
        decisionNote: null,
      },
    });
    await tx.internalNote.deleteMany({ where: { entityType: "Order", entityId: { in: orderIds } } });
    await tx.notificationOutbox.updateMany({
      where: { orderId: { in: orderIds } },
      data: { lastError: null, resolvedNote: null },
    });
    await tx.guestSessionEntry.deleteMany({ where: { orderId: { in: orderIds } } });
    // Events already queued/delivered to the automation carry the name, phone and address of the order.
    for (const id of orderIds) {
      await tx.$executeRaw`DELETE FROM "AgentOutbox" WHERE "payload" @> ${JSON.stringify({ data: { order: { order_id: id } } })}::jsonb`;
    }
  }
  if (phones.length > 0) {
    await tx.whatsAppMessage.deleteMany({ where: { recipient: { in: phones } } });
  }
  await tx.dataDeletionRequest.updateMany({
    where: { userId },
    data: { reason: null, adminNotes: null },
  });
  await tx.refreshToken.deleteMany({ where: { userId } });
  await tx.wishlistItem.deleteMany({ where: { customerId: userId } });
  await tx.cartSession.deleteMany({ where: { customerId: userId } });
  await tx.review.updateMany({
    where: { customerId: userId },
    data: { customerId: null, authorName: "Anonymized User" },
  });
  await tx.referralCode.deleteMany({ where: { customerId: userId } });
  await tx.internalNote.updateMany({ where: { createdById: userId }, data: { createdById: null } });
  await tx.internalNote.deleteMany({ where: { entityType: "User", entityId: userId } });
  const conversations = await tx.metaConversation.findMany({ where: { userId }, select: { id: true } });
  if (conversations.length > 0) {
    await tx.metaMessage.updateMany({
      where: { conversationId: { in: conversations.map((c) => c.id) } },
      data: { text: "[redacted]", rawPayload: Prisma.DbNull },
    });
  }
  for (const c of conversations) {
    // The platform user id (Facebook/Instagram PSID) identifies the person; the row is kept without it.
    await tx.metaConversation.update({
      where: { id: c.id },
      data: {
        userId: null,
        platformUserId: `erased_${c.id}`,
        customerName: "Anonymized Customer",
        customerEmail: null,
        lastMessageText: null,
      },
    });
  }
}
