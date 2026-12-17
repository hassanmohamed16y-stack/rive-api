-- Rollback for migration 20261220000100_product_has_discount_index (manual, owner-run only).
-- Data loss: none (an index only). The "on sale" list becomes slower, not wrong.
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Product_hasDiscount_live_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261220000100_product_has_discount_index';
COMMIT;
