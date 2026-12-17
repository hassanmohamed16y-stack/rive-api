-- Rollback for migration 20261217000000_order_meta_capi_rejected (manual, owner-run only).
-- Data loss: the "refused by Meta" marks; refused orders would be retried again every sweep until they are 7 days old.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Order" DROP COLUMN IF EXISTS "metaPurchaseRejectedAt";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261217000000_order_meta_capi_rejected';
COMMIT;
