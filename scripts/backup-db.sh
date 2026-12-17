#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# RIVÉ Backend Database Backup Script
# ==============================================================================
# Usage:
#   ./scripts/backup-db.sh [OUTPUT_FILE]
#
# Environment variables:
#   DIRECT_DATABASE_URL or DATABASE_URL: PostgreSQL connection string
# ==============================================================================

DB_URL="${DIRECT_DATABASE_URL:-${DATABASE_URL:-}}"

if [ -z "${DB_URL}" ]; then
  echo "Error: Neither DIRECT_DATABASE_URL nor DATABASE_URL environment variable is set." >&2
  echo "Usage: DIRECT_DATABASE_URL='postgresql://...' ./scripts/backup-db.sh [OUTPUT_FILE]" >&2
  exit 1
fi

TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
BACKUP_DIR="${BACKUP_DIR:-./backups}"
OUTPUT_FILE="${1:-${BACKUP_DIR}/rive_backup_${TIMESTAMP}.sql.gz}"

mkdir -p "$(dirname "${OUTPUT_FILE}")"

echo "=== Starting database backup ==="
echo "Target: ${OUTPUT_FILE}"

# Written to a .partial file and renamed only after it is proven to be a real dump: a failed or empty dump must never
# be left behind under the final name (it would look like a backup that cannot be restored).
PARTIAL="${OUTPUT_FILE}.partial"
trap 'rm -f "${PARTIAL}"' EXIT
pg_dump "${DB_URL}" --clean --if-exists --no-owner --no-privileges | gzip > "${PARTIAL}"

if ! gzip -t "${PARTIAL}" 2>/dev/null; then
  echo "Error: the backup is not a valid gzip file; nothing was kept." >&2
  exit 1
fi
# pg_dump ends a complete plain-text dump with this marker, and a real schema has CREATE TABLE statements.
# (No `grep -q` here: it exits early, gzip then dies of SIGPIPE and `pipefail` would report a healthy dump as failed.)
if ! gzip -dc "${PARTIAL}" | grep "PostgreSQL database dump complete" >/dev/null; then
  echo "Error: the dump is empty or incomplete (no end-of-dump marker); nothing was kept." >&2
  exit 1
fi
if ! gzip -dc "${PARTIAL}" | grep "CREATE TABLE" >/dev/null; then
  echo "Error: the dump contains no tables; nothing was kept." >&2
  exit 1
fi
mv "${PARTIAL}" "${OUTPUT_FILE}"

echo "=== Backup completed successfully ==="
echo "File size: $(du -h "${OUTPUT_FILE}" | cut -f1)"
