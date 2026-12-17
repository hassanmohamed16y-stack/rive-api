-- Manual rollback of 20261111000000_return_inspection_refund_link (not run by Prisma).
-- Run in one transaction (psql -1 -f rollback.sql). It also removes the migration's row from
-- _prisma_migrations, so a later `prisma migrate deploy` applies it again. Data in the new
-- columns (receipt / inspection / decision notes, refund -> return link) is lost. Deploy the
-- backend version without Phase 4C first: the Phase 4C code needs these columns.
SET lock_timeout = '5s';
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
