#!/usr/bin/env bash
# Move the storefront + admin onto this server (run after setup-lite.sh). As root:
#   bash /opt/rive/rive-backend/deploy/add-web.sh
# The admin/store repos are private: this script makes one read-only deploy key per repo
# and waits while you add each public key in GitHub (repo > Settings > Deploy keys).
# Safe to run again.
set -euo pipefail
OWNER="${RIVE_GITHUB_OWNER:-hassanmohamed16y-stack}"; REPO_SUFFIX="${RIVE_REPO_SUFFIX:-}"; BASE=/opt/rive; DEPLOY="$BASE/rive-backend/deploy"
# The folders on the server keep their old plain names; the GitHub repositories are named differently.
github_repo() { case "$1" in rive-backend) echo rive-api ;; rive-admin) echo rive-dashboard ;; rive-store) echo rive-storefront ;; *) echo "$1" ;; esac; }

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mXX %s\033[0m\n' "$*"; exit 1; }
[ "$(id -u)" -eq 0 ] || die "شغّل السكربت كـ root"
[ -s "$DEPLOY/.env" ] || die "ملف الإعدادات مش موجود، شغّل setup-lite.sh الأول"

for REPO in rive-admin rive-store; do
  KEY=/root/.ssh/${REPO//-/_}_deploy
  SSHCMD="ssh -i $KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
  if [ ! -s "$KEY" ]; then ssh-keygen -t ed25519 -N "" -f "$KEY" -q; fi
  if [ ! -d "$BASE/$REPO/.git" ]; then
    say "مفتاح القراءة لـ $REPO"
    echo "انسخ السطر ده كله (بيبدأ بـ ssh-ed25519):"; echo
    cat "$KEY.pub"; echo
    echo "ضيفه في GitHub: github.com/$OWNER/$(github_repo "$REPO")$REPO_SUFFIX/settings/keys/new"
    echo "Title: rive-server  (من غير علامة Allow write access) ثم Add key."
    read -r -p "اضغط Enter بعد ما تضيفه: " _
    GIT_SSH_COMMAND="$SSHCMD" git clone -q --branch main "git@github.com:$OWNER/$(github_repo "$REPO")$REPO_SUFFIX.git" "$BASE/$REPO" \
      || die "تعذّر تحميل $REPO. اتأكد إن المفتاح اتضاف على الريبو ده بالذات."
  fi
  git -C "$BASE/$REPO" config core.sshCommand "$SSHCMD"
  GIT_SSH_COMMAND="$SSHCMD" git -C "$BASE/$REPO" pull -q --ff-only origin main
done

say "بناء المتجر والأدمن (أول مرة 10-20 دقيقة)"
. "$DEPLOY/env-file.sh"   # reads values without executing .env (P2-G-006)
cd "$DEPLOY"; DOMAIN=$(env_value ./.env DOMAIN)
C="docker compose -f docker-compose.lite.yml -f docker-compose.web.yml"
$C build admin store
say "تشغيل"
$C up -d
docker image prune -f >/dev/null
$C ps
cat <<EOF

  المتجر:  https://$DOMAIN      الأدمن:  https://admin.$DOMAIN
  لازم الدومين يشاور على السيرفر (سجلات A لـ @ و www و admin في Cloudflare، DNS only) عشان الشهادات تطلع.
EOF
