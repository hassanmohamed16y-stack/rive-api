-- READ-ONLY preflight for migration 20261111000000_return_inspection_refund_link (F-07).
-- Run it with psql against the target database BEFORE deploying; it changes nothing (only SELECTs).
--   psql "$DATABASE_URL" -f prisma/preflight/20261111000000_return_request_status.preflight.sql
-- Nothing here deletes or reclassifies data. Any row it lists needs a person's decision.

\echo '== 1. ReturnRequest rows by status (a status outside REQUESTED/RECEIVED/INSPECTED/APPROVED/REJECTED/CLOSED will violate ReturnRequest_status_check)'
SELECT "status", count(*) AS rows FROM "ReturnRequest" GROUP BY "status" ORDER BY "status";

\echo '== 2. Rows whose status is NOT allowed (must be empty before VALIDATE CONSTRAINT)'
SELECT "id", "orderId", "status", "createdAt"
FROM "ReturnRequest"
WHERE "status" NOT IN ('REQUESTED', 'RECEIVED', 'INSPECTED', 'APPROVED', 'REJECTED', 'CLOSED')
ORDER BY "createdAt";

\echo '== 3. Every APPROVED row was approved by the previous flow (no receipt or inspection was recorded then).'
\echo '       After the migration they violate ReturnRequest_approved_after_inspection, which is NOT VALID: they stay readable, but an UPDATE'
\echo '       that keeps such a row APPROVED is refused (moving it on to RECEIVED / CLOSED is allowed). List them so the owner knows.'
SELECT r."id", r."orderId", r."status", r."createdAt", r."decidedAt"
FROM "ReturnRequest" r
WHERE r."status" = 'APPROVED'
ORDER BY r."createdAt";

\echo '== 4. Does the migration already exist in this database? (0 rows = not applied yet)'
SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" WHERE migration_name = '20261111000000_return_inspection_refund_link';
