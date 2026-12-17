#!/usr/bin/env bash
# Local, throw-away copy of the production stack (Postgres 16, backend, admin, store, n8n, Caddy, cron, backup) on THIS machine.
# Nothing here is real: third-party keys are fake placeholders, every secret is generated for the run, the domain is "rive.test"
# (Caddy serves it with its own local certificate). Nothing calls Paymob, Meta, Telegram, Cloudinary, Resend, Neon or any real host.
#
#   bash deploy/local-stack.sh up        build + start from zero, migrate, seed the owner (password from RIVE_LOCAL_ADMIN_PASSWORD or generated)
#   bash deploy/local-stack.sh smoke     open every public page and the admin through Caddy, print status codes
#   bash deploy/local-stack.sh down      stop and DELETE containers, volumes and the generated deploy/.env
#
# Layout it expects (same as the server): three folders side by side called rive-backend, rive-admin, rive-store.
# With the "-2" checkouts use:  RIVE_STACK_ROOT=/some/dir  (the script makes the three folders there as symlinks).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKEND_REPO="$(cd "$HERE/.." && pwd)"
ADMIN_REPO="${RIVE_ADMIN_REPO:-$BACKEND_REPO/../rive-dashboard}"
STORE_REPO="${RIVE_STORE_REPO:-$BACKEND_REPO/../rive-storefront}"
ROOT="${RIVE_STACK_ROOT:-$BACKEND_REPO/../stack}"
N8N_VERSION="${N8N_VERSION:-2.50.12}"
# The local domain must have a registrable domain (admin.rive.test and api.rive.test are the SAME site): with admin.localhost / api.localhost
# browsers treat them as different sites and never send the SameSite session cookies. Add to /etc/hosts:
#   127.0.0.1 rive.test www.rive.test admin.rive.test api.rive.test n8n.rive.test
D="${RIVE_LOCAL_DOMAIN:-rive.test}"
secret() { openssl rand -hex "${1:-32}"; }

