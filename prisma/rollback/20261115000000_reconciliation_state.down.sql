-- Rollback for migration 20261115000000_reconciliation_state (manual, owner-run only).
-- Roll the application back first: the new build takes its reconciliation lock from this table.
-- Data loss: only the lock row and the scan checkpoint; both are rebuilt automatically (the next
-- scan starts from the beginning of its window). No order, payment or refund data is touched.
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "ReconciliationState";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261115000000_reconciliation_state';
COMMIT;
