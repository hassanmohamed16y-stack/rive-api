-- Rollback for migration 20261216000000_order_meta_capi (manual, owner-run only).
-- Data loss: the ads-consent flag and the "already sent to Meta" marks. Turn META_CAPI_ENABLED off first, or paid orders could be sent twice after a re-apply.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Order" DROP COLUMN IF EXISTS "metaPurchaseSentAt";
ALTER TABLE "Order" DROP COLUMN IF EXISTS "metaPurchaseAttemptAt";
ALTER TABLE "Order" DROP COLUMN IF EXISTS "adsConsent";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261216000000_order_meta_capi';
COMMIT;
