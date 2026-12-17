-- Rollback for migration 20261209000000_data_deletion_one_pending (manual, owner-run only). Data loss: none (an index is dropped).
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "DataDeletionRequest_userId_pending_key";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261209000000_data_deletion_one_pending';
COMMIT;
