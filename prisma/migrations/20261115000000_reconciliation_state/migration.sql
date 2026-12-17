-- F-09 / F-03: lease lock and scan checkpoint for Paymob reconciliation.
-- Additive only: a new table, no existing table is touched, so the previous build keeps working.
SET lock_timeout = '5s';

CREATE TABLE "ReconciliationState" (
    "id" TEXT NOT NULL,
    "lockToken" TEXT,
    "lockedAt" TIMESTAMP(3),
    "lockedUntil" TIMESTAMP(3),
    "cursorCreatedAt" TIMESTAMP(3),
    "cursorId" TEXT,
    "lastCompletedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReconciliationState_pkey" PRIMARY KEY ("id")
);
