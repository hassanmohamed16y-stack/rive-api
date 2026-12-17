-- Rollback for migration 20261218000000_product_search_text (manual, owner-run only). Roll back 20261218000100_product_search_text_index FIRST.
-- Data loss: none (the column is computed from name / description / shortDescription and rebuilt by the forward migration).
-- Roll the application back first: this build's product search reads "searchText" and fails without it.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Product" DROP COLUMN IF EXISTS "searchText";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261218000000_product_search_text';
COMMIT;
