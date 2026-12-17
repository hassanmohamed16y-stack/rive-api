-- Rollback for migration 20261209010000_guest_session_entries (manual, owner-run only).
-- Data loss: guest browsers lose their server-side order access (customers can still reach orders via the order-lookup flow).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "GuestSessionEntry";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261209010000_guest_session_entries';
COMMIT;