link_layout() {
  mkdir -p "$ROOT"
  ln -sfn "$(cd "$BACKEND_REPO" && pwd)" "$ROOT/rive-backend"
  ln -sfn "$(cd "$ADMIN_REPO" && pwd)" "$ROOT/rive-admin"
  ln -sfn "$(cd "$STORE_REPO" && pwd)" "$ROOT/rive-store"
}
# RIVE_LOCAL_NO_APK=1 (default here): the Alpine package mirror may be unreachable (sandbox / offline). The base image already ships
# libssl.so.3, which is all Prisma needs, so the build copies of the Dockerfiles drop only the `apk` lines. The files in the repo are
# NOT changed and the server build still runs `apk upgrade`. cron and backup are left out locally (they install packages at start).
OVERRIDE=()
prepare_local_build() {
  [ "${RIVE_LOCAL_NO_APK:-1}" = 1 ] || return 0
  local d="$ROOT/.local-build"; mkdir -p "$d"
  # Behind a sandbox proxy the build containers need the proxy and its CA (RIVE_LOCAL_BUILD_PROXY / RIVE_LOCAL_BUILD_CA); on a normal
  # machine leave both unset and nothing extra is added.
  local extra=""
  if [ -n "${RIVE_LOCAL_BUILD_CA:-}" ]; then
    extra="COPY --from=ca $(basename "$RIVE_LOCAL_BUILD_CA") /ca.crt\nENV NODE_EXTRA_CA_CERTS=/ca.crt npm_config_cafile=/ca.crt SSL_CERT_FILE=/ca.crt HTTPS_PROXY=${RIVE_LOCAL_BUILD_PROXY:-} HTTP_PROXY=${RIVE_LOCAL_BUILD_PROXY:-}"
  fi
  for pair in "backend:$ROOT/rive-backend/Dockerfile" "admin:$ROOT/rive-backend/deploy/dockerfiles/admin.Dockerfile" "store:$ROOT/rive-backend/deploy/dockerfiles/store.Dockerfile"; do
    sed -E '/^RUN apk /d' "${pair#*:}" | sed -E "/^FROM .* AS (build|builder)\$/a $extra" > "$d/${pair%%:*}.Dockerfile"
    # Prisma finds libssl by running `openssl version`; the apk step that installs the CLI is skipped here, so a one-line stand-in
    # reports the library version that really is in the image (libssl.so.3).
    if [ "${pair%%:*}" = backend ]; then sed -i -E "/^FROM node:22-alpine AS (builder|runner)\$/a RUN printf '#!/bin/sh\\\\necho \"OpenSSL 3.3.2 3 Sep 2024\"\\\\n' > /usr/bin/openssl \&\& chmod +x /usr/bin/openssl" "$d/backend.Dockerfile"; fi
  done
  # .test is not a name Caddy always treats as local, so ask for its own local CA explicitly (never contacts Let's Encrypt).
  awk 'NR==1{print; print "\tlocal_certs"; next} 1' "$ROOT/rive-backend/deploy/Caddyfile" > "$d/Caddyfile"
  local net="" ctx=""
  if [ -n "${RIVE_LOCAL_BUILD_CA:-}" ]; then net="network: host,"; ctx="additional_contexts: { ca: $(dirname "$RIVE_LOCAL_BUILD_CA") },"; fi
  cat > "$d/override.yml" <<EOF
services:
  backend: { build: { $net $ctx dockerfile: $d/backend.Dockerfile } }
  admin:   { build: { $net $ctx dockerfile: $d/admin.Dockerfile } }
  # Inside the compose network the local domain must lead to Caddy (on a server real DNS does this), and Caddy's local certificate
  # is not trusted by Node, so only for this local copy the store skips certificate checks.
  store:   { build: { $net $ctx dockerfile: $d/store.Dockerfile }, environment: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }
  caddy:   { networks: { web: { aliases: [$D, www.$D, admin.$D, api.$D] }, automation: { aliases: [n8n.$D] } }, volumes: ["$d/Caddyfile:/etc/caddy/Caddyfile:ro"] }
  # Some sandboxes have no IPv6 at all; n8n listens on :: by default and would crash-loop there. Local copy only.
  n8n:     { environment: { N8N_LISTEN_ADDRESS: "0.0.0.0" } }
  cron:    { profiles: [local-off] }
  backup:  { profiles: [local-off] }
EOF
  OVERRIDE=(-f docker-compose.yml -f "$d/override.yml")
}
dc() { prepare_local_build; (cd "$ROOT/rive-backend/deploy" && docker compose "${OVERRIDE[@]}" "$@"); }

write_env() {
  local f="$ROOT/rive-backend/deploy/.env"
  [ -s "$f" ] && { echo "using existing $f"; return; }
  umask 077
  local n8n_token; n8n_token=$(secret 32)
  cat > "$f" <<EOF
# LOCAL TEST ONLY. Generated by deploy/local-stack.sh; every value is fake or random. Never reuse on a server.
DOMAIN=$D
ACME_EMAIL=local@example.com
POSTGRES_PASSWORD=$(secret 24)
JWT_SECRET=$(secret 32)
JWT_EXPIRATION=15m
INTERNAL_CRON_SECRET=$(secret 32)
GUEST_SESSION_SECRET=$(secret 32)
TWO_FACTOR_ENCRYPTION_KEY=$(secret 32)
N8N_ENCRYPTION_KEY=$(secret 32)
N8N_VERSION=$N8N_VERSION
RIVE_AGENT_WEBHOOK_SECRET=$(secret 32)
AGENT_N8N_TOKEN=$n8n_token
AGENT_SERVICE_TOKEN=
AGENT_SERVICE_TOKENS=n8n|read+orders:write+alerts:write|$n8n_token
N8N_DB_PASSWORD=$(secret 24)
N8N_UI_ALLOWED_IPS=
AGENT_EVENTS_ENABLED=false
AGENT_EVENTS_TEST=false
ADMIN_INITIAL_PASSWORD=${RIVE_LOCAL_ADMIN_PASSWORD:-Local-$(secret 9)}
SEED_ADMIN_EMAIL=owner@$D
PAYMOB_API_KEY=fake-local-paymob-key
PAYMOB_HMAC_SECRET=fake-local-paymob-hmac
PAYMOB_INTEGRATION_ID_CARD=1
CLOUDINARY_CLOUD_NAME=fake-local
CLOUDINARY_API_KEY=1
CLOUDINARY_API_SECRET=fake-local-cloudinary-secret
EMAIL_PROVIDER_API_KEY=fake-local-email-key
EMAIL_FROM_ADDRESS=no-reply@example.com
EOF
}

