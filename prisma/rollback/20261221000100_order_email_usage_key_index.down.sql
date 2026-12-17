-- Rollback for migration 20261221000100_order_email_usage_key_index (manual, owner-run only).
-- Data loss: none (an index holds no data of its own; the coupon count query only gets slower).
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "Order_customerEmailKey_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261221000100_order_email_usage_key_index';
COMMIT;
