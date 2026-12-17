-- Rollback for migration 20261207000200_referral_code_unique_customer (manual, owner-run only).
-- Data loss: none (an index is replaced by the old non-unique one).
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "ReferralCode_customerId_key";
CREATE INDEX IF NOT EXISTS "ReferralCode_customerId_idx" ON "ReferralCode"("customerId");
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261207000200_referral_code_unique_customer';
COMMIT;
