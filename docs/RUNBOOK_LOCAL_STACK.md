# Local full-stack proof (backend + admin + store + PostgreSQL 16 + n8n + Caddy)

Brings the **real deployment package** (`deploy/docker-compose.yml`, `deploy/Caddyfile`, the three Dockerfiles) up on one machine, from zero,
with fake third-party keys and random secrets. Nothing real is contacted. Used to prove the package works before a server is rented.

## What you need
Docker with the compose plugin, `openssl`, `curl`, Node 22 (only for the browser check), and three checkouts side by side:
`rive-api`, `rive-dashboard`, `rive-storefront` (the script links them as `rive-backend`, `rive-admin`, `rive-store`, the names the server uses).

## Commands (from the backend checkout)
```bash
echo "127.0.0.1 rive.test www.rive.test admin.rive.test api.rive.test n8n.rive.test" | sudo tee -a /etc/hosts   # once
export RIVE_STACK_ROOT=$HOME/stack                # where the three folders are linked
export RIVE_LOCAL_ADMIN_PASSWORD='choose-a-12+-character-password'   # optional; a random one is generated into deploy/.env otherwise
bash deploy/local-stack.sh up        # build the 3 images, start Postgres, `prisma migrate deploy`, owner-only seed, start everything
bash deploy/local-stack.sh fixture   # 1 category + 1 product + 1 shipping zone (named LOCAL-TEST), store opened (maintenance off)
bash deploy/local-stack.sh smoke     # status code of every public page, the admin shell, health, and the paths Caddy must hide
NODE_PATH=$RIVE_STACK_ROOT/rive-store/node_modules RIVE_ENV_FILE=$RIVE_STACK_ROOT/rive-backend/deploy/.env \
  node deploy/local-browser-check.mjs   # real browser: 18 store pages + 33 admin pages (signed in), console/network errors counted
bash deploy/local-stack.sh down      # stop, delete containers + volumes + the generated deploy/.env
```
Expected from `smoke`: `200` for the store, admin and `/api/v1/health/live`; **`404`** for `/api/v1/internal/*` and `/api/v1/agent/*`
(Caddy hides them from the internet); **`403`** for the n8n editor (allow-list empty); `503` for `/api/v1/products` until `fixture` opens the store.

The store and admin end-to-end suites that exist in the store repo run against it with:
`E2E_TARGET_ENV=staging STORE_URL=https://rive.test API_URL=https://api.rive.test ADMIN_URL=https://admin.rive.test E2E_ADMIN_EMAIL=<SEED_ADMIN_EMAIL from deploy/.env> E2E_ADMIN_PASSWORD=<the password> E2E_SUITE=readonly|orders npx playwright test`
(add `ignoreHTTPSErrors: true` and the Caddy local certificate is accepted). The `orders` suite places a cash-on-delivery order with a fixed
phone number; the backend refuses a second one while the first is unconfirmed, so run it once per fresh database (or cancel that order).

## Guest-checkout journey (9 browser/API tests)
With the stack up, the store repo runs the whole guest journey against it: `E2E_LOCAL_STACK=1 RIVE_STACK_ROOT=$RIVE_STACK_ROOT npm run e2e:local` (see the store document LOCAL_JOURNEY). It created a product, searched in Arabic, placed a cash-on-delivery order as a guest, saw it in the admin, changed its status, recorded a return and the refund, and checked that registration and the card option are refused. Running it found that `local-stack.sh` did not generate `GUEST_SESSION_SECRET`, so the store answered 503 on guest checkout (fixed).

## Why the local domain is `rive.test`, not `localhost`
Browsers treat `admin.localhost` and `api.localhost` as different *sites*, so the SameSite session cookie is never sent to the API and sign-in
bounces back to `/login`. `rive.test` has a registrable domain, so the admin and API subdomains are the same site, exactly as `admin.riveeg.com`
and `api.riveeg.com` are on a server. Override with `RIVE_LOCAL_DOMAIN`.

## Sandbox / offline notes (only for machines that cannot reach the Alpine package mirror)
`local-stack.sh` builds from temporary copies of the Dockerfiles that skip the `apk` lines (the base image already contains libssl; a stand-in
`openssl` command lets Prisma detect it) and leaves out the `cron` and `backup` containers (they install packages when they start). The files in
the repository are not changed; a real server build runs them as written. Set `RIVE_LOCAL_NO_APK=0` to build the files exactly as they are.
Behind a proxy that builds cannot reach, give `RIVE_LOCAL_BUILD_CA` / `RIVE_LOCAL_BUILD_PROXY`.

## What this proof found and fixed (package defects, not local quirks)
1. `deploy/docker-compose.yml` was **not valid YAML** (unquoted `: ` inside two `${N8N_DB_PASSWORD:?...}` messages): `docker compose` refused to read it.
2. The store image **crashed at boot** (`Cannot find module './lib/csp'`): `next.config.ts` imports it and the image did not contain it.
3. The store image could **not be built on a first install**: pages prerender against the API during `next build`, and no API exists yet. A build argument `USE_STUB_API=1` (set by `setup.sh` for a first install only) uses the empty-list stub for the build; ISR then fills the pages.
4. Admin dashboard: `StatsPage` rendered a `<style>` element that React moves into `<head>`; the dashboard's CSP (`style-src 'self'`) blocks it. Print CSS moved to `index.css` (admin repo).
