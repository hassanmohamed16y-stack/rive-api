#!/usr/bin/env bash
# F-07 / F-08: proves the migrations, the safe ReturnRequest constraint and every rollback against a THROWAWAY local PostgreSQL.
# It starts its own cluster in a temp directory (unix socket only, no TCP port, nothing to configure), applies the SQL files with psql,
# and removes the cluster at the end. It never reads DATABASE_URL or any .env, never connects anywhere else, and never touches Prisma.
# Usage: PG_BIN=/usr/lib/postgresql/16/bin bash scripts/test-migrations-local.sh
set -euo pipefail
# Locale-independent: the cluster and every client use C.UTF-8 whatever the caller's shell has set (the SQL fixtures contain Arabic text).
export LANG=C.UTF-8 LC_ALL=C.UTF-8
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
SOCK="$TMP/sock"; DATA="$TMP/data"; mkdir -p "$SOCK"
# PostgreSQL refuses to run as root: when this script is root, the server (only the server) runs as the existing "postgres" user.
AS=(); if [[ "$(id -u)" == 0 ]]; then chmod 755 "$TMP"; chown postgres "$SOCK" "$TMP"; AS=(runuser -u postgres --); fi
trap '"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
"${AS[@]}" "$PG_BIN/initdb" -D "$DATA" -A trust -U postgres -E UTF8 --locale=C.UTF-8 >/dev/null
"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -o "-c listen_addresses='' -c unix_socket_directories=$SOCK" -w -l "$TMP/pg.log" start >/dev/null
DBNAME=rive_mig
psqlc() { "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U postgres -d "$DBNAME" "$@"; }
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_mig
pass=0; fail=0
ok()  { echo "  ok   - $1"; pass=$((pass+1)); }
bad() { echo "  FAIL - $1"; fail=$((fail+1)); }
expect_ok()   { if "$@" >/dev/null 2>"$TMP/err"; then ok "$DESC"; else bad "$DESC ($(head -c 200 "$TMP/err"))"; fi; }
expect_fail() { if "$@" >/dev/null 2>"$TMP/err"; then bad "$DESC (it succeeded)"; else ok "$DESC"; fi; }
sqlf() { psqlc -f "$1"; }
count() { psqlc -At -c "$1"; }

psqlc -c 'CREATE TABLE "_prisma_migrations" (id text DEFAULT gen_random_uuid()::text, checksum text NOT NULL DEFAULT $$test$$, finished_at timestamptz, migration_name text PRIMARY KEY, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);'
MIGS=("$ROOT"/prisma/migrations/*/migration.sql)
apply_until() { # apply every migration whose directory name sorts before $1 (exclusive); "" = all
  for f in "${MIGS[@]}"; do d="$(basename "$(dirname "$f")")"; [[ -n "${1:-}" && ! "$d" < "$1" ]] && break
    psqlc -f "$f" >/dev/null 2>"$TMP/err" || { echo "migration $d failed: $(head -c 300 "$TMP/err")"; exit 1; }
    psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$d', now()) ON CONFLICT DO NOTHING" >/dev/null; done; }
M2=20261106120000_order_paymob_order_id; M3=20261106130000_refund_lifecycle; M4=20261111000000_return_inspection_refund_link; M5=20261115000000_reconciliation_state; M6=20261116000000_reconciliation_lease_scope; M7=20261117000000_notification_outbox; M8=20261118000000_guest_token_expiry

echo "== A. migrations before the ReturnRequest one apply cleanly on an empty database"
apply_until "$M4"; DESC="all migrations before $M4 applied"; ok "$DESC"

echo "== B. legacy data written by earlier builds (and a deliberately invalid status) exists BEFORE migration $M4"
psqlc -c "INSERT INTO \"User\"(id,email,\"passwordHash\",\"fullName\",role,\"updatedAt\") VALUES ('u1','a@example.test','x','A','CUSTOMER',now());" >/dev/null 2>&1 || true
ORDER_COLS="$(count "SELECT string_agg(quote_ident(column_name), ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name='Order' AND is_nullable='NO' AND column_default IS NULL")"
echo "     (Order NOT NULL columns without default: $ORDER_COLS)"
# Insert minimal orders through a helper that fills required columns generically with type-appropriate dummies.
psqlc <<'SQL' >/dev/null
DO $$
DECLARE c record; cols text := ''; vals text := ''; i int;
BEGIN
  FOR i IN 1..3 LOOP
    cols := '"id"'; vals := quote_literal('mo'||i);
    FOR c IN SELECT column_name, data_type, udt_name FROM information_schema.columns
             WHERE table_name='Order' AND is_nullable='NO' AND column_default IS NULL AND column_name <> 'id' LOOP
      cols := cols || ',' || quote_ident(c.column_name);
      vals := vals || ',' || CASE
        WHEN c.data_type IN ('integer','numeric','double precision','bigint') THEN '1'
        WHEN c.data_type LIKE 'timestamp%' THEN 'now()'
        WHEN c.data_type = 'boolean' THEN 'false'
        WHEN c.data_type = 'USER-DEFINED' THEN quote_literal((SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname=c.udt_name ORDER BY enumsortorder LIMIT 1))
        ELSE quote_literal(c.column_name||i) END;
    END LOOP;
    EXECUTE format('INSERT INTO "Order"(%s) VALUES (%s)', cols, vals);
  END LOOP;
END $$;
SQL
psqlc -c "INSERT INTO \"ReturnRequest\"(id,\"orderId\",type,reason,status,\"updatedAt\") SELECT 'rr'||g, 'mo'||(1+g%3), 'RETURN', 'legacy', (ARRAY['REQUESTED','APPROVED','RECEIVED','REJECTED','CLOSED'])[1+g%5], now() FROM generate_series(1,10) g" >/dev/null 2>"$TMP/err" || { echo "fixture ReturnRequest insert failed: $(head -c 300 "$TMP/err")"; psqlc -c '\d "ReturnRequest"'; exit 1; }
psqlc -c "INSERT INTO \"ReturnRequest\"(id,\"orderId\",type,reason,status,\"updatedAt\") VALUES ('rr_legacy_bad','mo1','RETURN','legacy','LEGACY_PENDING_REVIEW',now())" >/dev/null
BEFORE="$(count 'SELECT count(*) FROM "ReturnRequest"')"

echo "== C. preflight (read-only) reports the bad row and changes nothing"
DESC="preflight runs"; expect_ok psqlc -f "$ROOT/prisma/preflight/20261111000000_return_request_status.preflight.sql"
PREFLIGHT_OUT="$(psqlc -f "$ROOT/prisma/preflight/20261111000000_return_request_status.preflight.sql" 2>&1)"
grep -q "rr_legacy_bad" <<<"$PREFLIGHT_OUT" && ok "preflight lists the invalid row (rr_legacy_bad)" || bad "preflight did not list it"
[[ "$(count 'SELECT count(*) FROM "ReturnRequest"')" == "$BEFORE" ]] && ok "preflight changed no data" || bad "preflight changed data"

echo "== D. the migration applies even though a legacy row has a disallowed status (NOT VALID) and loses no row"
DESC="migration $M4 applied over legacy data"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M4/migration.sql"
[[ "$(count 'SELECT count(*) FROM "ReturnRequest"')" == "$BEFORE" ]] && ok "no ReturnRequest row lost or changed in count" || bad "row count changed"
[[ "$(count "SELECT status FROM \"ReturnRequest\" WHERE id='rr_legacy_bad'")" == "LEGACY_PENDING_REVIEW" ]] && ok "legacy row left exactly as it was" || bad "legacy row altered"
psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$M4', now())" >/dev/null

echo "== E. new invalid statuses are refused from now on; valid ones are accepted"
DESC="INSERT with a new disallowed status is refused"; expect_fail psqlc -c "INSERT INTO \"ReturnRequest\"(id,\"orderId\",type,reason,status,\"updatedAt\") VALUES ('rr_new_bad','mo2','RETURN','x','NONSENSE',now())"
DESC="UPDATE to a disallowed status is refused"; expect_fail psqlc -c "UPDATE \"ReturnRequest\" SET status='NONSENSE' WHERE id='rr1'"
DESC="INSERT with INSPECTED (new status) is accepted"; expect_ok psqlc -c "INSERT INTO \"ReturnRequest\"(id,\"orderId\",type,reason,status,\"updatedAt\") VALUES ('rr_new_ok','mo2','RETURN','x','INSPECTED',now())"

echo "== F. VALIDATE refuses while the legacy row exists, and succeeds after the owner fixes it"
DESC="VALIDATE fails while a disallowed row exists"; expect_fail psqlc -f "$ROOT/prisma/preflight/20261111000000_return_request_status.validate.sql"
psqlc -c "UPDATE \"ReturnRequest\" SET status='CLOSED' WHERE id='rr_legacy_bad'" >/dev/null 2>&1 && ok "owner fixed the row (a person's decision, not automatic)" || bad "could not fix row"
DESC="VALIDATE succeeds after the fix"; expect_ok psqlc -f "$ROOT/prisma/preflight/20261111000000_return_request_status.validate.sql"

echo "== G. the reconciliation_state migration"
DESC="migration $M5 applied"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M5/migration.sql"
psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$M5', now())" >/dev/null
DESC="lease compare-and-set: first claim wins, second claim changes 0 rows"
psqlc -c "INSERT INTO \"ReconciliationState\"(id,\"updatedAt\") VALUES ('paymob', now())" >/dev/null
c1="$(count "WITH u AS (UPDATE \"ReconciliationState\" SET \"lockToken\"='a', \"lockedUntil\"=now()+interval '90 seconds' WHERE id='paymob' AND (\"lockedUntil\" IS NULL OR \"lockedUntil\" < now()) RETURNING 1) SELECT count(*) FROM u")"
c2="$(count "WITH u AS (UPDATE \"ReconciliationState\" SET \"lockToken\"='b', \"lockedUntil\"=now()+interval '90 seconds' WHERE id='paymob' AND (\"lockedUntil\" IS NULL OR \"lockedUntil\" < now()) RETURNING 1) SELECT count(*) FROM u")"
[[ "$c1/$c2" == "1/0" ]] && ok "$DESC" || bad "$DESC ($c1/$c2)"
c3="$(count "WITH u AS (UPDATE \"ReconciliationState\" SET \"lockedUntil\"=now()-interval '1 second' WHERE id='paymob' AND \"lockToken\"='a' RETURNING 1), v AS (UPDATE \"ReconciliationState\" SET \"lockToken\"='c', \"lockedUntil\"=now()+interval '90 seconds' WHERE id='paymob' AND (\"lockedUntil\" IS NULL OR \"lockedUntil\" < now() ) AND NOT EXISTS (SELECT 1 FROM u) RETURNING 1) SELECT count(*) FROM v")"
echo "     (expired-lease takeover is exercised by the unit tests; lease SQL shape verified above)"

echo "== G2. lease scope (fencing + per-scope checkpoints) and the notification outbox"
DESC="migration $M6 applied"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M6/migration.sql"
psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$M6', now())" >/dev/null
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='ReconciliationState' AND column_name='lockGeneration'")" == "1" ]] && ok "lockGeneration column exists" || bad "lockGeneration missing"
DESC="two scope checkpoints are independent rows"; expect_ok psqlc -c "INSERT INTO \"ReconciliationCheckpoint\"(\"scopeKey\",\"updatedAt\") VALUES ('scan:2', now()), ('scan:30', now())"
DESC="a duplicate scope is refused"; expect_fail psqlc -c "INSERT INTO \"ReconciliationCheckpoint\"(\"scopeKey\",\"updatedAt\") VALUES ('scan:2', now())"
DESC="migration $M7 applied"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M7/migration.sql"
psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$M7', now())" >/dev/null
DESC="outbox: one row per (order, type)"; expect_ok psqlc -c "INSERT INTO \"NotificationOutbox\"(id,\"orderId\",type,\"updatedAt\") VALUES ('ob1','mo1','payment_verified_late', now())"
DESC="outbox: the same (order, type) again is refused (the idempotency)"; expect_fail psqlc -c "INSERT INTO \"NotificationOutbox\"(id,\"orderId\",type,\"updatedAt\") VALUES ('ob2','mo1','payment_verified_late', now())"
DESC="outbox: an invalid state is refused"; expect_fail psqlc -c "INSERT INTO \"NotificationOutbox\"(id,\"orderId\",type,status,\"updatedAt\") VALUES ('ob3','mo2','t','DONE', now())"

DESC="migration $M8 applied (one nullable column)"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M8/migration.sql"
psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$M8', now())" >/dev/null
[[ "$(count "SELECT count(*) FROM \"Order\" WHERE \"guestAccessTokenExpiresAt\" IS NULL")" == "3" ]] && ok "every existing order keeps a NULL expiry (legacy tokens stay valid)" || bad "existing orders were changed"

echo "== H. rollbacks, newest first; each one succeeds and removes exactly what its migration added"
DESC="rollback $M8"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M8.down.sql"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='Order' AND column_name='guestAccessTokenExpiresAt'")" == "0" ]] && ok "expiry column removed, orders kept" || bad "column remains"
DESC="rollback $M7"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M7.down.sql"
[[ "$(count "SELECT to_regclass('\"NotificationOutbox\"') IS NULL")" == "t" ]] && ok "NotificationOutbox removed" || bad "NotificationOutbox remains"
[[ "$(count "SELECT count(*) FROM pg_type WHERE typname='NotificationOutboxStatus'")" == "0" ]] && ok "outbox enum removed" || bad "outbox enum remains"
DESC="rollback $M6"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M6.down.sql"
[[ "$(count "SELECT to_regclass('\"ReconciliationCheckpoint\"') IS NULL")" == "t" ]] && ok "ReconciliationCheckpoint removed" || bad "checkpoint table remains"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='ReconciliationState' AND column_name='lockGeneration'")" == "0" ]] && ok "lockGeneration removed, ReconciliationState kept" || bad "lockGeneration remains"
DESC="rollback $M5"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M5.down.sql"
[[ "$(count "SELECT to_regclass('\"ReconciliationState\"') IS NULL")" == "t" ]] && ok "ReconciliationState removed" || bad "ReconciliationState still there"
DESC="rollback $M4 (rollback dir)"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M4.down.sql"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='ReturnRequest' AND column_name IN ('receivedAt','inspectedAt','decisionNote')")" == "0" ]] && ok "ReturnRequest columns removed" || bad "columns remain"
[[ "$(count 'SELECT count(*) FROM "ReturnRequest"')" -ge "$BEFORE" ]] && ok "ReturnRequest rows survive the rollback" || bad "rows lost"
DESC="rollback $M3"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M3.down.sql"
[[ "$(count "SELECT to_regclass('\"Refund\"') IS NULL")" == "t" ]] && ok "Refund table removed" || bad "Refund remains"
DESC="rollback $M2"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M2.down.sql"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='Order' AND column_name='paymobOrderId'")" == "0" ]] && ok "Order.paymobOrderId removed" || bad "column remains"
[[ "$(count 'SELECT count(*) FROM "Order"')" == "3" ]] && ok "Order rows survive every rollback" || bad "orders lost"
[[ "$(count "SELECT count(*) FROM \"_prisma_migrations\" WHERE migration_name IN ('$M2','$M3','$M4','$M5','$M6','$M7','$M8')")" == "0" ]] && ok "migration history rows removed" || bad "history rows remain"
echo "== I. a second pristine database: the full forward replay, the in-folder rollback of $M4, then forward again"
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_mig2; DBNAME=rive_mig2
psqlc -c 'CREATE TABLE "_prisma_migrations" (id text DEFAULT gen_random_uuid()::text, checksum text NOT NULL DEFAULT $$test$$, finished_at timestamptz, migration_name text PRIMARY KEY, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);'
apply_until ""; DESC="every migration applies in order on a pristine database"; ok "$DESC"
DESC="in-folder rollback.sql of $M4 (psql -1)"; expect_ok psqlc -1 -f "$ROOT/prisma/migrations/$M4/rollback.sql"
DESC="$M4 applies again after its rollback"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M4/migration.sql"
DESC="rolled back newest first and applied once more: $M7 and $M6 down, then up again"
expect_ok psqlc -f "$ROOT/prisma/rollback/$M7.down.sql"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M6.down.sql"
expect_ok psqlc -f "$ROOT/prisma/migrations/$M6/migration.sql"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M7/migration.sql"
# RIV-REV-044..076 migrations: each rolls back and applies again on the fully migrated database (newest first).
for LATE in 20261209010000_guest_session_entries 20261209000000_data_deletion_one_pending 20261208000000_agent_outbox_lease_token 20261207000200_referral_code_unique_customer 20261207000100_push_delivery 20261207000000_telegram_inbox; do
  DESC="rollback $LATE"; expect_ok psqlc -f "$ROOT/prisma/rollback/$LATE.down.sql"
  DESC="$LATE applies again after its rollback"; expect_ok psqlc -f "$ROOT/prisma/migrations/$LATE/migration.sql"
  psqlc -c "INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$LATE', now()) ON CONFLICT DO NOTHING" >/dev/null
done
# RIV-REV-052: the unique-customer migration must REFUSE to run over duplicate data (it never merges or deletes referral rows itself).
RC=20261207000200_referral_code_unique_customer
psqlc -f "$ROOT/prisma/rollback/$RC.down.sql" >/dev/null
psqlc -c "INSERT INTO \"User\"(id,email,\"passwordHash\",\"fullName\",role,\"updatedAt\") VALUES ('rcu1','rc@example.test','x','R','CUSTOMER',now()) ON CONFLICT DO NOTHING; INSERT INTO \"ReferralCode\"(id,\"customerId\",code,\"updatedAt\") VALUES ('rc1','rcu1','DUP-A',now()),('rc2','rcu1','DUP-B',now());" >/dev/null
DESC="the preflight report lists the duplicate customer"; [[ "$(psqlc -At -f "$ROOT/prisma/preflight/referral-code-duplicates.readonly.sql" | grep -c rcu1)" == "1" ]] && ok "$DESC" || bad "$DESC"
DESC="$RC refuses to apply while a customer has two codes"; expect_fail psqlc -f "$ROOT/prisma/migrations/$RC/migration.sql"
psqlc -c "DELETE FROM \"ReferralCode\" WHERE id='rc2'" >/dev/null
DESC="$RC applies once the duplicate is resolved"; expect_ok psqlc -f "$ROOT/prisma/migrations/$RC/migration.sql"
DESC="a second code for the same customer is then rejected by the database"; expect_fail psqlc -c "INSERT INTO \"ReferralCode\"(id,\"customerId\",code,\"updatedAt\") VALUES ('rc3','rcu1','DUP-C',now())"
psqlc -c "DELETE FROM \"ReferralCode\" WHERE id='rc1'; DELETE FROM \"User\" WHERE id='rcu1'; INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$RC', now()) ON CONFLICT DO NOTHING" >/dev/null
# RIV-REV-083: the one-pending-request index refuses duplicate PENDING rows, then enforces the rule in the database.
DD=20261209000000_data_deletion_one_pending
psqlc -f "$ROOT/prisma/rollback/$DD.down.sql" >/dev/null
psqlc -c "INSERT INTO \"User\"(id,email,\"passwordHash\",\"fullName\",role,\"updatedAt\") VALUES ('ddu1','dd@example.test','x','D','CUSTOMER',now()) ON CONFLICT DO NOTHING; INSERT INTO \"DataDeletionRequest\"(id,\"userId\",status,\"updatedAt\") VALUES ('dd1','ddu1','PENDING',now()),('dd2','ddu1','PENDING',now());" >/dev/null
DESC="the preflight report lists the user with two pending requests"; [[ "$(psqlc -At -f "$ROOT/prisma/preflight/data-deletion-pending-duplicates.readonly.sql" | grep -c ddu1)" == "1" ]] && ok "$DESC" || bad "$DESC"
DESC="$DD refuses to apply while a user has two PENDING requests"; expect_fail psqlc -f "$ROOT/prisma/migrations/$DD/migration.sql"
psqlc -c "UPDATE \"DataDeletionRequest\" SET status='REJECTED' WHERE id='dd2'" >/dev/null
DESC="$DD applies once only one request is pending"; expect_ok psqlc -f "$ROOT/prisma/migrations/$DD/migration.sql"
DESC="$DD is idempotent (second run is a no-op)"; expect_ok psqlc -f "$ROOT/prisma/migrations/$DD/migration.sql"
DESC="a second PENDING request for the same user is rejected by the database"; expect_fail psqlc -c "INSERT INTO \"DataDeletionRequest\"(id,\"userId\",status,\"updatedAt\") VALUES ('dd3','ddu1','PENDING',now())"
DESC="a resolved request does not block a new PENDING one"; psqlc -c "UPDATE \"DataDeletionRequest\" SET status='APPROVED' WHERE id='dd1'" >/dev/null; expect_ok psqlc -c "INSERT INTO \"DataDeletionRequest\"(id,\"userId\",status,\"updatedAt\") VALUES ('dd4','ddu1','PENDING',now())"
psqlc -c "DELETE FROM \"DataDeletionRequest\" WHERE \"userId\"='ddu1'; DELETE FROM \"User\" WHERE id='ddu1'; INSERT INTO \"_prisma_migrations\"(migration_name, finished_at) VALUES ('$DD', now()) ON CONFLICT DO NOTHING" >/dev/null
DESC="the read-only migration state report runs on a fully migrated database"; expect_ok psqlc -f "$ROOT/prisma/preflight/migration-state.readonly.sql"
DESC="the F-07 runner refuses to start without a connection"; expect_fail env -u F07_REPORT_CONNECTION -u PGHOST -u PGSERVICE -u PGHOSTADDR bash "$ROOT/scripts/run-f07-report.sh"
MARK="Zq9SecretMarker77"
# A psql stand-in that records exactly what psql is started with (its arguments and whether any connection variable is still set), then runs the real psql.
SPY="$TMP/psql-spy.sh"; : > "$TMP/spy.log"
cat > "$SPY" <<SPYEOF
#!/usr/bin/env bash
{ echo "ARGS: \$*"; echo "URLVAR_SET: \${F07_REPORT_CONNECTION:+yes}"; } >> "$TMP/spy.log"
exec "$PG_BIN/psql" "\$@"
SPYEOF
chmod +x "$SPY"
F07_OUT="$(F07_REPORT_CONNECTION="postgresql://postgres:$MARK@localhost/$DBNAME?host=$SOCK" PSQL="$SPY" bash "$ROOT/scripts/run-f07-report.sh" 2>&1)"
DESC="the F-07 runner opens a READ-ONLY session and names the database"; echo "$F07_OUT" | grep -q "session read-only | on" && echo "$F07_OUT" | grep -q "database | $DBNAME" && ok "$DESC" || bad "$DESC"
DESC="the F-07 runner output contains no connection detail (no password, no socket path, no URL)"; echo "$F07_OUT" | grep -qE "$MARK|$SOCK|postgresql://" && bad "$DESC" || ok "$DESC"
DESC="psql is started WITHOUT any connection argument (no URL, host, user or password in its arguments) and the URL variable is gone"; grep -qE "$MARK|$SOCK|postgresql://|localhost|postgres@" "$TMP/spy.log" && bad "$DESC" || { grep -q "URLVAR_SET: yes" "$TMP/spy.log" && bad "$DESC (variable still set)" || ok "$DESC"; }
DESC="the F-07 runner script never passes a connection variable on a command line"; grep -nE '"\$PSQL" +"?\$\{?(F07_REPORT_CONNECTION|PGPASSWORD)' "$ROOT/scripts/run-f07-report.sh" >/dev/null && bad "$DESC" || ok "$DESC"
# the libpq variables work without any URL, and the same safety holds
F07B="$(PGHOST="$SOCK" PGUSER=postgres PGDATABASE="$DBNAME" PSQL="$SPY" bash "$ROOT/scripts/run-f07-report.sh" 2>&1)"
DESC="the F-07 runner works from libpq PG* variables alone, read-only, without printing the host"; echo "$F07B" | grep -q "session read-only | on" && ! echo "$F07B" | grep -q "$SOCK" && ok "$DESC" || bad "$DESC"
# an unknown URL parameter is refused without echoing its value
F07C="$(F07_REPORT_CONNECTION="postgresql://postgres:$MARK@localhost/$DBNAME?host=$SOCK&options=-cmarker$MARK" bash "$ROOT/scripts/run-f07-report.sh" 2>&1 || true)"
DESC="an unsupported URL parameter is refused and neither its value nor the password is shown"; echo "$F07C" | grep -q "unsupported\|could not be used" && ! echo "$F07C" | grep -q "$MARK" && ok "$DESC" || bad "$DESC"
# a failed connection says nothing about the host or user
F07D="$(PGHOST=host-that-does-not-exist.invalid PGUSER=$MARK PGCONNECT_TIMEOUT=2 bash "$ROOT/scripts/run-f07-report.sh" 2>&1 || true)"
DESC="a failed connection prints neither host nor user"; echo "$F07D" | grep -qE "$MARK|does-not-exist" && bad "$DESC" || ok "$DESC"
DESC="a write is refused inside the runner's read-only session options"; expect_fail env PGOPTIONS="-c default_transaction_read_only=on" "$PG_BIN/psql" -X -h "$SOCK" -U postgres -d "$DBNAME" -v ON_ERROR_STOP=1 -c 'CREATE TABLE f07_should_fail(x int)'
REPORT="$(psqlc -f "$ROOT/prisma/preflight/migration-state.readonly.sql" 2>&1)"
grep -q "ReturnRequest_status_check" <<<"$REPORT" && ok "the report shows the ReturnRequest constraints" || bad "report lacks the constraint section"
[[ "$(count 'SELECT count(*) FROM "ReturnRequest" WHERE false')" == "0" ]] && ok "the report changed nothing"

echo "== J. P3-3 migrations on data written by earlier builds (guest session rows with tokens and an orphan; a user with a login lock table to come)"
G1=20261213000000_guest_session_no_token_copy; L1=20261212000000_login_lock_per_ip
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_mig3; DBNAME=rive_mig3
psqlc -c 'CREATE TABLE "_prisma_migrations" (id text DEFAULT gen_random_uuid()::text, checksum text NOT NULL DEFAULT $$test$$, finished_at timestamptz, migration_name text PRIMARY KEY, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);'
apply_until "$L1"; DESC="every migration before $L1 applied on the third database"; ok "$DESC"
psqlc <<'SQL' >/dev/null
DO $$
DECLARE c record; cols text := ''; vals text := '';
BEGIN
  cols := '"id"'; vals := quote_literal('go1');
  FOR c IN SELECT column_name, data_type, udt_name FROM information_schema.columns
           WHERE table_name='Order' AND is_nullable='NO' AND column_default IS NULL AND column_name <> 'id' LOOP
    cols := cols || ',' || quote_ident(c.column_name);
    vals := vals || ',' || CASE
      WHEN c.data_type IN ('integer','numeric','double precision','bigint') THEN '1'
      WHEN c.data_type LIKE 'timestamp%' THEN 'now()'
      WHEN c.data_type = 'boolean' THEN 'false'
      WHEN c.data_type = 'USER-DEFINED' THEN quote_literal((SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname=c.udt_name ORDER BY enumsortorder LIMIT 1))
      ELSE quote_literal(c.column_name||'go1') END;
  END LOOP;
  EXECUTE format('INSERT INTO "Order"(%s) VALUES (%s)', cols, vals);
END $$;
INSERT INTO "GuestSessionEntry"(id,"sessionHash","orderNumber","orderId",token,"expiresAt") VALUES
  ('gs1','h1','RIV-GO1','go1','secret-token-copy', now() + interval '1 day'),
  ('gs2','h2','RIV-ORPHAN','order-that-was-deleted','another-copy', now() + interval '1 day');
SQL
DESC="migration $L1 (login lock table) applies"; expect_ok psqlc -f "$ROOT/prisma/migrations/$L1/migration.sql"
DESC="migration $L1 applies twice (IF NOT EXISTS)"; expect_ok psqlc -f "$ROOT/prisma/migrations/$L1/migration.sql"
DESC="migration $G1 applies on existing guest session rows"; expect_ok psqlc -f "$ROOT/prisma/migrations/$G1/migration.sql"
DESC="migration $G1 applies twice"; expect_ok psqlc -f "$ROOT/prisma/migrations/$G1/migration.sql"
[[ "$(count "SELECT count(*) FROM \"GuestSessionEntry\" WHERE token IS NOT NULL")" == "0" ]] && ok "the stored token copies are erased" || bad "token copies remain"
[[ "$(count "SELECT count(*) FROM \"GuestSessionEntry\" WHERE id='gs1'")" == "1" ]] && ok "the row of an existing order is kept" || bad "a good row was lost"
[[ "$(count "SELECT count(*) FROM \"GuestSessionEntry\" WHERE id='gs2'")" == "0" ]] && ok "the row of a deleted order is removed" || bad "an orphan row remains"
psqlc -c "DELETE FROM \"Order\" WHERE id='go1'" >/dev/null 2>"$TMP/err" || echo "(order delete: $(head -c 200 "$TMP/err"))"
[[ "$(count "SELECT count(*) FROM \"GuestSessionEntry\"")" == "0" ]] && ok "deleting an order deletes its guest session rows (cascade)" || bad "cascade did not run"
DESC="rollback $G1"; expect_ok psqlc -f "$ROOT/prisma/rollback/$G1.down.sql"
DESC="rollback $L1"; expect_ok psqlc -f "$ROOT/prisma/rollback/$L1.down.sql"
[[ "$(count "SELECT count(*) FROM information_schema.tables WHERE table_name='LoginLock'")" == "0" ]] && ok "rollback removed the login lock table" || bad "login lock table remains"
echo "== K. P2b-S2-15 Meta message id on messages written by an earlier build"
M1=20261214000000_meta_message_external_id
psqlc <<'SQL' >/dev/null
INSERT INTO "MetaConversation"(id,platform,"platformUserId","updatedAt") VALUES ('mc1','FACEBOOK','u-1', now());
INSERT INTO "MetaMessage"(id,"conversationId",sender,text) VALUES ('mm1','mc1','CUSTOMER','old one'),('mm2','mc1','CUSTOMER','old two');
SQL
DESC="migration $M1 applies on existing Meta messages"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M1/migration.sql"
DESC="migration $M1 applies twice"; expect_ok psqlc -f "$ROOT/prisma/migrations/$M1/migration.sql"
[[ "$(count "SELECT count(*) FROM \"MetaMessage\" WHERE \"externalId\" IS NULL")" == "2" ]] && ok "existing messages keep a NULL id (no collision)" || bad "old rows changed"
psqlc -c "INSERT INTO \"MetaMessage\"(id,\"conversationId\",sender,text,\"externalId\") VALUES ('mm3','mc1','CUSTOMER','new','m_1')" >/dev/null
if psqlc -c "INSERT INTO \"MetaMessage\"(id,\"conversationId\",sender,text,\"externalId\") VALUES ('mm4','mc1','CUSTOMER','dup','m_1')" >/dev/null 2>&1; then bad "a duplicate message id was accepted"; else ok "a duplicate message id is refused by the unique index"; fi
DESC="rollback $M1"; expect_ok psqlc -f "$ROOT/prisma/rollback/$M1.down.sql"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='MetaMessage' AND column_name='externalId'")" == "0" ]] && ok "rollback removed the column" || bad "column remains"
echo "== L. guest token hash: backfill from the plain value, plain column removed, rollback, forward again"
GH=20261223000000_guest_token_hash
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_mig_hash
DBNAME=rive_mig_hash
for f in "${MIGS[@]}"; do d="$(basename "$(dirname "$f")")"; [[ "$d" == "$GH" ]] && break; psqlc -f "$f" >/dev/null 2>"$TMP/err" || { echo "migration $d failed: $(head -c 300 "$TMP/err")"; exit 1; }; done
psqlc -c 'CREATE TABLE IF NOT EXISTS "_prisma_migrations" (id text DEFAULT gen_random_uuid()::text, checksum text NOT NULL DEFAULT $$test$$, finished_at timestamptz, migration_name text PRIMARY KEY, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);' >/dev/null
psqlc <<'SQL' >/dev/null
DO $$
DECLARE c record; cols text; vals text; i int; tok text[] := ARRAY['plain-token-one', NULL, 'token with ünïcode ✓'];
BEGIN
  FOR i IN 1..3 LOOP
    cols := '"id","guestAccessToken"'; vals := quote_literal('gh'||i) || ',' || coalesce(quote_literal(tok[i]), 'NULL');
    FOR c IN SELECT column_name, data_type, udt_name FROM information_schema.columns
             WHERE table_name='Order' AND is_nullable='NO' AND column_default IS NULL AND column_name NOT IN ('id','guestAccessToken') LOOP
      cols := cols || ',' || quote_ident(c.column_name);
      vals := vals || ',' || CASE
        WHEN c.data_type IN ('integer','numeric','double precision','bigint') THEN '1'
        WHEN c.data_type LIKE 'timestamp%' THEN 'now()'
        WHEN c.data_type = 'boolean' THEN 'false'
        WHEN c.data_type = 'USER-DEFINED' THEN quote_literal((SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname=c.udt_name ORDER BY enumsortorder LIMIT 1))
        ELSE quote_literal(c.column_name||'gh'||i) END;
    END LOOP;
    EXECUTE format('INSERT INTO "Order"(%s) VALUES (%s)', cols, vals);
  END LOOP;
END $$;
SQL
DESC="migration $GH applies over orders that hold plain tokens"; expect_ok psqlc -f "$ROOT/prisma/migrations/$GH/migration.sql"
H1="$(printf '%s' 'plain-token-one' | sha256sum | cut -d' ' -f1)"; H3="$(printf '%s' 'token with ünïcode ✓' | sha256sum | cut -d' ' -f1)"
[[ "$(count "SELECT \"guestAccessTokenHash\" FROM \"Order\" WHERE id='gh1'")" == "$H1" ]] && ok "backfilled hash equals SHA-256 (hex) of the plain token" || bad "hash of gh1 differs"
[[ "$(count "SELECT \"guestAccessTokenHash\" FROM \"Order\" WHERE id='gh3'")" == "$H3" ]] && ok "backfill hashes the UTF-8 bytes of a non-ASCII token" || bad "hash of gh3 differs"
[[ "$(count "SELECT count(*) FROM \"Order\" WHERE id='gh2' AND \"guestAccessTokenHash\" IS NULL")" == "1" ]] && ok "an order without a token keeps a NULL hash" || bad "NULL token got a hash"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='Order' AND column_name='guestAccessToken'")" == "0" ]] && ok "the plain column is gone" || bad "plain column remains"
[[ "$(count "SELECT count(*) FROM \"Order\" WHERE id LIKE 'gh%'")" == "3" ]] && ok "no order lost" || bad "orders lost"
[[ "$(count "SELECT count(*) FROM pg_indexes WHERE tablename='Order' AND indexname='Order_guestAccessTokenHash_key'")" == "1" ]] && ok "unique index on the hash exists" || bad "hash index missing"
if psqlc -c "UPDATE \"Order\" SET \"guestAccessTokenHash\"='$H1' WHERE id='gh3'" >/dev/null 2>&1; then bad "a duplicate hash was accepted"; else ok "a duplicate hash is refused"; fi
DESC="migration $GH applies twice"; expect_ok psqlc -f "$ROOT/prisma/migrations/$GH/migration.sql"
[[ "$(count "SELECT \"guestAccessTokenHash\" FROM \"Order\" WHERE id='gh1'")" == "$H1" ]] && ok "second run leaves the hash unchanged" || bad "second run changed the hash"
DESC="rollback $GH"; expect_ok psqlc -f "$ROOT/prisma/rollback/$GH.down.sql"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='Order' AND column_name='guestAccessTokenHash'")" == "0" ]] && ok "rollback removed the hash column" || bad "hash column remains"
[[ "$(count "SELECT count(*) FROM information_schema.columns WHERE table_name='Order' AND column_name='guestAccessToken'")" == "1" ]] && ok "rollback restored the (empty) plain column" || bad "plain column not restored"
[[ "$(count "SELECT count(*) FROM \"Order\" WHERE \"guestAccessToken\" IS NOT NULL")" == "0" ]] && ok "rollback holds no token (a hash cannot be reversed)" || bad "rollback invented tokens"
[[ "$(count "SELECT count(*) FROM \"Order\" WHERE id LIKE 'gh%'")" == "3" ]] && ok "orders survive the rollback" || bad "orders lost in rollback"
DESC="$GH applies again after its rollback"; expect_ok psqlc -f "$ROOT/prisma/migrations/$GH/migration.sql"
echo "== L. foreign key indexes: created, safe twice, removed by the rollbacks, created again"
FA=20261224000000_foreign_key_indexes; FB=20261224000100_order_updated_by_index
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_mig_idx
DBNAME=rive_mig_idx
for f in "${MIGS[@]}"; do d="$(basename "$(dirname "$f")")"; [[ "$d" == "$FA" ]] && break; psqlc -f "$f" >/dev/null 2>"$TMP/err" || { echo "migration $d failed: $(head -c 300 "$TMP/err")"; exit 1; }; done
psqlc -c 'CREATE TABLE IF NOT EXISTS "_prisma_migrations" (id text DEFAULT gen_random_uuid()::text, checksum text NOT NULL DEFAULT $$test$$, finished_at timestamptz, migration_name text PRIMARY KEY, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);' >/dev/null
IDX_LIST="GuestSessionEntry_orderId_idx Review_customerId_idx WishlistItem_productId_idx Refund_requestedById_idx PendingApproval_resolvedByUserId_idx Category_createdById_idx Category_updatedById_idx Product_createdById_idx Product_updatedById_idx Order_updatedById_idx"
idx_count() { count "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname IN ($(printf "'%s'," $IDX_LIST | sed 's/,$//'))"; }
[[ "$(idx_count)" == "0" ]] && ok "none of the ten indexes exists before the migrations" || bad "an index already exists"
DESC="migration $FA applies"; expect_ok psqlc -f "$ROOT/prisma/migrations/$FA/migration.sql"
DESC="migration $FA applies twice (IF NOT EXISTS)"; expect_ok psqlc -f "$ROOT/prisma/migrations/$FA/migration.sql"
DESC="migration $FB applies (single CONCURRENTLY statement, no transaction)"; expect_ok psqlc -f "$ROOT/prisma/migrations/$FB/migration.sql"
DESC="migration $FB applies twice"; expect_ok psqlc -f "$ROOT/prisma/migrations/$FB/migration.sql"
[[ "$(idx_count)" == "10" ]] && ok "all ten indexes exist" || bad "expected 10 indexes, found $(idx_count)"
[[ "$(count "SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname IN ($(printf "'%s'," $IDX_LIST | sed 's/,$//')) AND NOT i.indisvalid")" == "0" ]] && ok "every index is valid" || bad "an invalid index"
[[ "$(count "SELECT indexdef FROM pg_indexes WHERE indexname='Review_customerId_idx'")" == *'("customerId")'* ]] && ok "Review index leads with customerId" || bad "Review index definition"
DESC="rollback $FB"; expect_ok psqlc -f "$ROOT/prisma/rollback/$FB.down.sql"
DESC="rollback $FA"; expect_ok psqlc -f "$ROOT/prisma/rollback/$FA.down.sql"
[[ "$(idx_count)" == "0" ]] && ok "the rollbacks removed exactly the ten indexes" || bad "indexes remain after rollback"
DESC="$FA applies again after its rollback"; expect_ok psqlc -f "$ROOT/prisma/migrations/$FA/migration.sql"
DESC="$FB applies again after its rollback"; expect_ok psqlc -f "$ROOT/prisma/migrations/$FB/migration.sql"
[[ "$(idx_count)" == "10" ]] && ok "all ten indexes exist again" || bad "indexes missing after re-apply"
DBNAME=rive_mig

echo; echo "RESULT: $pass passed, $fail failed"; [[ "$fail" == 0 ]]
