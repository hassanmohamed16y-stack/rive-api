#!/usr/bin/env bash
# OPTIONAL: copy the current data (from Prisma Postgres) into the server database.
# Usage (as root, after setup.sh):
#   bash /opt/rive/rive-backend/deploy/import-db.sh 'postgres://USER:PASS@HOST:5432/DB?sslmode=require'
# The URL is the *direct* connection string from the Prisma Console (not the prisma+postgres:// one).
# This REPLACES everything currently in the server's store database.
#
# SAFETY (RIV-REV-077) - every step must succeed or the script stops with a non-zero exit:
#   1. the old data is dumped and the dump must be a valid archive that holds table data
#   2. the dump is first restored into a SCRATCH database and compared with the source (full fingerprint, see
#      db-fingerprint.sql). The store keeps running and its real data is untouched until this passes.
#   3. only then the backend is stopped, the current data is backed up (and checked), the schema is replaced and the dump
#      is restored with --exit-on-error in ONE transaction, and the result is compared with the source again.
#   4. if step 3 fails the previous data is restored from the pre-import backup, and the backend is NOT started.
#      The backend is started only after a verified, complete import. The source database is never changed.
set -euo pipefail
umask 077
SRC=${1:-}
[ -n "$SRC" ] || { echo "اكتب رابط قاعدة البيانات القديمة بعد اسم السكربت"; exit 1; }
case "$SRC" in postgres://*|postgresql://*) ;; *) echo "الرابط لازم يبدأ بـ postgresql://"; exit 1 ;; esac
DEPLOY_DIR="${RIVE_DEPLOY_DIR:-/opt/rive/rive-backend/deploy}"
cd "$DEPLOY_DIR"
. ./env-file.sh   # reads values without executing .env (P2-G-006)
POSTGRES_PASSWORD=$(env_value ./.env POSTGRES_PASSWORD)
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is missing in .env}"
FINGERPRINT_SQL="$(pwd)/db-fingerprint.sql"
[ -s "$FINGERPRINT_SQL" ] || { echo "db-fingerprint.sql is missing next to this script"; exit 1; }

read -r -p "ده هيمسح بيانات المتجر الحالية على السيرفر ويحط مكانها البيانات القديمة. متأكد؟ (اكتب نعم): " OK
[ "$OK" = "نعم" ] || { echo "اتلغى."; exit 1; }

mkdir -p backups
chmod 700 backups
STAMP=$(date +%Y-%m-%d_%H%M)
BEFORE="backups/before-import-$STAMP.dump"
IMPORT="backups/import-$STAMP.dump"
SCRATCH="rive_import_check_$$"
BACKEND_STOPPED=0

# The source URL travels in the environment, never on a command line (process list / shell history of the container).
dc() { docker compose "$@"; }
pg_local() { PGPASSWORD="$POSTGRES_PASSWORD" dc exec -T -e PGPASSWORD postgres "$@"; }
fp_source() { SRC="$SRC" dc exec -T -e SRC postgres sh -c 'psql "$SRC" -At -v ON_ERROR_STOP=1' < "$FINGERPRINT_SQL"; }
fp_local() { pg_local psql -U rive -d "$1" -At -v ON_ERROR_STOP=1 < "$FINGERPRINT_SQL"; }
check_archive() {  # $1 = dump file: must be readable by pg_restore and contain table data
  [ -s "$1" ] || { echo "الملف $1 فاضي أو مش موجود"; return 1; }
  pg_local pg_restore --list < "$1" > "$1.list" || { echo "الملف $1 مش نسخة صالحة"; return 1; }
  grep -q "TABLE DATA" "$1.list" || { echo "الملف $1 مفيهوش بيانات جداول"; return 1; }
}

cleanup() {
  local rc=$?
  pg_local psql -U rive -d postgres -c "DROP DATABASE IF EXISTS \"$SCRATCH\"" >/dev/null 2>&1 || true
  rm -f "$IMPORT.list" "$BEFORE.list"
  if [ "$rc" != 0 ]; then
    echo >&2
    echo "!! فشل الاستيراد - مفيش نجاح اتبلّغ بيه." >&2
    if [ "$BACKEND_STOPPED" = 1 ]; then
      echo "!! الباك اند واقف عمدًا. بيانات المتجر الحالية: راجع الرسائل فوق (اتسترجعت من $BEFORE أو لأ)." >&2
      echo "!! شغّله يدويًا بعد ما تتأكد: cd $DEPLOY_DIR && docker compose up -d backend cron" >&2
    else
      echo "!! بيانات المتجر ماتغيرتش والباك اند لسه شغال." >&2
    fi
  fi
}
trap cleanup EXIT

echo "==> سحب البيانات القديمة"
SRC="$SRC" dc exec -T -e SRC postgres sh -c 'pg_dump --no-owner --no-privileges -Fc "$SRC"' > "$IMPORT"
check_archive "$IMPORT"

echo "==> تجربة الاستيراد في قاعدة مؤقتة (المتجر لسه شغال وبياناته ماتلمسش)"
pg_local psql -U rive -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$SCRATCH\""
pg_local pg_restore -U rive -d "$SCRATCH" --no-owner --no-privileges --exit-on-error --single-transaction < "$IMPORT"
SRC_FP="$(fp_source)"
[ -n "$SRC_FP" ] || { echo "مقدرتش أقرا القاعدة القديمة"; exit 1; }
SCRATCH_FP="$(fp_local "$SCRATCH")"
if [ "$SRC_FP" != "$SCRATCH_FP" ]; then
  echo "النسخة التجريبية مش مطابقة للأصل (الفروق: السطر | الأصل / النسخة):"
  diff <(printf '%s\n' "$SRC_FP") <(printf '%s\n' "$SCRATCH_FP") | head -40 || true
  exit 1
fi
echo "    مطابقة: $(printf '%s\n' "$SRC_FP" | wc -l) عنصر اتقارنوا"

echo "==> نسخة احتياطية من الموجود قبل الاستيراد"
pg_local pg_dump -U rive -d rive -Fc > "$BEFORE"
check_archive "$BEFORE"

echo "==> إيقاف الباك اند مؤقتًا واستبدال البيانات"
dc stop backend cron
BACKEND_STOPPED=1
pg_local psql -U rive -d rive -v ON_ERROR_STOP=1 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
if ! pg_local pg_restore -U rive -d rive --no-owner --no-privileges --exit-on-error --single-transaction < "$IMPORT" \
   || [ "$(fp_local rive)" != "$SRC_FP" ]; then
  echo "!! الاستيراد الحقيقي فشل أو النتيجة مش مطابقة. برجّع النسخة الاحتياطية..." >&2
  pg_local psql -U rive -d rive -v ON_ERROR_STOP=1 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
  pg_local pg_restore -U rive -d rive --no-owner --no-privileges --exit-on-error --single-transaction < "$BEFORE"
  echo "!! اتسترجعت البيانات القديمة من $BEFORE. الباك اند لسه واقف." >&2
  exit 1
fi

echo "==> تشغيل الباك اند (هيطبّق أي تحديثات قاعدة بيانات ناقصة)"
dc up -d backend cron
BACKEND_STOPPED=0
echo "تم: الاستيراد كامل ومتحقق منه. لو حاجة باظت، النسخة القديمة في $BEFORE"
echo "ملحوظة: لو كان فيه حد مفعّل التحقق الثنائي (2FA)، حط TWO_FACTOR_ENCRYPTION_KEY القديم من Vercel في deploy/.env وشغّل update.sh"
