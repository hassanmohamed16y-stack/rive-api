-- Rollback for migration 20261211000000_partial_refund_by_items (manual, owner-run only).
-- Data loss: none. But the old unique index cannot be rebuilt while an order has more than one CONFIRMED
-- refund (partial refunds): the CREATE below then fails and the transaction rolls back. Resolve those orders first.
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Refund_one_inflight_per_order";
DROP INDEX IF EXISTS "Refund_one_confirmed_per_return";
CREATE UNIQUE INDEX IF NOT EXISTS "Refund_one_active_per_order" ON "Refund"("orderId")
    WHERE "status" IN ('PENDING', 'PROCESSING', 'CONFIRMED', 'UNKNOWN');
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261211000000_partial_refund_by_items';
COMMIT;
