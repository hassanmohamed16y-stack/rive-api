-- RIV-REV-001 / RIV-REV-002: an Idempotency-Key is CLAIMED atomically before any side effect runs, and it is bound to a
-- fingerprint of the request. Existing rows are completed requests (state COMPLETED, no fingerprint, so they keep
-- matching by endpoint only).
ALTER TABLE "AgentRequest" ADD COLUMN "requestHash" TEXT;
ALTER TABLE "AgentRequest" ADD COLUMN "state" TEXT NOT NULL DEFAULT 'COMPLETED';
ALTER TABLE "AgentRequest" ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);
ALTER TABLE "AgentRequest" ADD CONSTRAINT "AgentRequest_state_check" CHECK ("state" IN ('IN_PROGRESS', 'COMPLETED'));
