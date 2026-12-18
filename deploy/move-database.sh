#!/usr/bin/env bash
# Move the store database to a new, EMPTY Neon project (for example one in a region
# closer to the server). Run on the server as root:
#   bash /opt/rive/rive-backend/deploy/move-database.sh
#
# What it does, in order:
#   1. asks for the two new Neon links (typed hidden, never shown or saved in history)
#   2. stops the backend so nothing changes while copying
#   3. copies everything from the old database to the new one
#   4. proves the copy is complete: the restore must finish with NO error, then a full fingerprint of the old and
#      the new database must be identical (every table's exact row count, columns, constraints, indexes, sequences,
#      triggers, extensions, enum types and the Prisma migration history) - see deploy/db-fingerprint.sql
#   5. switches .env to the new links (old .env kept as a backup file) and starts again
# SAFETY (RIV-REV-077): any error stops the script at once. After a failed or unverified copy it NEVER switches .env,
# never starts the backend and never prints a success message. The old database and the old .env are untouched; the
# message tells you the one command that starts the store again on the OLD database.
# The old Neon project is not touched: keep it a few days as a backup, then delete it.
set -euo pipefail
umask 077
cd "$(dirname "$0")"

C="docker compose -f docker-compose.lite.yml -f docker-compose.web.yml"
PG_IMAGE="postgres:16"
WORK="$(mktemp -d /tmp/rive-move.XXXXXX)"
chmod 700 "$WORK"
SWITCHED=0

cleanup() {
  local rc=$?
  rm -rf "$WORK"   # the dump holds customer data: it never outlives the run
  if [ "$SWITCHED" = 0 ] && [ "$rc" != 0 ]; then
    echo >&2
    echo "!! STOPPED - the new database was NOT verified and was NOT switched to. .env is unchanged." >&2
    if [ "$BACKEND_STOPPED" = 1 ]; then
      echo "!! The store is currently stopped. To bring it back on the OLD database run:" >&2
      echo "!!   cd $(pwd) && $C up -d backend cron" >&2
    fi
    echo "!! Send a screenshot of the error." >&2
  fi
}
BACKEND_STOPPED=0
trap cleanup EXIT

env_value() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }

OLD_DIRECT="$(env_value DIRECT_DATABASE_URL)"
SITE_DOMAIN="$(env_value DOMAIN)"; SITE_DOMAIN="${SITE_DOMAIN:-riveeg.com}"
if [ -z "$OLD_DIRECT" ]; then
  echo "DIRECT_DATABASE_URL is missing in .env"; exit 1
fi

echo "Paste the NEW Neon links. They stay hidden while you paste (that is normal)."
read -rsp "1) NEW direct link (WITHOUT -pooler), then Enter: " NEW_DIRECT; echo
read -rsp "2) NEW pooled link (WITH -pooler), then Enter: " NEW_POOLED; echo

case "$NEW_DIRECT" in postgres://*|postgresql://*) ;; *) echo "Link 1 must start with postgresql://"; exit 1 ;; esac
case "$NEW_POOLED" in postgres://*|postgresql://*) ;; *) echo "Link 2 must start with postgresql://"; exit 1 ;; esac
case "$NEW_DIRECT" in *-pooler*) echo "Link 1 must be the direct one (no -pooler)"; exit 1 ;; esac
case "$NEW_POOLED" in *-pooler*) ;; *) echo "Link 2 must be the pooled one (with -pooler)"; exit 1 ;; esac
if [ "$NEW_DIRECT" = "$OLD_DIRECT" ]; then echo "That is the OLD database link."; exit 1; fi

# Same pool settings the server already uses.
for p in "connection_limit=10" "pool_timeout=30"; do
  case "$NEW_POOLED" in *"${p%%=*}="*) ;; *) case "$NEW_POOLED" in *\?*) NEW_POOLED="$NEW_POOLED&$p" ;; *) NEW_POOLED="$NEW_POOLED?$p" ;; esac ;; esac
done

