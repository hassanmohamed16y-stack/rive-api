-- Rollback for migration 20261118000000_guest_token_expiry (manual, owner-run only).
-- Roll the application back first (the new build reads this column). Data loss: only the expiry dates (the tokens themselves stay and
-- become non-expiring again, as before this migration).
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Order" DROP COLUMN IF EXISTS "guestAccessTokenExpiresAt";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261118000000_guest_token_expiry';
COMMIT;
