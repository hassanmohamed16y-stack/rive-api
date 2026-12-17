-- Rollback for migration 20261106120000_order_paymob_order_id (manual, owner-run only).
-- Roll the application back first: the previous build does not read this column.
-- Data loss: only the stored Paymob order ids (a binding aid), nothing else.
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Order_paymobOrderId_key";
ALTER TABLE "Order" DROP COLUMN IF EXISTS "paymobOrderId";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261106120000_order_paymob_order_id';
COMMIT;
