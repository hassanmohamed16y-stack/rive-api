-- Rollback for migration 20261224000100_order_updated_by_index (manual, owner-run only).
-- Data loss: none (an index holds no data of its own).
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Order_updatedById_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261224000100_order_updated_by_index';
COMMIT;
