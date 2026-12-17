#!/bin/sh
# Daily dump of both databases (store + n8n). Keeps 14 days.
# Runs inside the "backup" container; files land in deploy/backups on the server.
#
# Off-server copy (BACKUP_RCLONE_REMOTE): the dump holds customer data, so it is ENCRYPTED before it leaves the server, with the same
# AUTHENTICATED format as the GitHub "Backup database" workflow (RIVEBK2 version 2, see backup-crypto.sh; passphrase BACKUP_PASSPHRASE,
# 16+ characters). To open a copy:   . ./backup-crypto.sh && rive_decrypt_backup rive-DATE.dump.enc rive.dump
# (files made before RIV-REV-019 are plain "openssl enc -d -aes-256-cbc -pbkdf2"; rive_decrypt_backup still opens them, with a warning).
# Without a passphrase nothing is uploaded (never a plain dump). Keep BACKUP_PASSPHRASE somewhere that is NOT this server and NOT GitHub
# only (a password manager): without it the copies cannot be opened.
set -eu
. "$(dirname "$0")/backup-crypto.sh"
STAMP=$(date +%Y-%m-%d_%H%M)
DIR="${BACKUP_DIR:-/backups}"
mkdir -p "$DIR"
# A dump is written to a .partial file and only becomes "$DB-$STAMP.dump" once it is proven to be a real backup. A failed, empty or
# unreadable dump must never sit next to the good ones looking like a backup (and must stop the script before old backups are pruned).
trap 'rm -f "$DIR"/*.dump.partial' EXIT
for DB in rive n8n; do
  PARTIAL="$DIR/$DB-$STAMP.dump.partial"
  rm -f "$PARTIAL"
  pg_dump -h postgres -U rive -d "$DB" -Fc -f "$PARTIAL"
  if [ ! -s "$PARTIAL" ]; then
    echo "$(date) BACKUP FAILED: the $DB dump is empty" >&2
    exit 1
  fi
  if command -v pg_restore >/dev/null 2>&1; then
    if ! LISTING=$(pg_restore --list "$PARTIAL"); then
      echo "$(date) BACKUP FAILED: the $DB dump cannot be read back (pg_restore --list)" >&2
      exit 1
    fi
    # The store database always has data (at least the migration history); a dump without any table data is not a backup of it.
    if [ "$DB" = rive ] && ! printf '%s\n' "$LISTING" | grep -q 'TABLE DATA'; then
      echo "$(date) BACKUP FAILED: the rive dump holds no table data" >&2
      exit 1
    fi
  fi
  mv "$PARTIAL" "$DIR/$DB-$STAMP.dump"
done
# Only this script's own daily dumps are pruned (rive-<date>.dump / n8n-<date>.dump). The safety dumps that wipe-database.sh and
# import-db.sh take right before a destructive step (rive-before-wipe-*, before-import-*, import-*) are never deleted here (P2-G-005).
find "$DIR" -maxdepth 1 \( -name 'rive-20*.dump' -o -name 'n8n-20*.dump' -o -name 'rive-20*.dump.enc' -o -name 'n8n-20*.dump.enc' \) -mtime +14 -delete
echo "$(date) backup ok: rive-$STAMP.dump n8n-$STAMP.dump"

# Copy outside the server too (if configured). RIV-REV-045: a failed or skipped off-server copy is NOT a success. The local
# backup is always kept, but the run ends with exit code 3 ("degraded": local ok, off-server missing) so cron / the container log /
# monitoring see it, and the status file keeps the time of the LAST successful off-server copy so its age is visible.
STATUS="$DIR/backup-status"
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
prev_offsite=""
[ -f "$STATUS" ] && prev_offsite=$(sed -n 's/^last_offsite_ok=//p' "$STATUS" | head -n 1)
offsite_ok=""
rc=0
if [ -z "${BACKUP_RCLONE_REMOTE:-}" ]; then
  # P2-G-005: backups that live only on this server are lost with it (disk loss, ransomware): degraded, not a success.
  echo "$(date) WARNING: NO OFF-SERVER COPY (BACKUP_RCLONE_REMOTE is empty): the backups exist only on this server (exit 3 = degraded)" >&2
  result="local-only"
  rc=3
elif [ -z "${BACKUP_PASSPHRASE:-}" ] || [ "${#BACKUP_PASSPHRASE}" -lt 16 ]; then
  echo "$(date) OFF-SERVER COPY SKIPPED: BACKUP_PASSPHRASE (16+ characters) is required, a plain dump is never uploaded (the local backup is kept)" >&2
  result="offsite-skipped"
  rc=3
else
  ok=1
  for DB in rive n8n; do
    rive_encrypt_backup "$DIR/$DB-$STAMP.dump" "$DIR/$DB-$STAMP.dump.enc" || ok=0
  done
  if [ "$ok" = 1 ] && command -v rclone >/dev/null 2>&1 \
    && rclone copy "$DIR/rive-$STAMP.dump.enc" "$BACKUP_RCLONE_REMOTE" \
    && rclone copy "$DIR/n8n-$STAMP.dump.enc" "$BACKUP_RCLONE_REMOTE"; then
    rclone delete "$BACKUP_RCLONE_REMOTE" --min-age 14d >/dev/null 2>&1 || true
    echo "$(date) off-server copy ok (encrypted): $BACKUP_RCLONE_REMOTE"
    offsite_ok=$(now_iso)
    result="ok"
  else
    echo "$(date) OFF-SERVER COPY FAILED (the local backup is kept; exit 3 = degraded)" >&2
    result="offsite-failed"
    rc=3
  fi
  rm -f "$DIR/rive-$STAMP.dump.enc" "$DIR/n8n-$STAMP.dump.enc"
fi
[ -n "$offsite_ok" ] || offsite_ok="$prev_offsite"
# Machine-readable status (no secrets): when the local copy and the last off-server copy last succeeded, and how this run ended.
{
  echo "last_run=$(now_iso)"
  echo "last_local_ok=$(now_iso)"
  echo "last_offsite_ok=$offsite_ok"
  echo "result=$result"
} > "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"
exit "$rc"
