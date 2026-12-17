#!/usr/bin/env bash
# Schema drift check on a THROWAWAY local PostgreSQL: applies every migration from an empty database, then `prisma migrate diff` between that
# database and prisma/schema.prisma must be empty (exit 0). Usage: bash scripts/check-schema-drift-local.sh
set -euo pipefail
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; SOCK="$TMP/sock"; DATA="$TMP/data"; mkdir -p "$SOCK"
AS=(); if [[ "$(id -u)" == 0 ]]; then chmod 755 "$TMP"; chown postgres "$SOCK" "$TMP"; AS=(runuser -u postgres --); fi
trap '"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
"${AS[@]}" "$PG_BIN/initdb" -D "$DATA" -A trust -U postgres -E UTF8 --locale=C.UTF-8 >/dev/null
"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -o "-c listen_addresses='' -c unix_socket_directories=$SOCK -c max_connections=200" -w -l "$TMP/pg.log" start >/dev/null
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_test
"$PG_BIN/createdb" -h "$SOCK" -U postgres rive_drift
for f in "$ROOT"/prisma/migrations/*/migration.sql; do
  "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U postgres -d rive_drift -f "$f" >/dev/null
done
export DATABASE_URL="postgresql://postgres@localhost/rive_drift?host=$SOCK"
export DIRECT_DATABASE_URL="$DATABASE_URL"
cd "$ROOT"
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code
echo "schema drift check: no difference"
if [[ "${WITH_SEED:-}" == "1" ]]; then
  echo "seed twice (the second run must not fail or duplicate):"
  export SEED_ADMIN_EMAIL="seed-check@example.test" ADMIN_INITIAL_PASSWORD="Seed-check-Passw0rd-123!"
  npx prisma generate >/dev/null && npx prisma db seed >/dev/null && npx prisma db seed >/dev/null && echo "seed twice: ok"
fi
if [[ -f "$ROOT/dist/src/prisma/client-factory.js" ]]; then
  # the COMPILED client (what the image runs) can connect and read, WASM query compiler included
  node -e 'const {createPrismaClient}=require("./dist/src/prisma/client-factory");const p=createPrismaClient();p.user.count().then(n=>{console.log("compiled client ok, users:",n);return p.$disconnect()}).catch(e=>{console.error(e);process.exit(1)})'
fi
