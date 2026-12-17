-- RIV-REV-052: one ReferralCode per customer. Two simultaneous "get my code" calls used to create two rows.
-- The migration REFUSES to run while duplicates exist (it never deletes or merges referral data on its own): run
-- prisma/preflight/referral-code-duplicates.readonly.sql first and, if it lists rows, let the owner decide which code
-- to keep (prisma/preflight/referral-code-duplicates.merge.sql.txt describes a safe merge).
DO $$
DECLARE dup integer;
BEGIN
  SELECT count(*) INTO dup FROM (SELECT "customerId" FROM "ReferralCode" WHERE "customerId" IS NOT NULL GROUP BY "customerId" HAVING count(*) > 1) d;
  IF dup > 0 THEN
    RAISE EXCEPTION 'ReferralCode has % customer(s) with more than one code; resolve them first (see prisma/preflight/referral-code-duplicates.readonly.sql)', dup;
  END IF;
END $$;

DROP INDEX IF EXISTS "ReferralCode_customerId_idx";
CREATE UNIQUE INDEX "ReferralCode_customerId_key" ON "ReferralCode"("customerId");
