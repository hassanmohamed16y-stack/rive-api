-- Rollback for migration 20261207000100_push_delivery (manual, owner-run only).
-- Data loss: the per-device delivery state of Web Push notifications (the notifications themselves are untouched).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "PushDelivery";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261207000100_push_delivery';
COMMIT;
