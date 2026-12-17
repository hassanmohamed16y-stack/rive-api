-- Rollback for migration 20261214000000_meta_message_external_id (manual, owner-run only).
-- Data loss: the stored Meta message ids are dropped; messages themselves stay, but a redelivered event can duplicate again.
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "MetaMessage_externalId_key";
ALTER TABLE "MetaMessage" DROP COLUMN IF EXISTS "externalId";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261214000000_meta_message_external_id';
COMMIT;
