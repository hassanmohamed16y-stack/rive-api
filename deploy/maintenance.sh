#!/usr/bin/env bash
# B10: switch the store's maintenance mode from the server, without the admin screen (use it when the admin cannot log in).
#   bash deploy/maintenance.sh status | on | off
# It changes the two flags the backend reads (SiteSettings.isMaintenanceMode and SystemSettings.maintenanceMode) inside the
# Postgres container (full setup). For the lite setup (Neon) run the printed SQL against DIRECT_DATABASE_URL yourself:  bash deploy/maintenance.sh --sql on
# Changes nothing else, and shows the resulting state. Compose command: RIVE_COMPOSE="docker compose -f docker-compose.yml" (default: docker compose).
set -euo pipefail
cd "${RIVE_DEPLOY_DIR:-$(cd "$(dirname "$0")" && pwd)}"
DC=${RIVE_COMPOSE:-docker compose}

MODE="" SQL_ONLY=0
for a in "$@"; do case "$a" in --sql) SQL_ONLY=1 ;; on|off|status) MODE=$a ;; *) echo "usage: maintenance.sh [--sql] status|on|off" >&2; exit 64 ;; esac; done
[ -n "$MODE" ] || { echo "usage: maintenance.sh [--sql] status|on|off" >&2; exit 64; }

SHOW='SELECT (SELECT "isMaintenanceMode" FROM "SiteSettings" WHERE id='"'default'"') AS site, (SELECT "maintenanceMode" FROM "SystemSettings" WHERE id='"'default'"') AS system;'
case "$MODE" in
  on) V=true ;;
  off) V=false ;;
  status) V="" ;;
esac
if [ -n "$V" ]; then
  SQL='BEGIN; UPDATE "SiteSettings" SET "isMaintenanceMode"='$V' WHERE id='"'default'"'; INSERT INTO "SystemSettings"(id,"maintenanceMode","updatedAt") VALUES ('"'default'"','$V',now()) ON CONFLICT (id) DO UPDATE SET "maintenanceMode"='$V'; COMMIT; '"$SHOW"
else
  SQL=$SHOW
fi

if [ "$SQL_ONLY" = 1 ]; then echo "$SQL"; exit 0; fi
OUT=$(printf '%s\n' "$SQL" | $DC exec -T postgres psql -U rive -d rive -v ON_ERROR_STOP=1 -At -F ' ') || { echo "could not reach the database container (is this the full setup? use --sql for Neon)" >&2; exit 2; }
STATE=$(printf '%s\n' "$OUT" | tail -n 1)
echo "maintenance flags (site system): $STATE"
case "$STATE" in "t t"|"t "*|*" t") echo "STORE IS IN MAINTENANCE MODE" ;; *) echo "store is open" ;; esac
