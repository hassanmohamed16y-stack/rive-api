-- Rollback for migration 20261106130000_refund_lifecycle (manual, owner-run only).
-- Roll the application back first. The AuditLog refund journal is untouched, so the previous
-- build (journal-based reconcile) keeps working. Lost: the Refund rows (state now also in journal).
-- Take a backup of "Refund" first if it holds rows: COPY "Refund" TO ... (owner action).
SET lock_timeout = '5s';
BEGIN;
DROP TABLE IF EXISTS "Refund";
DROP TYPE IF EXISTS "RefundStatus";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261106130000_refund_lifecycle';
COMMIT;
