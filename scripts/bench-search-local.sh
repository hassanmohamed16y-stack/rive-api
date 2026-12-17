#!/usr/bin/env bash
# P4: measures GET /products?search= at the database level on a LARGE throw-away catalogue (default 6,000 products; N=50000 for more).
# Starts its own PostgreSQL 16 (unix socket, temp dir, removed at the end), applies prisma/migrations, generates synthetic Arabic products,
# then runs pgbench (1 and 10 clients, 20 s each) for: the OLD query (fold computed per row, no index), the NEW query ("searchText" + trigram index).
# Usage: bash scripts/bench-search-local.sh [N]        Needs PostgreSQL 16 server binaries incl. pgbench (PG_BIN) and, as root, the "postgres" user.
set -euo pipefail
N="${1:-6000}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; SOCK="$TMP/sock"; DATA="$TMP/data"; mkdir -p "$SOCK"
AS=(); if [[ "$(id -u)" == 0 ]]; then chmod 755 "$TMP"; chown postgres "$SOCK" "$TMP"; AS=(runuser -u postgres --); fi
trap '"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
"${AS[@]}" "$PG_BIN/initdb" -D "$DATA" -A trust -U postgres -E UTF8 --locale=C.UTF-8 >/dev/null
"${AS[@]}" "$PG_BIN/pg_ctl" -D "$DATA" -o "-c listen_addresses='' -c unix_socket_directories=$SOCK -c max_connections=200 -c shared_buffers=256MB" -w -l "$TMP/pg.log" start >/dev/null
"$PG_BIN/createdb" -h "$SOCK" -U postgres bench
P=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U postgres -d bench)
for f in "$ROOT"/prisma/migrations/*/migration.sql; do "${P[@]}" -f "$f" >/dev/null; done
"${P[@]}" <<SQL
INSERT INTO "Category"(id,name,slug,"updatedAt") SELECT 'cat'||g,'cat '||g,'cat-'||g,now() FROM generate_series(1,20) g;
WITH w AS (SELECT ARRAY['فستان','إسدال','عباية','حجاب','طرحة','بلوزة','جاكيت','بنطلون','تنورة','قميص','شال','كارديجان','فُسْتَان','أبيض','أسود','أزرق','وردي','قطن','كتان','شيفون','حرير','صيفي','شتوي','سهرة','كاجوال','مطرز','سادة','ناعم','فاخر','جديد'] a)
INSERT INTO "Product"(id,name,slug,description,"shortDescription",price,status,"categoryId","updatedAt")
SELECT 'p'||g, (SELECT string_agg(a[1+((g*7+k*13) % 30)],' ') FROM generate_series(1,3) k), 'prod-'||g,
  (SELECT string_agg(a[1+((g*11+k*17) % 30)],' ') FROM generate_series(1,40) k), (SELECT string_agg(a[1+((g*5+k*3) % 30)],' ') FROM generate_series(1,8) k),
  100+g%900,'ACTIVE','cat'||(1+g%20),now() FROM generate_series(1,$N) g, w;
ANALYZE "Product";
SQL
OLDFOLD() { echo "translate(regexp_replace(lower($1), U&'[\\064B-\\065F\\0670\\0640]', '', 'g'), U&'\\0623\\0625\\0622\\0671\\0649\\0629\\0624\\0626\\0660\\0661\\0662\\0663\\0664\\0665\\0666\\0667\\0668\\0669\\06F0\\06F1\\06F2\\06F3\\06F4\\06F5\\06F6\\06F7\\06F8\\06F9', U&'\\0627\\0627\\0627\\0627\\064A\\0647\\0648\\064A0123456789')"; }
TERM="${TERM_AR:-كارديجان}"
printf '%s\n' "SELECT \"id\" FROM \"Product\" WHERE \"deletedAt\" IS NULL AND ($(OLDFOLD '"name"') LIKE '%$TERM%' OR $(OLDFOLD "coalesce(\"description\", '')") LIKE '%$TERM%' OR $(OLDFOLD "coalesce(\"shortDescription\", '')") LIKE '%$TERM%') LIMIT 5000;" > "$TMP/old.sql"
printf '%s\n' "SELECT \"id\" FROM \"Product\" WHERE \"deletedAt\" IS NULL AND \"searchText\" LIKE '%$TERM%' LIMIT 5000;" > "$TMP/new.sql"
printf '%s\n' "SELECT \"id\" FROM \"Product\" WHERE \"deletedAt\" IS NULL AND \"searchText\" LIKE '%غيرموجود%' LIMIT 5000;" > "$TMP/none.sql"
echo "products: $("${P[@]}" -At -c 'select count(*) from "Product"')"
for q in old new none; do for c in 1 10; do
  rm -f "$TMP"/pgb_log*
  echo "== $q, $c client(s)"; "$PG_BIN/pgbench" -n -h "$SOCK" -U postgres -f "$TMP/$q.sql" -c "$c" -j 2 -T 20 -l --log-prefix="$TMP/pgb_log" bench 2>&1 | grep -E "^tps"
  cat "$TMP"/pgb_log* | awk '{print $3}' | sort -n | awk '{a[NR]=$1} END {printf "   p50=%.1f ms  p95=%.1f ms  p99=%.1f ms  (n=%d)\n", a[int(NR*0.5)]/1000, a[int(NR*0.95)]/1000, a[int(NR*0.99)]/1000, NR}'
done; done
