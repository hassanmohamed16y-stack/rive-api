#!/usr/bin/env bash
# Full check of the LIVE dashboard and backend, run on the server as root:
#   bash /opt/rive/rive-backend/deploy/live-check.sh          # quick: 10 checks, ~5 min
#   bash /opt/rive/rive-backend/deploy/live-check.sh heavy    # every button and the store as a customer, ~20 min
#
# heavy also OPENS THE STORE for the run (it closes it again at the end if it was
# closed), creates a test product + test city, places a cash-on-delivery order and
# an InstaPay order with a screenshot, load-tests the store pages, and has 20 shoppers
# order the same last piece at once (exactly one may win).
#
# 1. creates a temporary admin and a temporary customer (random passwords, never shown)
# 2. a real browser (Playwright) uses the dashboard like a person: login, every page,
#    add a product with a photo, an order moved through its statuses, phone layout,
#    offline notice, customer kept out, wrong password, logout
# 3. backup drill: copies the database into a throwaway local Postgres and compares counts
# 4. ALWAYS deletes everything it created (accounts, product, order, notifications)
#
# Takes about 5 minutes the first time (it downloads the browser image).
# You will get real notifications on your phone while it runs (new order / admin login).
set -uo pipefail
cd "$(dirname "$0")" || exit 1
MODE="${1:-quick}"

C="docker compose -f docker-compose.lite.yml -f docker-compose.web.yml"
BASE=/opt/rive
PW_IMAGE="mcr.microsoft.com/playwright:v1.56.0-noble"
PG_IMAGE="postgres:16"
DOMAIN="$(grep -E '^DOMAIN=' .env | head -1 | cut -d= -f2- | tr -d '"')"
DOMAIN="${DOMAIN:-riveeg.com}"
TAG="$(date +%s | tail -c 7)"
START_MS="$(($(date +%s) * 1000 - 5000))"
WORK="$(mktemp -d /tmp/rive-live.XXXXXX)"
chmod 700 "$WORK"
DRILL="rive-drill-$TAG"
ORIG_MAINTENANCE=""

finish() {
  if [ -n "$ORIG_MAINTENANCE" ] && [ "$ORIG_MAINTENANCE" = "on" ]; then
    echo
    echo "== closing the store again (maintenance back on)"
    $C exec -T backend node - maintenance on < live-check/db.cjs || echo "!! COULD NOT CLOSE THE STORE: turn maintenance on from the dashboard settings"
  fi
  echo
  echo "== cleanup: removing everything the check created"
  $C exec -T backend node - cleanup "$START_MS" < live-check/db.cjs || echo "!! cleanup reported a problem (send a screenshot)"
  docker rm -f "$DRILL" >/dev/null 2>&1 || true
  docker network rm "$DRILL" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap finish EXIT

echo "== getting the latest dashboard test files"
git -C "$BASE/rive-admin" pull -q --ff-only origin main || { echo "could not update rive-admin"; exit 1; }

echo "== 1/3 temporary accounts"
if ! $C exec -T backend node - setup "$TAG" < live-check/db.cjs > "$WORK/accounts.json"; then
  echo "could not create the temporary accounts"; exit 1
fi
chmod 644 "$WORK/accounts.json"

if [ "$MODE" = heavy ]; then
  ORIG_MAINTENANCE="$($C exec -T backend node - maintenance get < live-check/db.cjs)"
  echo "== store was: $([ "$ORIG_MAINTENANCE" = on ] && echo closed || echo open). Opening it for the check..."
  $C exec -T backend node - maintenance off < live-check/db.cjs
  echo "== 2/3 HEAVY browser checks (15-20 minutes: every button, the store as a customer)"
else
  echo "== 2/3 browser checks on https://admin.$DOMAIN (3-5 minutes)"
fi
docker run --rm --ipc=host \
  -e LC_MODE="$MODE" -e STORE_URL="https://$DOMAIN" \
  -e ADMIN_URL="https://admin.$DOMAIN" -e API_URL="https://api.$DOMAIN" \
  -e LC_ACCOUNTS=/work/accounts.json -e LC_OUT=/tmp/w/out \
  -v "$BASE/rive-admin/e2e-live:/live:ro" -v "$WORK:/work" \
  "$PW_IMAGE" bash -c '
    mkdir -p /tmp/w && cp -r /live/. /tmp/w/ && cd /tmp/w &&
    npm init -y >/dev/null 2>&1 &&
    npm i --silent --no-audit --no-fund @playwright/test@1.56.0 >/dev/null 2>&1 &&
    npx playwright test -c playwright.config.ts' 2>&1 | grep -vE '^\s*$|npm (notice|warn)'
BROWSER_RESULT=${PIPESTATUS[0]}

LOAD_RESULT=0
RACE_RESULT=0
if [ "$MODE" = heavy ]; then
  echo
  echo "== store pages under load: 50 shoppers at once for 30 seconds"
  docker run --rm -e BASE="https://$DOMAIN" -e SLUG="live-test-heavy-$TAG" node:22-alpine node -e '
    const base = process.env.BASE;
    const paths = ["/", "/shop", "/categories", "/product/" + process.env.SLUG, "/cart", "/about"];
    const times = [], codes = {};
    const end = Date.now() + 30000;
    const one = async () => {
      while (Date.now() < end) {
        const p = paths[Math.floor(Math.random() * paths.length)];
        const t = performance.now();
        try {
          const r = await fetch(base + p, { headers: { "user-agent": "rive-live-check" }, signal: AbortSignal.timeout(15000) });
          await r.arrayBuffer();
          codes[r.status] = (codes[r.status] || 0) + 1;
          if (r.ok) times.push(performance.now() - t);
        } catch { codes.failed = (codes.failed || 0) + 1; }
      }
    };
    Promise.all(Array.from({ length: 50 }, one)).then(() => {
      const s = times.sort((a, b) => a - b), at = (q) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] || 0);
      const total = Object.values(codes).reduce((a, b) => a + b, 0);
      console.log("   pages served: " + total + " in 30s (" + (total / 30).toFixed(1) + " per second)");
      console.log("   answers: " + JSON.stringify(codes));
      console.log("   time per page: median " + at(0.5) + " ms, 95% under " + at(0.95) + " ms");
      const bad = (codes.failed || 0) + Object.entries(codes).filter(([k]) => /^5/.test(k)).reduce((a, [, v]) => a + v, 0);
      const ok = bad <= total * 0.01 && at(0.95) < 3000;
      console.log(ok ? "✅ store pages kept up under load" : "❌ store pages struggled under load");
      process.exit(ok ? 0 : 1);
    });'
  LOAD_RESULT=$?

  echo
  echo "== the last piece: 20 shoppers order the same single item at once"
  $C exec -T backend node - race "$TAG" < live-check/db.cjs
  RACE_RESULT=$?
