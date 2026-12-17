-- ============================================================================================================================
-- READ-ONLY report of the migration state of a database (campaign 2, F-07). SELECT statements only.
--
-- !! DO NOT RUN THIS AGAINST ANY PERSISTENT DATABASE WITHOUT A SEPARATE, EXPLICIT APPROVAL FROM THE OWNER. !!
-- It was written, and tested only against a throwaway local PostgreSQL. It changes nothing, but it still opens a connection to
-- whatever database it is pointed at. Run with:   psql "<connection>" -X -f prisma/preflight/migration-state.readonly.sql
-- The tests (src/security/migration-integrity.spec.ts) fail if this file ever contains anything but SELECT / \echo / comments.
-- ============================================================================================================================

\echo '== 1. The migration history rows that matter. Compare "checksum" with the sha256 of the file that was applied:'
\echo '       ORIGINAL 20261111000000 = fb91ddd80847e0eda23cc750cb4513b6b558b3090a0bbaee250b161c3cc76d6c'
\echo '       AMENDED  20261111000000 = 4954c13af6d26c7efcb75118a853b672ed9651be294b824f653a08af86676de9'
SELECT migration_name, checksum, started_at, finished_at, rolled_back_at, applied_steps_count, left(coalesce(logs, ''), 200) AS logs_head
FROM "_prisma_migrations"
WHERE migration_name >= '20261106120000'
ORDER BY migration_name;

\echo '== 2. Migrations of this campaign that are NOT recorded as applied (expected on a database that has not been migrated yet):'
SELECT n AS missing_migration
FROM unnest(ARRAY[
  '20261106120000_order_paymob_order_id',
  '20261106130000_refund_lifecycle',
  '20261111000000_return_inspection_refund_link',
  '20261115000000_reconciliation_state',
  '20261116000000_reconciliation_lease_scope',
  '20261117000000_notification_outbox',
  '20261118000000_guest_token_expiry'
]) AS n
WHERE NOT EXISTS (SELECT 1 FROM "_prisma_migrations" m WHERE m.migration_name = n AND m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL);

\echo '== 3. Failed (started, never finished, not rolled back) migrations:'
SELECT migration_name, started_at, left(coalesce(logs, ''), 300) AS logs_head
FROM "_prisma_migrations"
WHERE finished_at IS NULL AND rolled_back_at IS NULL;

\echo '== 4. State of the ReturnRequest constraints. convalidated = false means NOT VALID (the amended file); true means it was validated or created by the original file:'
SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public."ReturnRequest"'::regclass AND contype = 'c'
ORDER BY conname;

\echo '== 5. ReturnRequest rows by status (anything outside REQUESTED / RECEIVED / INSPECTED / APPROVED / REJECTED / CLOSED is a legacy value):'
SELECT "status", count(*) AS rows FROM "ReturnRequest" GROUP BY "status" ORDER BY "status";

\echo '== 6. Objects the later migrations create (does the schema already look migrated?):'
SELECT 'ReturnRequest.receivedAt' AS object, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ReturnRequest' AND column_name = 'receivedAt') AS present
UNION ALL SELECT 'Refund table', to_regclass('public."Refund"') IS NOT NULL
UNION ALL SELECT 'Order.paymobOrderId', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'Order' AND column_name = 'paymobOrderId')
UNION ALL SELECT 'ReconciliationState table', to_regclass('public."ReconciliationState"') IS NOT NULL
UNION ALL SELECT 'ReconciliationState.lockGeneration', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ReconciliationState' AND column_name = 'lockGeneration')
UNION ALL SELECT 'ReconciliationCheckpoint table', to_regclass('public."ReconciliationCheckpoint"') IS NOT NULL
UNION ALL SELECT 'NotificationOutbox table', to_regclass('public."NotificationOutbox"') IS NOT NULL
UNION ALL SELECT 'Order.guestAccessTokenExpiresAt', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'Order' AND column_name = 'guestAccessTokenExpiresAt');

\echo '== 7. Which application build wrote last? (not recorded in the database: take the deployed commit SHA from the deployment log and compare with 1cd4910 = the commit that introduced the migration)'
