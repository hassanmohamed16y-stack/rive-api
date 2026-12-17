#!/bin/sh
# Proves an off-server backup can be opened and is recent. Usage: BACKUP_PASSPHRASE=... sh deploy/check-offsite-backup.sh rive-DATE.dump.enc
# Decrypts to a temporary file, lists its contents with pg_restore --list (needs postgresql-client), prints the age of the file, deletes the copy.
# RPO = how old the newest copy is; RTO = how long this plus pg_restore takes (see docs/OPERATIONS_RUNBOOK.md).
set -eu
f="${1:?usage: check-offsite-backup.sh <file.dump.enc>}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE}"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
. "$(dirname "$0")/backup-crypto.sh"
rive_decrypt_backup "$f" "$tmp" || { echo "CANNOT DECRYPT: wrong BACKUP_PASSPHRASE or a damaged file" >&2; exit 1; }
tables=$(pg_restore --list "$tmp" | grep -c 'TABLE DATA' || true)
age_h=$(( ( $(date +%s) - $(stat -c %Y "$f") ) / 3600 ))
echo "OK: decrypts, $tables tables with data, file is ${age_h} hours old"
[ "$tables" -gt 0 ] || { echo "the dump has no table data" >&2; exit 1; }
