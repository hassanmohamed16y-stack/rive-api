-- Rollback for migration 20261221000000_order_email_usage_key (manual, owner-run only).
-- Data loss: the stored e-mail keys; the per-customer coupon check falls back to the phone number (and the plain e-mail match) only.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Order" DROP COLUMN IF EXISTS "customerEmailKey";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261221000000_order_email_usage_key';
COMMIT;
