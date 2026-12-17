-- Rollback for migration 20261222000200_visit_counter (manual, owner-run only).
-- Data loss: every stored visit count. Orders, customers and everything else are untouched; the dashboard visit card shows "no data".
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "VisitDedup";
DROP TABLE IF EXISTS "VisitDailyTotals";
DROP TABLE IF EXISTS "VisitDaily";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261222000200_visit_counter';
COMMIT;
