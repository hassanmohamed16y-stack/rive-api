-- Rollback for migration 20261111000000_return_inspection_refund_link (manual, owner-run only).
-- Same statements as prisma/migrations/20261111000000_return_inspection_refund_link/rollback.sql, kept here with the
-- other rollbacks and wrapped in one transaction. Roll the application back first: the Phase 4C code needs these columns.
-- Data loss: receipt / inspection / decision notes and the refund -> return link recorded after the release.
-- Not reversible: nothing is deleted from "Refund" or "ReturnRequest" rows themselves. If "Refund"."returnRequestId" holds
-- links, take a copy first (COPY ... TO) because the column is dropped.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "ReturnRequest" DROP CONSTRAINT IF EXISTS "ReturnRequest_approved_after_inspection";
ALTER TABLE "ReturnRequest" DROP CONSTRAINT IF EXISTS "ReturnRequest_inspectionResult_check";
ALTER TABLE "ReturnRequest" DROP CONSTRAINT IF EXISTS "ReturnRequest_status_check";
ALTER TABLE "Refund" DROP CONSTRAINT IF EXISTS "Refund_returnRequestId_fkey";
DROP INDEX IF EXISTS "Refund_returnRequestId_idx";
ALTER TABLE "Refund" DROP COLUMN IF EXISTS "returnRequestId";
ALTER TABLE "ReturnRequest" DROP COLUMN IF EXISTS "receivedAt", DROP COLUMN IF EXISTS "receivedById",
  DROP COLUMN IF EXISTS "receivedNote", DROP COLUMN IF EXISTS "inspectedAt", DROP COLUMN IF EXISTS "inspectedById",
  DROP COLUMN IF EXISTS "inspectionResult", DROP COLUMN IF EXISTS "inspectionNote", DROP COLUMN IF EXISTS "decisionNote";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261111000000_return_inspection_refund_link';
COMMIT;
