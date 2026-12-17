#!/usr/bin/env bash
# Pull the latest code of all three repos and rebuild what changed.
# Run as root on the server:  bash /opt/rive/rive-backend/deploy/update.sh
#
# Works for both setups:
#   - lite (database on Neon):  docker-compose.lite.yml + docker-compose.web.yml
#   - full (own Postgres):      docker-compose.yml
set -euo pipefail
BASE=/opt/rive
DEPLOY="$BASE/rive-backend/deploy"
for REPO in rive-backend rive-admin rive-store; do
  echo "==> $REPO"
  git -C "$BASE/$REPO" pull -q --ff-only origin main
done
cd "$DEPLOY"

# The full setup keeps its own Postgres password in .env; the lite one does not.
if grep -qE '^POSTGRES_PASSWORD=.+' .env 2>/dev/null; then
  FILES=(-f docker-compose.yml)
  echo "==> setup: full"
else
  FILES=(-f docker-compose.lite.yml)
  [ -f docker-compose.web.yml ] && FILES+=(-f docker-compose.web.yml)
  echo "==> setup: lite (database on Neon) + store + dashboard"
fi

# Full setup only: make sure n8n has its own limited database role (idempotent, P2-D-001).
if [ "${FILES[*]}" = "-f docker-compose.yml" ] && grep -qE '^N8N_DB_PASSWORD=.+' .env 2>/dev/null; then
  bash ./n8n-db-role.sh
fi

# The store refuses guest checkout (503) in production without GUEST_SESSION_SECRET: older .env files do not have it. Add it once, never overwrite.
if ! grep -qE '^GUEST_SESSION_SECRET=.+' .env 2>/dev/null; then
  umask 077
  printf 'GUEST_SESSION_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
  echo "==> added GUEST_SESSION_SECRET to .env (new random value)"
fi

docker compose "${FILES[@]}" build --pull
docker compose "${FILES[@]}" up -d
docker image prune -f >/dev/null
docker compose "${FILES[@]}" ps
echo "==> updated"
