# Rollbacks (manual, owner-run only)

Prisma has no automatic "down". Every migration that changes the schema has a hand-written rollback here, **tested on a throwaway local
PostgreSQL** by `bash scripts/test-migrations-local.sh` (54 checks: forward replay, legacy data, every rollback, forward again, the read-only state report).
Nothing here runs by itself and none of it has been run on a persistent database.

## Order

Rollback numbers below are the order in this list (7 is the newest). Roll back **newest first**, one at a time, stopping where you need to. Later migrations depend on earlier ones (the third adds a column to
the table the second creates), so running them out of order fails.

| # | Migration | Rollback file | Removes | Data lost |
|---|---|---|---|---|
| 7 | `20261118000000_guest_token_expiry` | `20261118000000_guest_token_expiry.down.sql` | column `Order.guestAccessTokenExpiresAt` | only the expiry dates (tokens stay and stop expiring) |
| 6 | `20261117000000_notification_outbox` | `20261117000000_notification_outbox.down.sql` | table `NotificationOutbox`, enum `NotificationOutboxStatus` | the queue and the delivery state of every queued customer notification (PENDING ones are simply never sent; SENT / FAILED / UNKNOWN history is lost). List what is unresolved first (the file shows the query) |
| 5 | `20261116000000_reconciliation_lease_scope` | `20261116000000_reconciliation_lease_scope.down.sql` | table `ReconciliationCheckpoint`, column `ReconciliationState.lockGeneration` | the scan checkpoints (each scope restarts from the beginning of its window) and the lock generation counter |
| 4 | `20261115000000_reconciliation_state` | `20261115000000_reconciliation_state.down.sql` | table `ReconciliationState` | the lock row and the scan checkpoint (rebuilt automatically; the next scan starts from the beginning of its window) |
| 3 | `20261111000000_return_inspection_refund_link` | `20261111000000_return_inspection_refund_link.down.sql` (same statements as `migrations/20261111000000_return_inspection_refund_link/rollback.sql`) | status / inspection constraints, the receipt / inspection / decision columns on `ReturnRequest`, `Refund.returnRequestId` | receipt / inspection / decision notes and the refund -> return link recorded after the release. No `ReturnRequest` or `Refund` row is deleted |
| 2 | `20261106130000_refund_lifecycle` | `20261106130000_refund_lifecycle.down.sql` | table `Refund`, enum `RefundStatus` | **every Refund row** (the refund journal in `AuditLog` is untouched and the previous build keeps working from it). Copy the table first if it holds rows |
| 1 | `20261106120000_order_paymob_order_id` | `20261106120000_order_paymob_order_id.down.sql` | `Order.paymobOrderId` and its unique index | the stored Paymob order ids (a binding aid) |

Each rollback also deletes its row from `_prisma_migrations`, so a later `prisma migrate deploy` applies the migration again.

## Not reversible

* Rolling back 2 loses refund history that exists only in `Refund` (CONFIRMED / FAILED / UNKNOWN attempts made after the release). The
  journal keeps the claim / confirm / release entries but not every field.
* Rolling back 3 after returns were received and inspected loses those notes.
* A rollback never restores data an owner changed by hand (for example a `ReturnRequest` status fixed after the preflight).

## Before any rollback

1. Stop or roll back the application first (the new build reads these tables).
2. Take a backup (`pg_dump` of the affected tables) and confirm it can be restored.
3. Run it in one transaction: `psql -1 -f <file>` (the files already wrap their statements).
