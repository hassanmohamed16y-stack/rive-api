-- Run ONLY after the preflight shows no row with a disallowed status (section 2 empty), or after the owner fixed those rows.
-- VALIDATE CONSTRAINT scans the table with a light lock (it does not block reads or writes) and fails, changing nothing,
-- if any row still violates the constraint.
SET lock_timeout = '5s';
ALTER TABLE "ReturnRequest" VALIDATE CONSTRAINT "ReturnRequest_status_check";
-- ReturnRequest_approved_after_inspection is validated separately and only when no pre-inspection APPROVED row remains
-- (preflight section 3 empty); otherwise leave it NOT VALID.
-- ALTER TABLE "ReturnRequest" VALIDATE CONSTRAINT "ReturnRequest_approved_after_inspection";
