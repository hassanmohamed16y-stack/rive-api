-- Rollback for migration 20261222000100_low_stock_alert_state (manual, owner-run only).
-- Data loss: the memory of which variants were already announced (the next run would announce every low variant again once).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "LowStockAlertState";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261222000100_low_stock_alert_state';
COMMIT;
