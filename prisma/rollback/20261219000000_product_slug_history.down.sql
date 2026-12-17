-- Rollback for migration 20261219000000_product_slug_history (manual, owner-run only).
-- Data loss: the remembered old slugs are deleted; old product links then answer 404 again. Products are not touched.
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "ProductSlugHistory";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261219000000_product_slug_history';
COMMIT;
