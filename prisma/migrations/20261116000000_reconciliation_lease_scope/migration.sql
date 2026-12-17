-- Reconciliation lease fencing and per-scope checkpoints (campaign 2: N-2 / F-09, N-5).
-- Forward-only and additive: it does not edit 20261115000000_reconciliation_state, so that file keeps the checksum it had.
SET lock_timeout = '5s';

ALTER TABLE "ReconciliationState" ADD COLUMN "lockGeneration" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "ReconciliationCheckpoint" (
    "scopeKey" TEXT NOT NULL,
    "cursorCreatedAt" TIMESTAMP(3),
    "cursorId" TEXT,
    "lastCompletedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReconciliationCheckpoint_pkey" PRIMARY KEY ("scopeKey")
);
