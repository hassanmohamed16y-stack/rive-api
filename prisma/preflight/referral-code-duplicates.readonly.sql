-- READ-ONLY (RIV-REV-052). Lists customers that own more than one ReferralCode. Must return no rows before the unique-customer migration runs.
-- Changes nothing. Run with a read-only session, e.g. PGOPTIONS='-c default_transaction_read_only=on' psql -f this-file.
SELECT "customerId", count(*) AS codes, array_agg("code" ORDER BY "createdAt") AS codes_oldest_first,
       sum("usesCount") AS total_uses
FROM "ReferralCode"
WHERE "customerId" IS NOT NULL
GROUP BY "customerId"
HAVING count(*) > 1
ORDER BY codes DESC;
