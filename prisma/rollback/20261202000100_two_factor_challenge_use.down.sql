-- Rollback for migration 20261202000100_two_factor_challenge_use (manual, owner-run only).
-- Data loss: the list of already-used 2FA challenge ids (each is valid for 5 minutes only, so nothing durable is lost).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "TwoFactorChallengeUse";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261202000100_two_factor_challenge_use';
COMMIT;
