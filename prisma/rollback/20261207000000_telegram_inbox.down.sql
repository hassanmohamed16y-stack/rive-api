-- Rollback for migration 20261207000000_telegram_inbox (manual, owner-run only).
-- Data loss: the stored inbound Telegram updates (pending ones are never processed; done/dead history is lost).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "TelegramInboxUpdate";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261207000000_telegram_inbox';
COMMIT;
