-- Phase 4C: a card order that was SHIPPED or DELIVERED is refunded only after its return was
-- received, inspected and approved. Additive: new nullable columns, one nullable FK, CHECK
-- constraints. No existing row is changed.
-- lock_timeout: fail fast instead of blocking writers. On timeout nothing is changed; retry with
--   prisma migrate resolve --rolled-back 20261111000000_return_inspection_refund_link && prisma migrate deploy
-- Rollback (manual, if needed): rollback.sql next to this file (psql -1 -f rollback.sql).
SET lock_timeout = '5s';

-- AlterTable: receipt, inspection and decision of a return (who / when / note)
ALTER TABLE "ReturnRequest" ADD COLUMN "receivedAt" TIMESTAMP(3),
ADD COLUMN "receivedById" TEXT,
ADD COLUMN "receivedNote" TEXT,
ADD COLUMN "inspectedAt" TIMESTAMP(3),
ADD COLUMN "inspectedById" TEXT,
ADD COLUMN "inspectionResult" TEXT,
ADD COLUMN "inspectionNote" TEXT,
ADD COLUMN "decisionNote" TEXT;

-- AlterTable: the approved return that allowed a refund
ALTER TABLE "Refund" ADD COLUMN "returnRequestId" TEXT;

-- CreateIndex
CREATE INDEX "Refund_returnRequestId_idx" ON "Refund"("returnRequestId");

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_returnRequestId_fkey" FOREIGN KEY ("returnRequestId") REFERENCES "ReturnRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Known values only (every value the old code wrote is in this list, so existing rows pass).
-- F-07: NOT VALID, so adding it never scans (and never fails on) rows written before this migration. It is enforced for
-- every INSERT and UPDATE from the moment it exists, so no new row can carry another status. Historical statuses written
-- by earlier builds were REQUESTED / APPROVED / RECEIVED / REJECTED / CLOSED (RETURN_TRANSITIONS of the previous
-- returns.service), all inside this list, but production data is not assumed clean: run
-- prisma/preflight/20261111000000_return_request_status.preflight.sql (read-only) before deploying, and after any cleanup
-- validate with prisma/preflight/20261111000000_return_request_status.validate.sql.
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_status_check"
    CHECK ("status" IN ('REQUESTED', 'RECEIVED', 'INSPECTED', 'APPROVED', 'REJECTED', 'CLOSED')) NOT VALID;
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_inspectionResult_check"
    CHECK ("inspectionResult" IS NULL OR "inspectionResult" IN ('PASSED', 'FAILED'));

-- A return can be APPROVED only after the goods came back and passed inspection. NOT VALID: rows
-- approved by the old flow (approval before receipt) are left as they are and are not checked;
-- every new or updated row is. Those old rows never authorize a refund (the backend requires
-- receivedAt and a PASSED inspection as well).
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_approved_after_inspection"
    CHECK ("status" <> 'APPROVED' OR ("receivedAt" IS NOT NULL AND "inspectedAt" IS NOT NULL AND "inspectionResult" = 'PASSED' AND "decidedAt" IS NOT NULL))
    NOT VALID;
