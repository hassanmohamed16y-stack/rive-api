-- Rollback for migration 20261222000000_admin_notification_read (manual, owner-run only).
-- Data loss: the "read" marks of single notifications (they show as unread again unless "mark all" was used). Notifications themselves are untouched.
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "AdminNotificationRead";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261222000000_admin_notification_read';
COMMIT;
