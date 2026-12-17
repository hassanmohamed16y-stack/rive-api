-- P3-8 / 2c-M-01: the two ReturnRequest CHECK constraints from 20261111000000 were created NOT VALID, so rows written before
-- them were never checked. Validate each one ONLY when no row violates it; otherwise leave it NOT VALID and say so.
-- Safe on existing data (never fails the deploy, never modifies or deletes a row) and re-runnable (an already validated
-- constraint is skipped). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock, so reads and writes continue.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ReturnRequest_status_check' AND NOT convalidated) THEN
    IF NOT EXISTS (
      SELECT 1 FROM "ReturnRequest"
      WHERE "status" NOT IN ('REQUESTED', 'RECEIVED', 'INSPECTED', 'APPROVED', 'REJECTED', 'CLOSED')
    ) THEN
      ALTER TABLE "ReturnRequest" VALIDATE CONSTRAINT "ReturnRequest_status_check";
    ELSE
      RAISE NOTICE 'ReturnRequest_status_check left NOT VALID: rows with an unknown status exist (see prisma/preflight/20261111000000_return_request_status.preflight.sql)';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ReturnRequest_approved_after_inspection' AND NOT convalidated) THEN
    IF NOT EXISTS (
      SELECT 1 FROM "ReturnRequest"
      WHERE "status" = 'APPROVED'
        AND NOT ("receivedAt" IS NOT NULL AND "inspectedAt" IS NOT NULL AND "inspectionResult" = 'PASSED' AND "decidedAt" IS NOT NULL)
    ) THEN
      ALTER TABLE "ReturnRequest" VALIDATE CONSTRAINT "ReturnRequest_approved_after_inspection";
    ELSE
      RAISE NOTICE 'ReturnRequest_approved_after_inspection left NOT VALID: APPROVED rows without a passed inspection exist';
    END IF;
  END IF;
END
$$;
