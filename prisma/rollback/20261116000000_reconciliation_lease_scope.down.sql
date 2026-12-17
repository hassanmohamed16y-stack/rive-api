-- Rollback for migration 20261116000000_reconciliation_lease_scope (manual, owner-run only).
-- Roll the application back first: the new build needs both objects.
-- Data loss: the scan checkpoints (every scope restarts from the beginning of its window) and the lock generation counter
-- (the previous build does not use it). No order, payment or refund data is touched.
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "ReconciliationCheckpoint";
ALTER TABLE "ReconciliationState" DROP COLUMN IF EXISTS "lockGeneration";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261116000000_reconciliation_lease_scope';
COMMIT;
