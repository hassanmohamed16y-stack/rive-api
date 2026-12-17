#!/usr/bin/env bash
# Daily integrity check of the backups (read only). Exit 0 = healthy, 1 = a problem (and one line says which).
#   bash deploy/backup-verify.sh            # local files + status file
#   RIVE_VERIFY_REMOTE=b2:rive-backups BACKUP_PASSPHRASE=... bash deploy/backup-verify.sh   # also opens the newest off-server copy
# Checks: newest local dump is younger than MAX_AGE_H (default 26), it can be listed by pg_restore, it matches the sha256 recorded
# when it was first seen (backups/SHA256SUMS, trust-on-first-use: later damage is caught), the status file says the last off-server
# copy is younger than OFFSITE_MAX_AGE_H (default 50). With RIVE_VERIFY_REMOTE the newest encrypted copy is decrypted and listed.
set -uo pipefail
cd "${RIVE_DEPLOY_DIR:-$(cd "$(dirname "$0")" && pwd)}" || exit 1
DC=${RIVE_COMPOSE:-docker compose}
MAX_AGE_H=${MAX_AGE_H:-26}; OFFSITE_MAX_AGE_H=${OFFSITE_MAX_AGE_H:-50}
bad=0; problem() { echo "PROBLEM: $*" >&2; bad=1; }
for DB in rive n8n; do
  f=$(ls -1t backups/$DB-20*.dump 2>/dev/null | head -n 1)
  [ -n "$f" ] || { problem "no local $DB dump"; continue; }
  age=$(( ( $(date +%s) - $(stat -c %Y "$f") ) / 3600 ))
  [ "$age" -le "$MAX_AGE_H" ] || problem "$f is $age hours old (limit $MAX_AGE_H)"
  $DC exec -T postgres pg_restore --list < "$f" > /dev/null 2>&1 || problem "$f cannot be read by pg_restore"
  touch backups/SHA256SUMS
  now=$(sha256sum "$f" | cut -d' ' -f1); name=$(basename "$f")
  known=$(awk -v n="$name" '$2==n{print $1}' backups/SHA256SUMS | head -n 1)
  if [ -z "$known" ]; then echo "$now  $name" >> backups/SHA256SUMS; elif [ "$known" != "$now" ]; then problem "$name changed since it was recorded (checksum mismatch)"; fi
  echo "ok-local $name age=${age}h"
done
if [ -f backups/backup-status ]; then
  off=$(sed -n 's/^last_offsite_ok=//p' backups/backup-status)
  if [ -z "$off" ]; then problem "no off-server copy has ever succeeded"; else
    oa=$(( ( $(date +%s) - $(date -d "$off" +%s) ) / 3600 ))
    [ "$oa" -le "$OFFSITE_MAX_AGE_H" ] || problem "last off-server copy is $oa hours old (limit $OFFSITE_MAX_AGE_H)"
    echo "ok-offsite-status last=${oa}h ago"
  fi
else problem "backups/backup-status is missing"; fi
if [ -n "${RIVE_VERIFY_REMOTE:-}" ]; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  newest=$(rclone lsf "$RIVE_VERIFY_REMOTE" --include 'rive-20*.dump.enc' 2>/dev/null | sort | tail -n 1)
  if [ -z "$newest" ]; then problem "no encrypted copy found at the remote"; else
    rclone copy "$RIVE_VERIFY_REMOTE/$newest" "$tmp" 2>/dev/null && sh ./check-offsite-backup.sh "$tmp/$newest" || problem "newest off-server copy $newest cannot be opened"
  fi
fi
[ "$bad" = 0 ] && echo "backup-verify: HEALTHY" || echo "backup-verify: PROBLEM" >&2
exit "$bad"