CURL=(curl -sk --noproxy "*" -o /dev/null -m 20 --resolve "$D:443:127.0.0.1" --resolve "www.$D:443:127.0.0.1" --resolve "admin.$D:443:127.0.0.1" --resolve "api.$D:443:127.0.0.1" --resolve "n8n.$D:443:127.0.0.1")
code() { "${CURL[@]}" -w '%{http_code}' "$@"; }

case "${1:-}" in
  up)
    link_layout; write_env
    STORE_BUILD_USE_STUB_API=1 dc build
    dc up -d postgres
    dc run --rm --entrypoint sh backend -c "npx prisma migrate deploy && node scripts/seed.js"
    dc up -d
    echo "waiting for the API..."; for i in $(seq 1 60); do [ "$(code https://api.$D/api/v1/health/live)" = 200 ] && break; sleep 3; done
    dc ps ;;
  smoke)
    for u in https://$D/ https://$D/shop https://$D/cart https://$D/checkout https://$D/track https://$D/robots.txt https://$D/sitemap.xml \
             https://admin.$D/ https://admin.$D/login https://admin.$D/dashboard https://api.$D/api/v1/health/live https://api.$D/api/v1/products https://api.$D/api/v1/categories \
             https://api.$D/api/v1/internal/expire-reservations https://api.$D/api/v1/agent/orders https://n8n.$D/; do
      printf '%s %s\n' "$(code "$u")" "$u"
    done ;;
  fixture)
    # A few clearly-labelled LOCAL-TEST rows so the pages have something to show, created through the real admin API (the repo ships no
    # demo data). Opens the store (maintenance off). Only for this throw-away stack.
    PW="$(grep '^ADMIN_INITIAL_PASSWORD=' "$ROOT/rive-backend/deploy/.env" | cut -d= -f2-)"
    EM="$(grep '^SEED_ADMIN_EMAIL=' "$ROOT/rive-backend/deploy/.env" | cut -d= -f2-)"
    RES=(--resolve "api.$D:443:127.0.0.1")
    TOKEN="$(curl -sk --noproxy "*" -m 30 "${RES[@]}" -X POST https://api.$D/api/v1/auth/login -H 'content-type: application/json' -d "{\"email\":\"$EM\",\"password\":\"$PW\"}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["accessToken"])')"
    api() { curl -sk --noproxy "*" -m 30 --resolve "api.$D:443:127.0.0.1" -X "$1" "https://api.$D$2" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "${3:-{\}}" -w ' [%{http_code}]\n'; }
    api POST /api/v1/categories '{"name":"LOCAL-TEST Category","slug":"local-test-category"}'
    api POST /api/v1/shipping-zones '{"cityLabel":"LOCAL-TEST Zone","price":50,"estimatedDays":3,"isActive":true}'
    api POST /api/v1/products '{"name":"LOCAL-TEST Product","slug":"local-test-product","price":500,"status":"ACTIVE","categorySlug":"local-test-category","variants":[{"sku":"LT-1-M","size":"M","price":500,"stock":50,"isAvailable":true}]}'
    api PATCH /api/v1/settings/site '{"isMaintenanceMode":false,"codEnabled":true}' ;;
  down)
    dc down -v --remove-orphans || true
    rm -f "$ROOT/rive-backend/deploy/.env" ;;
  *) echo "usage: $0 up|fixture|smoke|down"; exit 2 ;;
esac
