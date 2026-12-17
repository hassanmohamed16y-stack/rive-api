-- F-04: durable refund lifecycle. One "Refund" row per refund attempt; the AuditLog refund
-- journal (payment.refund_*) is kept and still written. Additive: no existing table changes.
-- lock_timeout: fail fast instead of blocking writers. On timeout nothing is changed; retry with
--   prisma migrate resolve --rolled-back 20261106130000_refund_lifecycle && prisma migrate deploy
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'PROCESSING', 'CONFIRMED', 'FAILED', 'UNKNOWN');

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "amountCents" INTEGER NOT NULL,
    "paymobTransactionId" TEXT NOT NULL,
    "paymobRefundId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "requestedById" TEXT,
    "failureReason" TEXT,
    "processingAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Refund_amountCents_positive" CHECK ("amountCents" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "Refund_paymobRefundId_key" ON "Refund"("paymobRefundId");
CREATE UNIQUE INDEX "Refund_idempotencyKey_key" ON "Refund"("idempotencyKey");
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");
CREATE INDEX "Refund_status_updatedAt_idx" ON "Refund"("status", "updatedAt");

-- At most one active refund per order. FAILED attempts do not count, so a refund Paymob
-- rejected can be retried. Partial index: not expressible in schema.prisma.
CREATE UNIQUE INDEX "Refund_one_active_per_order" ON "Refund"("orderId")
    WHERE "status" IN ('PENDING', 'PROCESSING', 'CONFIRMED', 'UNKNOWN');

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill (idempotent): one row for each REFUNDED order whose refund was journalled by the
-- Phase 2A code (AuditLog payment.refund_*). Latest entry decides the state:
--   confirmed -> CONFIRMED; unconfirmed or claimed (no answer recorded) -> UNKNOWN.
-- Orders refunded before the journal existed get no row (legacy; nothing to reconcile).
-- Keyed on "legacy:<claimed AuditLog id>", so re-running inserts nothing.
-- BACKFILL-BEGIN
INSERT INTO "Refund" ("id", "orderId", "status", "amountCents", "paymobTransactionId", "paymobRefundId",
                      "idempotencyKey", "failureReason", "completedAt", "createdAt", "updatedAt")
SELECT 'legacy_' || c.id,
       o.id,
       CASE l.action WHEN 'payment.refund_confirmed' THEN 'CONFIRMED' ELSE 'UNKNOWN' END::"RefundStatus",
       COALESCE(NULLIF(c.changes ->> 'amount_cents', '')::int, ROUND(o."totalAmount" * 100)::int),
       COALESCE(c.changes ->> 'transactionId', o."paymobTransactionId", ''),
       CASE l.action WHEN 'payment.refund_confirmed' THEN NULLIF(l.changes ->> 'paymobRefundId', '') END,
       'legacy:' || c.id,
       CASE l.action WHEN 'payment.refund_confirmed' THEN NULL ELSE 'backfilled from journal: ' || l.action END,
       CASE l.action WHEN 'payment.refund_confirmed' THEN l."createdAt" END,
       c."createdAt",
       CURRENT_TIMESTAMP
FROM "Order" o
JOIN LATERAL (
    SELECT a.id, a.changes, a."createdAt" FROM "AuditLog" a
    WHERE a."entityType" = 'Order' AND a."entityId" = o.id AND a.action = 'payment.refund_claimed'
    ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
) c ON true
JOIN LATERAL (
    SELECT a.action, a.changes, a."createdAt" FROM "AuditLog" a
    WHERE a."entityType" = 'Order' AND a."entityId" = o.id
      AND a.action IN ('payment.refund_claimed', 'payment.refund_confirmed', 'payment.refund_released', 'payment.refund_unconfirmed')
    ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
) l ON true
WHERE o.status = 'REFUNDED'
  AND l.action <> 'payment.refund_released'
  AND COALESCE(NULLIF(c.changes ->> 'amount_cents', '')::int, ROUND(o."totalAmount" * 100)::int) > 0
  AND NOT EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = o.id AND r."status" IN ('PENDING', 'PROCESSING', 'CONFIRMED', 'UNKNOWN'))
ON CONFLICT ("idempotencyKey") DO NOTHING;
-- BACKFILL-END
