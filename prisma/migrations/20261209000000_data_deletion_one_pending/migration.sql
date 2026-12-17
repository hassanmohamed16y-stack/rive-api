-- RIV-REV-083: at most ONE pending data-deletion request per user, enforced by the database.
-- A resolved (APPROVED/REJECTED) request never blocks a later one. The migration refuses to run while a user already
-- has several PENDING rows (it never resolves or deletes requests on its own): run
-- prisma/preflight/data-deletion-pending-duplicates.readonly.sql first and let the owner decide which one to keep.
DO $$
DECLARE dup integer;
BEGIN
  SELECT count(*) INTO dup FROM (SELECT "userId" FROM "DataDeletionRequest" WHERE "status" = 'PENDING' GROUP BY "userId" HAVING count(*) > 1) d;
  IF dup > 0 THEN
    RAISE EXCEPTION 'DataDeletionRequest has % user(s) with more than one PENDING request; resolve them first (see prisma/preflight/data-deletion-pending-duplicates.readonly.sql)', dup;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "DataDeletionRequest_userId_pending_key"
  ON "DataDeletionRequest"("userId") WHERE "status" = 'PENDING';
