# Rollbacks (manual, owner-run only)

Prisma has no automatic "down". Every migration that changes the schema has a hand-written rollback here (from migration `20261106120000` onward), **tested on a throwaway local
PostgreSQL** by `bash scripts/test-migrations-local.sh` (forward replay, legacy data, every rollback, forward again, the read-only state report).
Nothing here runs by itself and none of it has been run on a persistent database.

## Order

Rollback numbers below are the order of the migrations (the highest number is the newest). Roll back **newest first**, one at a time, stopping where you need to. Later migrations depend on earlier ones, so running them out of order can fail.
The test `bash scripts/test-migrations-local.sh` applies every migration from an empty database, runs every rollback below, and applies the migration again (see its output for the number of checks).
Migrations older than `20261106120000_order_paymob_order_id` (the first ones, written before this folder existed) have no hand-written rollback; restore from a backup instead.

| # | Migration | Rollback file | What is lost |
|---|---|---|---|
| 39 | `20261223000000_guest_token_hash` | `20261223000000_guest_token_hash.down.sql` | the stored hashes cannot be turned back into tokens: the restored plain column is empty and every guest order token issued before the rollback stops working (guests can still look an order up by number and phone). Orders are untouched. Roll the application back at the same time. |
| 41 | `20261224000100_order_updated_by_index` | `20261224000100_order_updated_by_index.down.sql` | none (an index only). Lookups by the staff member who last changed an order become slower, not wrong. |
| 40 | `20261224000000_foreign_key_indexes` | `20261224000000_foreign_key_indexes.down.sql` | none (indexes only). Joins and cascades on the nine listed foreign keys become slower, not wrong. |
| 38 | `20261222000200_visit_counter` | `20261222000200_visit_counter.down.sql` | every stored visit count. Orders, customers and everything else are untouched; the dashboard visit card shows "no data". |
| 37 | `20261222000100_low_stock_alert_state` | `20261222000100_low_stock_alert_state.down.sql` | the memory of which variants were already announced (the next run would announce every low variant again once). |
| 36 | `20261222000000_admin_notification_read` | `20261222000000_admin_notification_read.down.sql` | the "read" marks of single notifications (they show as unread again unless "mark all" was used). Notifications themselves are untouched. |
| 35 | `20261221000100_order_email_usage_key_index` | `20261221000100_order_email_usage_key_index.down.sql` | none (an index holds no data of its own; the coupon count query only gets slower). |
| 34 | `20261221000000_order_email_usage_key` | `20261221000000_order_email_usage_key.down.sql` | the stored e-mail keys; the per-customer coupon check falls back to the phone number (and the plain e-mail match) only. |
| 33 | `20261220000100_product_has_discount_index` | `20261220000100_product_has_discount_index.down.sql` | none (an index only). The "on sale" list becomes slower, not wrong. |
| 32 | `20261220000000_product_has_discount` | `20261220000000_product_has_discount.down.sql` | none (the column is computed from price / compareAtPrice and rebuilt by the forward migration). |
| 31 | `20261219000000_product_slug_history` | `20261219000000_product_slug_history.down.sql` | the remembered old slugs are deleted; old product links then answer 404 again. Products are not touched. |
| 30 | `20261218000100_product_search_text_index` | `20261218000100_product_search_text_index.down.sql` | none (an index only). Searches become slow again (a scan of every product) but stay correct. |
| 29 | `20261218000000_product_search_text` | `20261218000000_product_search_text.down.sql` | none (the column is computed from name / description / shortDescription and rebuilt by the forward migration). |
| 28 | `20261217000000_order_meta_capi_rejected` | `20261217000000_order_meta_capi_rejected.down.sql` | the "refused by Meta" marks; refused orders would be retried again every sweep until they are 7 days old. |
| 27 | `20261216000000_order_meta_capi` | `20261216000000_order_meta_capi.down.sql` | the ads-consent flag and the "already sent to Meta" marks. Turn META_CAPI_ENABLED off first, or paid orders could be sent twice after a re-apply. |
| 26 | `20261215000000_validate_return_constraints` | `20261215000000_validate_return_constraints.down.sql` | none (nothing is lost; validation only recorded that the existing rows pass). This puts both constraints back to NOT VALID |
| 25 | `20261214000000_meta_message_external_id` | `20261214000000_meta_message_external_id.down.sql` | the stored Meta message ids are dropped; messages themselves stay, but a redelivered event can duplicate again. |
| 24 | `20261213000000_guest_session_no_token_copy` | `20261213000000_guest_session_no_token_copy.down.sql` | the access-token copies erased by the migration are NOT restored (each order still holds its own token), |
| 23 | `20261212000000_login_lock_per_ip` | `20261212000000_login_lock_per_ip.down.sql` | the per-address wrong-password counters and locks are forgotten (the account's own lock in "User"."lockedUntil" is untouched). |
| 22 | `20261211000000_partial_refund_by_items` | `20261211000000_partial_refund_by_items.down.sql` | none. But the old unique index cannot be rebuilt while an order has more than one CONFIRMED |
| 21 | `20261210000000_two_factor_failed_attempts` | `20261210000000_two_factor_failed_attempts.down.sql` | the count of wrong second-factor attempts is forgotten (a locked account stays locked via "lockedUntil"). |
| 20 | `20261209010000_guest_session_entries` | `20261209010000_guest_session_entries.down.sql` | guest browsers lose their server-side order access (customers can still reach orders via the order-lookup flow). |
| 19 | `20261209000000_data_deletion_one_pending` | `20261209000000_data_deletion_one_pending.down.sql` | see the first lines of the file |
| 18 | `20261208000000_agent_outbox_lease_token` | `20261208000000_agent_outbox_lease_token.down.sql` | the lease tokens of rows being delivered right now (stop the dispatcher first; rows simply become claimable again). |
| 17 | `20261207000200_referral_code_unique_customer` | `20261207000200_referral_code_unique_customer.down.sql` | none (an index is replaced by the old non-unique one). |
| 16 | `20261207000100_push_delivery` | `20261207000100_push_delivery.down.sql` | the per-device delivery state of Web Push notifications (the notifications themselves are untouched). |
| 15 | `20261207000000_telegram_inbox` | `20261207000000_telegram_inbox.down.sql` | the stored inbound Telegram updates (pending ones are never processed; done/dead history is lost). |
| 14 | `20261203000000_whatsapp_message_recipient_created_idx` | `20261203000000_whatsapp_message_recipient_created_idx.down.sql` | none (index only); conversation listing becomes slower. |
| 13 | `20261202000100_two_factor_challenge_use` | `20261202000100_two_factor_challenge_use.down.sql` | the list of already-used 2FA challenge ids (each is valid for 5 minutes only, so nothing durable is lost). |
| 12 | `20261202000000_agent_request_claim` | `20261202000000_agent_request_claim.down.sql` | the claim state, fingerprint and lease of idempotency rows (completed responses are kept). |
| 11 | `20261201000300_return_stock_restore` | `20261201000300_return_stock_restore.down.sql` | the record of which units were put back on the shelf and when (the stock numbers themselves stay as they are now). |
| 10 | `20261201000200_order_created_at_index` | `20261201000200_order_created_at_index.down.sql` | none (an index holds no data of its own; queries only get slower again). |
| 9 | `20261201000100_order_coupon_id_index` | `20261201000100_order_coupon_id_index.down.sql` | none (an index holds no data of its own; queries only get slower again). |
| 8 | `20261201000000_order_shipping_phone_trgm_index` | `20261201000000_order_shipping_phone_trgm_index.down.sql` | none (an index holds no data of its own; queries only get slower again). |
| 7 | `20261118000000_guest_token_expiry` | `20261118000000_guest_token_expiry.down.sql` | see the first lines of the file |
| 6 | `20261117000000_notification_outbox` | `20261117000000_notification_outbox.down.sql` | the queue and the delivery state of every queued notification (PENDING rows are simply never sent; SENT / FAILED / UNKNOWN |
| 5 | `20261116000000_reconciliation_lease_scope` | `20261116000000_reconciliation_lease_scope.down.sql` | the scan checkpoints (every scope restarts from the beginning of its window) and the lock generation counter |
| 4 | `20261115000000_reconciliation_state` | `20261115000000_reconciliation_state.down.sql` | only the lock row and the scan checkpoint; both are rebuilt automatically (the next |
| 3 | `20261111000000_return_inspection_refund_link` | `20261111000000_return_inspection_refund_link.down.sql` | receipt / inspection / decision notes and the refund -> return link recorded after the release. |
| 2 | `20261106130000_refund_lifecycle` | `20261106130000_refund_lifecycle.down.sql` | see the first lines of the file |
| 1 | `20261106120000_order_paymob_order_id` | `20261106120000_order_paymob_order_id.down.sql` | only the stored Paymob order ids (a binding aid), nothing else. |

## Not reversible

* Rolling back 2 loses refund history that exists only in `Refund` (CONFIRMED / FAILED / UNKNOWN attempts made after the release). The
  journal keeps the claim / confirm / release entries but not every field.
* Rolling back 3 after returns were received and inspected loses those notes.
* A rollback never restores data an owner changed by hand (for example a `ReturnRequest` status fixed after the preflight).

## Before any rollback

1. Stop or roll back the application first (the new build reads these tables).
2. Take a backup (`pg_dump` of the affected tables) and confirm it can be restored.
3. Run it in one transaction: `psql -1 -f <file>` (the files already wrap their statements).
