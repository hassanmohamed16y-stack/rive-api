-- Rollback for migration 20261208000000_agent_outbox_lease_token (manual, owner-run only).
-- Data loss: the lease tokens of rows being delivered right now (stop the dispatcher first; rows simply become claimable again).
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "AgentOutbox" DROP COLUMN IF EXISTS "leaseToken";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261208000000_agent_outbox_lease_token';
COMMIT;
