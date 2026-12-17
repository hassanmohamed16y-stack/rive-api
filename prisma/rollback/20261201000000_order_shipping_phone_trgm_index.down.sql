-- Rollback for migration 20261201000000_order_shipping_phone_trgm_index (manual, owner-run only).
-- Data loss: none (an index holds no data of its own; queries only get slower again).
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Order_shippingPhone_trgm_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261201000000_order_shipping_phone_trgm_index';
COMMIT;
