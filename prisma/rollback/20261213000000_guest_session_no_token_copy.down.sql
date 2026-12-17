-- Rollback for migration 20261213000000_guest_session_no_token_copy (manual, owner-run only).
-- Data loss: the access-token copies erased by the migration are NOT restored (each order still holds its own token),
-- and the session rows removed because their order no longer existed are not restored. Rows without a token cannot be
-- given the NOT NULL back, so that part is left as it is.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "GuestSessionEntry" DROP CONSTRAINT IF EXISTS "GuestSessionEntry_orderId_fkey";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261213000000_guest_session_no_token_copy';
COMMIT;
