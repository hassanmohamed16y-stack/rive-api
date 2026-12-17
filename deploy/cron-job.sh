#!/bin/sh
# One scheduled call to the backend, with failures that are NOT silent (OPS-02).
# Before: `curl ... >/dev/null 2>&1` - a 500, a timeout or a stopped backend left no trace at all.
#
# Usage: cron-job.sh NAME MAX_SECONDS PATH       (reads INTERNAL_CRON_SECRET from the environment)
#   success (HTTP 2xx): exits 0, prints nothing.
#   failure: prints one line to the container log (`docker compose logs cron`), and, when both
#            TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID are set, sends the owner one Telegram message
#            per job per hour (so a backend that is down for a night does not send 96 messages).
# Never prints the secret or the Telegram token.
name="$1"; max="$2"; path="$3"
state="${CRON_STATE_DIR:-/tmp}"
base="${CRON_BACKEND_URL:-http://backend:3000}"
err="$state/cron-err-$name"

code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$max" -X POST \
  -H "x-internal-cron-secret: $INTERNAL_CRON_SECRET" "$base$path" 2>"$err") || true
case "$code" in 2??) exit 0 ;; esac

echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) CRON FAILED job=$name http=${code:-none} $(head -c 160 "$err" 2>/dev/null | tr '\n' ' ')"

if [ -n "$TELEGRAM_BOT_TOKEN" ] && [ -n "$TELEGRAM_OWNER_CHAT_ID" ]; then
  stamp="$state/cron-alerted-$name"
  if [ ! -f "$stamp" ] || [ -n "$(find "$stamp" -mmin +60 2>/dev/null)" ]; then
    if curl -sS -o /dev/null --max-time 10 "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
      --data-urlencode "chat_id=$TELEGRAM_OWNER_CHAT_ID" \
      --data-urlencode "text=⚠️ RIVÉ: المهمة المجدولة $name فشلت (HTTP ${code:-none})" >/dev/null 2>&1; then
      : >"$stamp"
    fi
  fi
fi
exit 1
