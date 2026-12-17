#!/usr/bin/env bash
# Idempotent: gives an EXISTING full-stack server the limited n8n database role (P2-D-001). Run once, as root, from deploy/:
#   bash n8n-db-role.sh        (needs N8N_DB_PASSWORD in .env; setup.sh writes it for new servers)
# What it does: creates role "n8n" (no superuser/createdb/createrole), makes it the owner of the n8n database and of the tables inside it,
# and removes its access to the store database. The store's own role "rive" is not touched. Then restart n8n: docker compose up -d n8n
set -euo pipefail
cd "$(dirname "$0")"
PW=$(grep -E '^N8N_DB_PASSWORD=' .env | head -1 | cut -d= -f2-)
[ -n "$PW" ] || { echo "N8N_DB_PASSWORD is empty in deploy/.env" >&2; exit 1; }
dc() { docker compose -f docker-compose.yml "$@"; }
dc exec -T postgres psql -v ON_ERROR_STOP=1 -U rive -d postgres -v pw="$PW" <<'SQL'
SELECT 'CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'n8n') \gexec
ALTER ROLE n8n LOGIN PASSWORD :'pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
SELECT 'CREATE DATABASE n8n OWNER n8n' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'n8n') \gexec
ALTER DATABASE n8n OWNER TO n8n;
REVOKE CONNECT ON DATABASE rive FROM PUBLIC;
GRANT CONNECT ON DATABASE rive TO rive;
SQL
dc exec -T postgres psql -v ON_ERROR_STOP=1 -U rive -d n8n <<'SQL'
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP EXECUTE format('ALTER TABLE public.%I OWNER TO n8n', r.tablename); END LOOP;
  FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP EXECUTE format('ALTER SEQUENCE public.%I OWNER TO n8n', r.sequencename); END LOOP;
END $$;
ALTER SCHEMA public OWNER TO n8n;
SQL
echo "n8n database role is in place. Now: docker compose up -d n8n"
