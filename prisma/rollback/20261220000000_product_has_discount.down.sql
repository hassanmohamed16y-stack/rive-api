-- Rollback for migration 20261220000000_product_has_discount (manual, owner-run only). Roll back 20261220000100_product_has_discount_index FIRST.
-- Data loss: none (the column is computed from price / compareAtPrice and rebuilt by the forward migration).
-- Roll the application back first: this build filters on "hasDiscount" and fails without it.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Product" DROP COLUMN IF EXISTS "hasDiscount";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261220000000_product_has_discount';
COMMIT;
