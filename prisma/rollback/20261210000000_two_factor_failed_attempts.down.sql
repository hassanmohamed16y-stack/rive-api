-- Rollback for migration 20261210000000_two_factor_failed_attempts (manual, owner-run only).
-- Data loss: the count of wrong second-factor attempts is forgotten (a locked account stays locked via "lockedUntil").
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "User" DROP COLUMN IF EXISTS "twoFactorFailedAttempts";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261210000000_two_factor_failed_attempts';
COMMIT;
