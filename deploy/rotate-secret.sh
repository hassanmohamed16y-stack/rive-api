#!/usr/bin/env bash
# B9: rotate ONE secret in deploy/.env safely.
#   deploy/rotate-secret.sh --list                      what can be rotated and what each rotation breaks
#   deploy/rotate-secret.sh NAME [--env-file FILE]      generate a new random value, back the file up, replace the line
# The new value is written to the file only; it is never printed, logged or put on a command line.
# Only secrets that WE choose are generated. Keys issued by a provider (Paymob, Cloudinary, Bosta, Meta, Telegram...) are rotated at the
# provider; this script then tells you the steps but does not touch them. Nothing is restarted: you do that after reading the notes.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/env-file.sh
. "$HERE/env-file.sh"

# name | bytes | effect of rotating | what else must change
RULES="JWT_SECRET|48|every signed-in user and admin is logged out at once|restart backend
INTERNAL_CRON_SECRET|32|cron calls fail until the cron container has the new value|restart backend AND cron
RIVE_AGENT_WEBHOOK_SECRET|32|n8n rejects events signed with the old value|set the same value in n8n (re-run deploy/n8n/import.sh), restart backend
STORE_REVALIDATE_SECRET|32|store cache refresh stops until both sides match|set REVALIDATE_SECRET in the store to the same value, restart both
AGENT_N8N_TOKEN|32|the AI agent / n8n workflows get 401 until updated|update the matching entry in AGENT_SERVICE_TOKENS, re-run deploy/n8n/import.sh, restart backend
BOSTA_WEBHOOK_SECRET|32|Bosta webhooks are refused until Bosta has the new value|change the secret in the Bosta dashboard, re-run deploy/n8n/import.sh
META_VERIFY_TOKEN|24|Meta webhook verification fails until Meta has the new value|change it in the Meta app dashboard, restart backend
WHATSAPP_VERIFY_TOKEN|24|WhatsApp webhook verification fails until Meta has the new value|change it in the Meta app dashboard, restart backend
GUEST_SESSION_SECRET|32|guest checkout sessions in progress are invalidated (guests must restart their cart session)|restart backend"

# Secrets that must NOT be generated here, with the reason and the steps.
MANUAL="N8N_ENCRYPTION_KEY|rotating it makes every saved n8n credential unreadable: export credentials first, change the key, re-import (deploy/n8n/import.sh)
TWO_FACTOR_ENCRYPTION_KEY|rotating it makes every stored 2FA secret unreadable: every admin would have to set 2FA up again; plan it, do not do it casually
POSTGRES_PASSWORD|also needs ALTER ROLE inside the database, and DATABASE_URL must change with it
N8N_DB_PASSWORD|also needs ALTER ROLE n8n inside the database
BACKUP_PASSPHRASE|old backups still need the OLD passphrase: keep it until those backups are past retention
ADMIN_INITIAL_PASSWORD|only used for the first seed; change the admin password in the app instead
PAYMOB_API_KEY|issued by Paymob: create a new key there, then replace the value
PAYMOB_HMAC_SECRET|issued by Paymob: it must be changed in their dashboard and here at the same moment
CLOUDINARY_API_SECRET|issued by Cloudinary: roll the key there, then replace the value
BOSTA_API_KEY|issued by Bosta: create a new key there, then replace the value
TELEGRAM_BOT_TOKEN|issued by BotFather (/revoke), then replace the value
META_APP_SECRET|issued by Meta: reset in the app dashboard, then replace the value
META_PAGE_ACCESS_TOKEN|issued by Meta, then replace the value
META_CAPI_ACCESS_TOKEN|issued by Meta, then replace the value
WHATSAPP_ACCESS_TOKEN|issued by Meta, then replace the value
EMAIL_PROVIDER_API_KEY|issued by the email provider, then replace the value
ANTHROPIC_API_KEY|issued by Anthropic, then replace the value
TURNSTILE_SECRET|issued by Cloudflare, then replace the value"

usage() { sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; }

list() {
  echo "Rotated by this script (we generate the value):"
  echo "$RULES" | while IFS='|' read -r n b effect more; do printf '  %-26s %s\n    also: %s\n' "$n" "$effect" "$more"; done
  echo
  echo "NOT rotated by this script (do these by hand):"
  echo "$MANUAL" | while IFS='|' read -r n why; do printf '  %-26s %s\n' "$n" "$why"; done
}

NAME="" ENV_FILE="$HERE/.env"
while [ $# -gt 0 ]; do
  case "$1" in
    --list) list; exit 0 ;;
    --env-file) ENV_FILE=${2:?--env-file needs a path}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 64 ;;
    *) [ -z "$NAME" ] || { echo "one secret at a time" >&2; exit 64; }; NAME=$1; shift ;;
  esac
done
[ -n "$NAME" ] || { usage >&2; exit 64; }
case "$NAME" in *[!A-Z0-9_]*) echo "bad name" >&2; exit 64 ;; esac

if grep -q "^${NAME}|" <<<"$MANUAL"; then
  echo "$NAME is not generated here: $(echo "$MANUAL" | grep "^${NAME}|" | cut -d'|' -f2-)" >&2
  exit 3
fi
RULE=$(echo "$RULES" | grep "^${NAME}|" || true)
[ -n "$RULE" ] || { echo "$NAME is not a known rotatable secret (see --list)" >&2; exit 64; }
IFS='|' read -r _ BYTES EFFECT MORE <<<"$RULE"

[ -f "$ENV_FILE" ] || { echo "no such file: $ENV_FILE" >&2; exit 66; }
grep -qE "^${NAME}=" "$ENV_FILE" || { echo "$NAME is not set in $ENV_FILE (add it first; rotating an unset secret would hide a setup gap)" >&2; exit 65; }

TS=$(date -u +%Y%m%dT%H%M%SZ)
BAK="${ENV_FILE}.bak-${TS}"
umask 077
cp -p "$ENV_FILE" "$BAK"
VALUE=$(openssl rand -base64 "$BYTES" | tr -d '\n=' | tr '/+' '_-')
TMP=$(mktemp "${ENV_FILE}.XXXXXX")
# replace only the last assignment of NAME; the value never appears in a process list (awk reads it from the environment)
NEWVAL="$VALUE" awk -v n="$NAME" '
  { lines[NR] = $0; if (index($0, n "=") == 1) last = NR }
  END { for (i = 1; i <= NR; i++) if (i == last) print n "=" ENVIRON["NEWVAL"]; else print lines[i] }
' "$ENV_FILE" >"$TMP"
chmod --reference="$ENV_FILE" "$TMP" 2>/dev/null || chmod 600 "$TMP"
mv "$TMP" "$ENV_FILE"
unset VALUE NEWVAL

echo "Rotated $NAME in $ENV_FILE."
echo "Previous file kept at $BAK (it holds the OLD secret: delete it once the new one works)."
echo "What this breaks until finished: $EFFECT."
echo "Also: $MORE."
