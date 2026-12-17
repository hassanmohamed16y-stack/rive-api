-- Rollback for migration 20261117000000_notification_outbox (manual, owner-run only).
-- Roll the application back first: the new build writes to this table in its payment-repair transactions.
-- Data loss: the queue and the delivery state of every queued notification (PENDING rows are simply never sent; SENT / FAILED / UNKNOWN
-- history is lost). Before dropping, list what is still waiting or unresolved so a person can handle it:
--   SELECT "orderId", "type", "status", "lastError" FROM "NotificationOutbox" WHERE "status" IN ('PENDING', 'SENDING', 'FAILED', 'UNKNOWN');
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "NotificationOutbox";
DROP TYPE IF EXISTS "NotificationOutboxStatus";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261117000000_notification_outbox';
COMMIT;
