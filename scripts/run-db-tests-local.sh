#!/usr/bin/env bash
# Runs the DB-gated jest specs against a THROWAWAY local PostgreSQL started just for this run (unix socket only, temp directory, removed at
# the end). The schema is created by applying prisma/migrations/*/migration.sql with psql; nothing else (no .env, no DATABASE_URL, no network).
# Usage: bash scripts/run-db-tests-local.sh [jest path pattern...]      (default: every spec that is DB-gated)
set -euo pipefail
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; SOCK="$TMP/sock"; DATA="$TMP/data"; mkdir -p "$SOCK"
AS=(); if [[ "$(id -u)" == 0 ]]; then chmod 755 "$TMP"; chown postgres "$SOCK" "$TMP"; AS=(runuser -u postgres --); fi
trap '"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
"${AS[@]}" "$PG_BIN/initdb" -D "$DATA" -A trust -U postgres -E UTF8 --locale=C.UTF-8 >/dev/null
"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -o "-c listen_addresses='' -c unix_socket_directories=$SOCK -c max_connections=200" -w -l "$TMP/pg.log" start >/dev/null
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_test
for f in "$ROOT"/prisma/migrations/*/migration.sql; do
  "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U postgres -d rive_test -f "$f" >/dev/null
done
(cd "$ROOT" && npx prisma generate >/dev/null)
export DATABASE_URL="postgresql://postgres@localhost/rive_test?host=$SOCK"
export DIRECT_DATABASE_URL="$DATABASE_URL"
export RUN_DATABASE_INTEGRATION_TESTS=true
cd "$ROOT"
PATTERNS=("$@")
node --max-old-space-size=4096 ./node_modules/jest/bin/jest.js --runInBand "${PATTERNS[@]}"
