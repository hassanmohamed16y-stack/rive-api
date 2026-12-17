#!/usr/bin/env bash
# يمسح كل بيانات المتجر من قاعدة البيانات نهائيًا ويبدأ من الصفر.
#   bash /opt/rive/rive-backend/deploy/wipe-database.sh
#
# اللي بيحصل بالترتيب:
#   1) نسخة احتياطية كاملة من القاعدة (لو فشلت: مفيش مسح)
#   2) مسح كل الجداول (الجداول نفسها بتفضل، فاضية)
#   3) رجوع الأدوار والصلاحيات + حساب الأدمن (SEED_ADMIN_EMAIL) من ADMIN_INITIAL_PASSWORD في .env
#   4) رجوع الصفحات الثابتة + المحافظات (مقفولة بسعر صفر لحد ما تظبطها)
#
# مفاتيح الـ API والمتغيرات (ملف .env) وبيانات n8n مش بتتمس.
# المتجر بيرجع مقفول (صيانة) لحد ما تفتحه من الإعدادات.
set -euo pipefail
cd "$(dirname "$0")"

if grep -qE '^POSTGRES_PASSWORD=.+' .env 2>/dev/null; then
  FILES=(-f docker-compose.yml)
else
  FILES=(-f docker-compose.lite.yml)
  [ -f docker-compose.web.yml ] && FILES+=(-f docker-compose.web.yml)
fi
DC=(docker compose "${FILES[@]}")

echo "=============================================================="
echo "  تحذير: هيتمسح كل شيء في قاعدة بيانات المتجر (طلبات، عملاء،"
echo "  منتجات، كوبونات، أدمن، إعدادات، أسعار شحن، صفحات...)."
echo "  هتتاخد نسخة احتياطية الأول، لكن المسح نفسه مفيش منه رجوع سهل."
echo "=============================================================="
printf 'للتأكيد اكتب بالظبط  WIPE-ALL  ثم Enter: '
read -r answer </dev/tty
if [ "$answer" != "WIPE-ALL" ]; then
  echo "اتلغى. مفيش حاجة اتمسحت."
  exit 1
fi

# --- 1) نسخة احتياطية ---
mkdir -p backups
STAMP=$(date +%Y-%m-%d_%H%M)
DUMP="rive-before-wipe-$STAMP.dump"
DBURL=$(grep -E '^DIRECT_DATABASE_URL=' .env | head -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')
[ -n "$DBURL" ] || DBURL=$(grep -E '^DATABASE_URL=' .env | head -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')
if [ -z "$DBURL" ]; then
  echo "مش لاقي رابط القاعدة في .env. مفيش مسح."
  exit 1
fi
echo "1/4 نسخة احتياطية..."
DBURL="$DBURL" docker run --rm -e DBURL -v "$PWD/backups:/out" postgres:16-alpine \
  sh -c 'pg_dump "$DBURL" --format=custom --no-owner --no-acl --file=/out/'"$DUMP"
docker run --rm -v "$PWD/backups:/out" postgres:16-alpine \
  sh -c 'pg_restore --list /out/'"$DUMP"' | wc -l' | {
  read -r lines
  if [ "${lines:-0}" -lt 20 ]; then
    echo "النسخة الاحتياطية شكلها فاضية أو ناقصة. مفيش مسح."
    exit 1
  fi
  echo "   النسخة تمام ($lines عنصر): deploy/backups/$DUMP"
}

# --- 2) مسح كل الجداول ---
echo "2/4 مسح البيانات..."
"${DC[@]}" exec -T backend node - <<'JS'
const { PrismaClient } = require("@prisma/client");
(async () => {
  const prisma = new PrismaClient();
  const rows = await prisma.$queryRawUnsafe(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'"
  );
  const names = rows.map((r) => '"' + r.tablename.replace(/"/g, '""') + '"');
  if (names.length === 0) throw new Error("no tables found");
  await prisma.$executeRawUnsafe("TRUNCATE TABLE " + names.join(", ") + " RESTART IDENTITY CASCADE");
  console.log("   اتمسح " + names.length + " جدول");
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
JS

# --- 3) الأدوار والأدمن ---
echo "3/4 رجوع الأدوار وحساب الأدمن..."
"${DC[@]}" exec -T backend node dist/prisma/seed.js

# --- 4) الصفحات والمحافظات ---
echo "4/4 رجوع الصفحات والمحافظات..."
"${DC[@]}" exec -T backend node - "" < static-pages/pages.cjs
"${DC[@]}" exec -T backend node dist/prisma/add-governorates.js

echo
echo "خلص. القاعدة فاضية ونضيفة."
echo "الدخول للداشبورد: الإيميل SEED_ADMIN_EMAIL + كلمة ADMIN_INITIAL_PASSWORD (الاتنين في deploy/.env)"
echo "غيّر الباسورد وفعّل 2FA أول ما تدخل. المتجر مقفول (صيانة) لحد ما تفتحه."