# Links go in through the environment, so they never show up in the process list.
psql_in() { DB="$1" Q="$2" docker run --rm -e DB -e Q "$PG_IMAGE" sh -c 'psql "$DB" -At -v ON_ERROR_STOP=1 -c "$Q"'; }
# The full fingerprint query is read from deploy/db-fingerprint.sql (same file for the old and the new database).
fingerprint() { DB="$1" docker run --rm -i -e DB "$PG_IMAGE" sh -c 'psql "$DB" -At -v ON_ERROR_STOP=1' < "$FINGERPRINT_SQL"; }
FINGERPRINT_SQL="$(pwd)/db-fingerprint.sql"
[ -s "$FINGERPRINT_SQL" ] || { echo "db-fingerprint.sql is missing next to this script"; exit 1; }

echo "Checking the new database is reachable and empty..."
NEW_TABLES="$(psql_in "$NEW_DIRECT" "select count(*) from information_schema.tables where table_schema='public'")"
if [ "$NEW_TABLES" != "0" ]; then
  echo "The new database already has $NEW_TABLES tables. Use a NEW, empty Neon project."; exit 1
fi

echo "[1/5] Stopping the backend..."
$C stop backend cron
BACKEND_STOPPED=1

echo "[2/5] Copying the old database (a minute or two)..."
SRC="$OLD_DIRECT" docker run --rm -e SRC -v "$WORK:/out" "$PG_IMAGE" \
  sh -c 'pg_dump "$SRC" --format=custom --no-owner --no-acl --file=/out/rive.dump'
[ -s "$WORK/rive.dump" ] || { echo "The dump is missing or empty."; exit 1; }
# The archive must be readable and must contain table data before anything is written to the new database.
docker run --rm -v "$WORK:/out" "$PG_IMAGE" sh -c 'pg_restore --list /out/rive.dump' > "$WORK/rive.list" \
  || { echo "The dump is not a valid archive."; exit 1; }
grep -q "TABLE DATA" "$WORK/rive.list" || { echo "The dump holds no table data."; exit 1; }

echo "[3/5] Writing it into the new database (all or nothing: one transaction, stops at the first error)..."
DST="$NEW_DIRECT" docker run --rm -e DST -v "$WORK:/out" "$PG_IMAGE" \
  sh -c 'pg_restore --no-owner --no-acl --exit-on-error --single-transaction -d "$DST" /out/rive.dump'

echo "[4/5] Comparing EVERYTHING (every table's row count, schema, constraints, indexes, sequences, triggers, extensions, migrations)..."
OLD_FP="$(fingerprint "$OLD_DIRECT")"
NEW_FP="$(fingerprint "$NEW_DIRECT")"
[ -n "$OLD_FP" ] || { echo "Could not read the old database."; exit 1; }
if [ "$OLD_FP" != "$NEW_FP" ]; then
  echo "The new database is NOT identical to the old one. Differences (item | old / new):"
  diff <(printf '%s\n' "$OLD_FP") <(printf '%s\n' "$NEW_FP") | head -40 || true
  echo "NOT switching."; exit 1
fi
echo "    identical: $(printf '%s\n' "$OLD_FP" | wc -l) items compared"

echo "[5/5] Switching to the new database..."
BACKUP=".env.before-move-$(date +%Y%m%d-%H%M%S)"
cp -p .env "$BACKUP"
chmod 600 "$BACKUP"
NEW_P="$NEW_POOLED" NEW_D="$NEW_DIRECT" awk '
  /^DATABASE_URL=/        { print "DATABASE_URL=" ENVIRON["NEW_P"]; next }
  /^DIRECT_DATABASE_URL=/ { print "DIRECT_DATABASE_URL=" ENVIRON["NEW_D"]; next }
  { print }
' "$BACKUP" > .env.tmp
chmod 600 .env.tmp
mv .env.tmp .env
SWITCHED=1
$C up -d backend cron

echo "Waiting for the store to answer..."
for i in $(seq 1 30); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "https://${SITE_DOMAIN}/api/v1/settings/site/public" || true)"
  [ "$CODE" = 200 ] && break
  sleep 3
done
echo
if [ "$CODE" = 200 ]; then
  echo "DONE: the store now uses the new database."
else
  echo "WARNING: the store did not answer yet (code $CODE). To go back to the old database:"
  echo "  cp $BACKUP .env && $C up -d backend cron"
fi
echo "Old settings saved in: $(pwd)/$BACKUP"
echo "Last step: put the NEW direct link in deploy/.env on the server and restart the stack."