fi

echo
echo "== 3/3 backup drill (copy the database into a throwaway Postgres)"
DIRECT="$(grep -E '^DIRECT_DATABASE_URL=' .env | head -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/')"
COUNTS='select (select count(*) from "User"), (select count(*) from "Product"), (select count(*) from "Order"), (select count(*) from "Category"), (select count(*) from "ShippingZone"), (select count(*) from "_prisma_migrations")'
docker network create "$DRILL" >/dev/null
docker run -d --name "$DRILL" --network "$DRILL" -e POSTGRES_PASSWORD=drill "$PG_IMAGE" >/dev/null
for i in $(seq 1 30); do docker exec "$DRILL" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
DRILL_OUT="$(SRC="$DIRECT" docker run --rm --network "$DRILL" -e SRC -e Q="$COUNTS" -e H="$DRILL" "$PG_IMAGE" sh -c '
  pg_dump "$SRC" --format=custom --no-owner --no-acl --file=/tmp/d.dump &&
  PGPASSWORD=drill pg_restore --no-owner --no-acl -h "$H" -U postgres -d postgres /tmp/d.dump 2>/dev/null;
  echo "live:     $(psql "$SRC" -At -F " " -c "$Q")";
  echo "restored: $(PGPASSWORD=drill psql -h "$H" -U postgres -d postgres -At -F " " -c "$Q")"' 2>&1)"
echo "   users products orders categories zones migrations"
echo "$DRILL_OUT" | sed 's/^/   /'
LIVE_LINE="$(echo "$DRILL_OUT" | sed -n 's/^live: *//p')"
RESTORED_LINE="$(echo "$DRILL_OUT" | sed -n 's/^restored: *//p')"
if [ -n "$LIVE_LINE" ] && [ "$LIVE_LINE" = "$RESTORED_LINE" ]; then
  echo "✅ backup drill: the copy restored completely"
  DRILL_RESULT=0
else
  echo "❌ backup drill: the restored copy does not match"
  DRILL_RESULT=1
fi

echo
if [ "$BROWSER_RESULT" = 0 ] && [ "$DRILL_RESULT" = 0 ] && [ "$LOAD_RESULT" = 0 ] && [ "$RACE_RESULT" = 0 ]; then
  echo "ALL CHECKS PASSED"
else
  echo "SOME CHECKS FAILED (see ❌ above)"
fi
