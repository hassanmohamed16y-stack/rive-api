-- Rollback for migration 20261212000000_login_lock_per_ip (manual, owner-run only).
-- Data loss: the per-address wrong-password counters and locks are forgotten (the account's own lock in "User"."lockedUntil" is untouched).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "LoginLock";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261212000000_login_lock_per_ip';
COMMIT;
