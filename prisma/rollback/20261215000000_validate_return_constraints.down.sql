-- Rollback for migration 20261215000000_validate_return_constraints (manual, owner-run only).
-- Data loss: none (nothing is lost; validation only recorded that the existing rows pass). This puts both constraints back to NOT VALID
-- (drop + re-add with the same definition as 20261111000000).
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "ReturnRequest" DROP CONSTRAINT IF EXISTS "ReturnRequest_status_check";
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_status_check"
    CHECK ("status" IN ('REQUESTED', 'RECEIVED', 'INSPECTED', 'APPROVED', 'REJECTED', 'CLOSED')) NOT VALID;
ALTER TABLE "ReturnRequest" DROP CONSTRAINT IF EXISTS "ReturnRequest_approved_after_inspection";
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_approved_after_inspection"
    CHECK ("status" <> 'APPROVED' OR ("receivedAt" IS NOT NULL AND "inspectedAt" IS NOT NULL AND "inspectionResult" = 'PASSED' AND "decidedAt" IS NOT NULL))
    NOT VALID;
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261215000000_validate_return_constraints';
COMMIT;
