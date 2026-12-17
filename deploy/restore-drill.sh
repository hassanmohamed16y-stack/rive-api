#!/usr/bin/env bash
# Restore drill: proves a backup file can really be restored, without touching the live database.
#
#   bash deploy/restore-drill.sh                      # newest backups/rive-20*.dump
#   bash deploy/restore-drill.sh backups/rive-2026-01-01_0330.dump
#   BACKUP_PASSPHRASE=... bash deploy/restore-drill.sh rive-2026-01-01_0330.dump.enc     # an off-server (encrypted) copy
#   bash deploy/restore-drill.sh --compare-live       # also compare with the live database (only meaningful right after a backup)
#
# What it does: sha256 of the file, restore into a throw-away database inside the running Postgres container (--exit-on-error,
# one transaction), exact row count of every table, a fingerprint of the structure (db-fingerprint.sql), then drops the scratch
# database. Writes backups/restore-drill-<stamp>.txt with COUNTS AND CHECKSUMS ONLY (no row data, no secrets). Exit 0 only if every step passed.
# Compose command: RIVE_COMPOSE="docker compose -f docker-compose.yml -f override.yml" (default: docker compose).
set -euo pipefail
umask 077
cd "${RIVE_DEPLOY_DIR:-$(cd "$(dirname "$0")" && pwd)}"
DC=${RIVE_COMPOSE:-docker compose}
COMPARE=0; FILE=""
for a in "$@"; do case "$a" in --compare-live) COMPARE=1 ;; *) FILE="$a" ;; esac; done
[ -n "$FILE" ] || FILE=$(ls -1t backups/rive-20*.dump 2>/dev/null | head -n 1 || true)
[ -n "$FILE" ] && [ -s "$FILE" ] || { echo "DRILL FAILED: no backup file found (give one as an argument)" >&2; exit 2; }
STAMP=$(date +%Y-%m-%d_%H%M%S)
REPORT="backups/restore-drill-$STAMP.txt"
SCRATCH="rive_drill_$$"
WORK=$(mktemp -d); chmod 700 "$WORK"
psql_() { $DC exec -T postgres psql -U rive -v ON_ERROR_STOP=1 -At "$@"; }
cleanup() { psql_ -d postgres -c "DROP DATABASE IF EXISTS \"$SCRATCH\"" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "DRILL FAILED: $*" >&2; { echo "result=FAILED"; echo "reason=$*"; } >> "$REPORT" 2>/dev/null || true; exit 1; }

DUMP="$FILE"
if [ "${FILE##*.}" = "enc" ]; then
  : "${BACKUP_PASSPHRASE:?an encrypted copy needs BACKUP_PASSPHRASE}"
  # shellcheck disable=SC1091
  . ./backup-crypto.sh
  rive_decrypt_backup "$FILE" "$WORK/plain.dump" || fail "cannot decrypt $FILE (wrong passphrase or damaged file)"
  DUMP="$WORK/plain.dump"
fi
SUM=$(sha256sum "$DUMP" | cut -d' ' -f1)
SIZE=$(wc -c < "$DUMP" | tr -d ' ')
AGE_H=$(( ( $(date +%s) - $(stat -c %Y "$FILE") ) / 3600 ))
START=$(date +%s)

psql_ -d postgres -c "CREATE DATABASE \"$SCRATCH\"" >/dev/null || fail "cannot create the scratch database"
$DC exec -T postgres pg_restore -U rive -d "$SCRATCH" --exit-on-error --single-transaction --no-owner < "$DUMP" 2> "$WORK/restore.err" \
  || fail "pg_restore failed: $(head -c 300 "$WORK/restore.err" | tr '\n' ' ')"
SECS=$(( $(date +%s) - START ))

psql_ -d "$SCRATCH" < db-fingerprint.sql > "$WORK/fp.txt" || fail "fingerprint of the restored copy failed"
TABLES=$(grep -c '^table|' "$WORK/fp.txt" || true)
ROWS=$(awk -F'|' '$1=="table"{s+=$3} END{print s+0}' "$WORK/fp.txt")
MIGS=$(psql_ -d "$SCRATCH" -c 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')
[ "$TABLES" -gt 0 ] || fail "restored database has no tables"
FPSUM=$(sha256sum "$WORK/fp.txt" | cut -d' ' -f1)

LIVE="not compared"
if [ "$COMPARE" = 1 ]; then
  psql_ -d rive < db-fingerprint.sql > "$WORK/live.txt" || fail "fingerprint of the live database failed"
  if cmp -s "$WORK/fp.txt" "$WORK/live.txt"; then LIVE="identical"; else LIVE="DIFFERENT ($(diff "$WORK/fp.txt" "$WORK/live.txt" | grep -c '^[<>]') lines; normal if the shop took orders after the backup)"; fi
fi

{
  echo "restore drill $STAMP"
  echo "file=$(basename "$FILE")"
  echo "file_age_hours=$AGE_H"
  echo "file_bytes=$SIZE"
  echo "file_sha256=$SUM"
  echo "restore_seconds=$SECS"
  echo "tables=$TABLES"
  echo "total_rows=$ROWS"
  echo "migrations_applied=$MIGS"
  echo "fingerprint_sha256=$FPSUM"
  echo "live_comparison=$LIVE"
  echo "--- rows per table"
  awk -F'|' '$1=="table"{print $2"="$3}' "$WORK/fp.txt" | sort
  echo "result=OK"
} | tee "$REPORT"
[ "$LIVE" = "${LIVE#DIFFERENT}" ] || [ "$COMPARE" = 0 ] || echo "note: differences are expected if data changed since the backup" >&2
