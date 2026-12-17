#!/bin/sh
# Runs once, on the very first start of an empty Postgres volume (P2-D-001).
# n8n gets its OWN limited role and database: it cannot read or change the store's data, and a leaked n8n login is not a database login
# for the store. The password comes from N8N_DB_PASSWORD (deploy/.env). Existing servers: bash deploy/n8n-db-role.sh (idempotent).
set -e
: "${N8N_DB_PASSWORD:?N8N_DB_PASSWORD is not set}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -v pw="$N8N_DB_PASSWORD" <<'SQL'
CREATE ROLE n8n LOGIN PASSWORD :'pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE n8n OWNER n8n;
REVOKE CONNECT ON DATABASE rive FROM PUBLIC;
GRANT CONNECT ON DATABASE rive TO rive;
SQL
