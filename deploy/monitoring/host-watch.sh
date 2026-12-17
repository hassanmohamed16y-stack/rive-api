#!/bin/sh
# T10: host watchdog. NOT installed or enabled by anything in this repository (see docs/MONITORING.md to turn it on).
# Checks disk, memory, containers, backup freshness, TLS certificate expiry and the public health URL. One line per check:
#   OK|WARN|CRIT <name> <detail>      exit code: 0 all OK, 1 any WARN, 2 any CRIT.
# If TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, a message is sent ONLY when a check changes state (state kept in $WATCH_STATE).
# Settings (all optional, shown with defaults):
#   WATCH_DISK_PATH=/  WATCH_DISK_WARN=80  WATCH_DISK_CRIT=90      percent used
#   WATCH_MEM_WARN=85  WATCH_MEM_CRIT=95                           percent used
#   WATCH_CONTAINERS="rive-backend rive-n8n"  (names that must be running; empty = skip)
#   WATCH_BACKUP_DIR=/opt/rive/backups  WATCH_BACKUP_WARN_H=30  WATCH_BACKUP_CRIT_H=54   age of the newest *.dump* file in hours
#   WATCH_TLS_HOST=  (e.g. api.example.com; empty = skip)  WATCH_TLS_WARN_DAYS=14  WATCH_TLS_CRIT_DAYS=5
#   WATCH_HEALTH_URL=  (e.g. https://api.example.com/api/v1/health/live; empty = skip)
#   WATCH_STATE=/var/tmp/rive-host-watch.state
set -u
: "${WATCH_DISK_PATH:=/}" "${WATCH_DISK_WARN:=80}" "${WATCH_DISK_CRIT:=90}" "${WATCH_MEM_WARN:=85}" "${WATCH_MEM_CRIT:=95}"
: "${WATCH_CONTAINERS=rive-backend rive-n8n}" "${WATCH_BACKUP_DIR:=/opt/rive/backups}" "${WATCH_BACKUP_WARN_H:=30}" "${WATCH_BACKUP_CRIT_H:=54}"
: "${WATCH_TLS_HOST:=}" "${WATCH_TLS_WARN_DAYS:=14}" "${WATCH_TLS_CRIT_DAYS:=5}" "${WATCH_HEALTH_URL:=}" "${WATCH_STATE:=/var/tmp/rive-host-watch.state}"

out=$(mktemp) || exit 3
trap 'rm -f "$out"' EXIT
worst=0
emit() { # level name detail
  printf '%s %s %s\n' "$1" "$2" "$3" | tee -a "$out"
  case "$1" in WARN) [ "$worst" -lt 1 ] && worst=1 ;; CRIT) worst=2 ;; esac
}
level_high() { # value warn crit  -> OK/WARN/CRIT when higher is worse
  if [ "$1" -ge "$3" ]; then echo CRIT; elif [ "$1" -ge "$2" ]; then echo WARN; else echo OK; fi
}
level_low() { # value warn crit -> when lower is worse
  if [ "$1" -le "$3" ]; then echo CRIT; elif [ "$1" -le "$2" ]; then echo WARN; else echo OK; fi
}

# disk
used=$(df -P "$WATCH_DISK_PATH" 2>/dev/null | awk 'NR==2 { gsub("%","",$5); print $5 }')
if [ -n "$used" ]; then emit "$(level_high "$used" "$WATCH_DISK_WARN" "$WATCH_DISK_CRIT")" disk "${used}% used on $WATCH_DISK_PATH"; else emit CRIT disk "cannot read df"; fi

# memory
mem=$(free -m 2>/dev/null | awk '/^Mem:/ { if ($2 > 0) printf "%d", ($2 - $7) * 100 / $2 }')
if [ -n "$mem" ]; then emit "$(level_high "$mem" "$WATCH_MEM_WARN" "$WATCH_MEM_CRIT")" memory "${mem}% used (excluding cache)"; else emit WARN memory "cannot read free"; fi

# containers
if [ -n "$WATCH_CONTAINERS" ]; then
  running=$(docker ps --format '{{.Names}}' 2>/dev/null) || running=""
  if [ -z "$running" ]; then
    emit CRIT containers "docker returned no running containers"
  else
    for c in $WATCH_CONTAINERS; do
      if printf '%s\n' "$running" | grep -qx "$c"; then emit OK "container:$c" running; else emit CRIT "container:$c" "not running"; fi
    done
  fi
fi

# newest backup
if [ -d "$WATCH_BACKUP_DIR" ]; then
  newest=$(find "$WATCH_BACKUP_DIR" -maxdepth 2 -type f -name '*.dump*' -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)
  if [ -n "$newest" ]; then
    age_h=$(( ( $(date +%s) - newest ) / 3600 ))
    emit "$(level_high "$age_h" "$WATCH_BACKUP_WARN_H" "$WATCH_BACKUP_CRIT_H")" backup "newest backup is ${age_h}h old"
  else
    emit CRIT backup "no backup file in $WATCH_BACKUP_DIR"
  fi
else
  emit CRIT backup "$WATCH_BACKUP_DIR does not exist"
fi

# TLS certificate
if [ -n "$WATCH_TLS_HOST" ]; then
  end=$(printf '' | openssl s_client -servername "$WATCH_TLS_HOST" -connect "$WATCH_TLS_HOST:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | sed 's/^notAfter=//')
  if [ -n "$end" ] && endts=$(date -d "$end" +%s 2>/dev/null); then
    days=$(( (endts - $(date +%s)) / 86400 ))
    emit "$(level_low "$days" "$WATCH_TLS_WARN_DAYS" "$WATCH_TLS_CRIT_DAYS")" tls "certificate of $WATCH_TLS_HOST expires in ${days} days"
  else
    emit CRIT tls "cannot read the certificate of $WATCH_TLS_HOST"
  fi
fi

# public health URL
if [ -n "$WATCH_HEALTH_URL" ]; then
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$WATCH_HEALTH_URL" 2>/dev/null) || code=000
  if [ "$code" = 200 ]; then emit OK health "HTTP 200"; else emit CRIT health "HTTP $code from the health URL"; fi
fi

# alert on CHANGE only (never every run)
if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
  new=$(awk '{ print $2 " " $1 }' "$out" | sort)
  old=""; [ -f "$WATCH_STATE" ] && old=$(cat "$WATCH_STATE")
  if [ "$new" != "$old" ]; then
    changed=$(printf '%s\n' "$new" | grep -vxF -f "$WATCH_STATE" 2>/dev/null || printf '%s\n' "$new")
    if [ -n "$changed" ]; then
      msg=$(printf 'RIVE host watch\n%s' "$changed")
      curl -s -m 10 -o /dev/null "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" --data-urlencode "text=${msg}" || true
    fi
    printf '%s\n' "$new" > "$WATCH_STATE"
  fi
fi
exit "$worst"
