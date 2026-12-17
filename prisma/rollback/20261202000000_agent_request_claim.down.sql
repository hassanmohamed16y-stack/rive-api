-- Rollback for migration 20261202000000_agent_request_claim (manual, owner-run only).
-- Data loss: the claim state, fingerprint and lease of idempotency rows (completed responses are kept).
-- In-progress rows would be left behind as completed rows with an empty response: run only while no agent request is in flight.
SET lock_timeout = '5s';
BEGIN;
DELETE FROM "AgentRequest" WHERE "state" = 'IN_PROGRESS';
ALTER TABLE "AgentRequest" DROP CONSTRAINT IF EXISTS "AgentRequest_state_check";
ALTER TABLE "AgentRequest" DROP COLUMN IF EXISTS "leaseExpiresAt";
ALTER TABLE "AgentRequest" DROP COLUMN IF EXISTS "state";
ALTER TABLE "AgentRequest" DROP COLUMN IF EXISTS "requestHash";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261202000000_agent_request_claim';
COMMIT;
