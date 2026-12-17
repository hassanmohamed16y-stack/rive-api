-- Rollback for migration 20261203000000_whatsapp_message_recipient_created_idx (manual, owner-run only).
-- Data loss: none (index only); conversation listing becomes slower.
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "WhatsAppMessage_recipient_createdAt_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261203000000_whatsapp_message_recipient_created_idx';
COMMIT;
