#!/usr/bin/env bash
# Import the n8n workflows and their credentials into the RUNNING n8n container.
# Secrets are read from deploy/.env on the host and handed to ONE command inside the container; they are never part of the n8n
# container's own environment, so a workflow Code node cannot read them (N8N_BLOCK_ENV_ACCESS_IN_NODE=true). Importing replaces
# every workflow and leaves it INACTIVE: publish them yourself afterwards (docs/DEPLOY_STAGING.md section 6).
#   bash deploy/n8n/import.sh                     (full setup)
#   COMPOSE_FILES="-f docker-compose.lite.yml" bash deploy/n8n/import.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY="$(dirname "$HERE")"
cd "$DEPLOY"
[ -f .env ] || { echo "deploy/.env not found"; exit 1; }
read -r -a FILES <<<"${COMPOSE_FILES:--f docker-compose.yml}"
DC=(docker compose "${FILES[@]}")
# Values are READ from .env, never executed (a `source` would run $(...), `;` or `&` found in a pasted key; same rule as the other scripts).
# shellcheck source=deploy/env-file.sh
. "$HERE/../env-file.sh"
for v in AGENT_N8N_TOKEN ALLOWED_TEST_RECIPIENTS ANTHROPIC_API_KEY ANTHROPIC_API_URL ANTHROPIC_MODEL BOSTA_API_BASE BOSTA_API_KEY \
  BOSTA_AUTO_CREATE BOSTA_WEBHOOK_SECRET DOMAIN RIVE_API_URL SEND_MODE TELEGRAM_BOT_TOKEN TELEGRAM_OWNER_CHAT_ID; do
  export "$v=$(env_value ./.env "$v")"
done
# Handed to the container BY NAME (`-e NAME`): the value comes from this shell's environment and never appears on a command line (ps).
RIVE_API_URL="${RIVE_API_URL:-http://backend:3000}"; export RIVE_API_URL
export SITE_DOMAIN="$DOMAIN" N8N_HOST="n8n.$DOMAIN"
R=/tmp/rive-import
"${DC[@]}" exec -T n8n sh -c "rm -rf $R && mkdir -p $R"
"${DC[@]}" cp "$HERE/prepare-workflows.cjs" n8n:$R/prepare-workflows.cjs
"${DC[@]}" cp "$HERE/credentials.cjs" n8n:$R/credentials.cjs
"${DC[@]}" cp "$DEPLOY/n8n-workflows" n8n:$R/src
cleanup() { "${DC[@]}" exec -T n8n rm -rf "$R" >/dev/null 2>&1 || true; }
trap cleanup EXIT
# 1. settings (not secret) are written into the workflow files
"${DC[@]}" exec -T \
  -e RIVE_API_URL -e SITE_DOMAIN -e N8N_HOST \
  -e SEND_MODE -e ALLOWED_TEST_RECIPIENTS -e BOSTA_AUTO_CREATE \
  -e ANTHROPIC_MODEL -e BOSTA_API_BASE -e ANTHROPIC_API_URL -e TELEGRAM_OWNER_CHAT_ID \
  -e TELEGRAM_BOT_TOKEN -e BOSTA_API_KEY -e ANTHROPIC_API_KEY \
  n8n node $R/prepare-workflows.cjs $R/src $R/out
# 2. secrets become encrypted n8n credentials (existing ones with the same id are replaced)
"${DC[@]}" exec -T \
  -e AGENT_N8N_TOKEN -e RIVE_API_URL -e TELEGRAM_BOT_TOKEN \
  -e BOSTA_API_KEY -e BOSTA_API_BASE -e ANTHROPIC_API_URL -e ANTHROPIC_API_KEY -e BOSTA_WEBHOOK_SECRET \
  n8n node $R/credentials.cjs $R/creds.json
"${DC[@]}" exec -T n8n n8n import:credentials --input=$R/creds.json
"${DC[@]}" exec -T n8n n8n import:workflow --separate --input=$R/out
echo "Imported. Every workflow is INACTIVE. Publish, in this order: P0-01 (wfp001), P1-08 (wfp108), P1-05 (wfp105), then the rest you use."
