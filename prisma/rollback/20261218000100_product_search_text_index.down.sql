-- Rollback for migration 20261218000100_product_search_text_index (manual, owner-run only).
-- Data loss: none (an index only). Searches become slow again (a scan of every product) but stay correct.
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Product_searchText_trgm_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261218000100_product_search_text_index';
COMMIT;
