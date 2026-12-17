-- Rollback for migration 20261201000300_return_stock_restore (manual, owner-run only).
-- Roll the application back first (the new build reads these columns).
-- Data loss: the record of which units were put back on the shelf and when (the stock numbers themselves stay as they are now).
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "ReturnRequest" DROP COLUMN IF EXISTS "stockRestoredAt";
ALTER TABLE "OrderItem" DROP CONSTRAINT IF EXISTS "OrderItem_restockedQuantity_range";
ALTER TABLE "OrderItem" DROP COLUMN IF EXISTS "restockedQuantity";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261201000300_return_stock_restore';
COMMIT;
