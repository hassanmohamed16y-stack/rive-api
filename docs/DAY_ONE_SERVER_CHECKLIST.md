# Day-one server checklist

Do these in order, on the day the server exists. Each step has the exact command and what you should see.
Marks: **[OWNER]** = needs a decision or a key from the owner. **[KEY]** = needs a real secret that is not in the repo.
Paths assume the three repos are cloned side by side under `/opt/rive/` (`rive-api`, `rive-dashboard`, `rive-storefront`).
Nothing here has been run on a real server yet: every "expected" line is what the local stack and the tests showed, so report any difference.

## 0. Before you start
- [OWNER] A server (Ubuntu LTS), root or sudo SSH access by key, a domain, a Cloudflare account for it.
- Know your own public IP (for the SSH allow-list).
- Read `docs/DEPLOY_STAGING.md` sections 1-5 once.

## 1. Server hardening: dry run, then real
```
cd /opt/rive/rive-api
SSH_PORT=22 ADMIN_SSH_ALLOW=<your-ip> sudo -E bash deploy/harden-server.sh
```
Expected: a list of what it WOULD change, ends with a note that nothing was applied. Read it. Keep your current SSH session open.
```
SSH_PORT=22 ADMIN_SSH_ALLOW=<your-ip> sudo -E bash deploy/harden-server.sh --apply
```
Expected: firewall on, SSH key-only, no lock-out warning. Open a SECOND terminal and log in before closing the first.
Note: Docker publishes ports 80/443 itself, so the firewall alone does not limit who reaches them. In step 4 limit 80/443 to Cloudflare addresses (or turn on Cloudflare authenticated origin pulls) so the server can only be reached through Cloudflare.

## 2. Deploy
```
cd /opt/rive/rive-api/deploy
bash setup.sh        # full stack (or setup-lite.sh for the small one)
docker compose ps
```
Expected: every service `healthy`; `setup.sh` printed generated passwords once (store them in a password manager) and created `.env` (mode 600) including `GUEST_SESSION_SECRET`.
- [OWNER] Fill in `SECURITY_CONTACT` (store) and the real domains in `.env` when asked.
- [KEY] Leave `PAYMOB_CARD_PAYMENTS_ENABLED=false`. Card stays closed until step 9 is finished.
- Check: `curl -s -o /dev/null -w '%{http_code}\n' https://<api-domain>/api/v1/health/live` -> `200`.
- Check: `.../api/v1/internal/x` and `.../api/v1/agent/x` -> `404`. n8n from mobile data -> `403`.

## 3. TLS and Cloudflare [OWNER]
1. Cloudflare DNS: proxied records for store, admin, api. SSL mode "Full (strict)".
2. Caddy gets its certificates on first start. `docker compose logs caddy | tail` -> "certificate obtained".
3. `curl -sI https://<store-domain> | head -3` -> `HTTP/2 200`, header `strict-transport-security` present.
4. Limit ports 80/443 to Cloudflare ranges (https://www.cloudflare.com/ips/) in the firewall.

## 4. TRUST_PROXY_HOPS: 1 versus 2 (this decides rate limits)
Behind Cloudflare AND Caddy the right value is `2`; with Caddy only it is `1`. Wrong value = everybody looks like one visitor, or the real address can be faked.
Needs the compose files from PR "hardening: pass proxy-hop settings" (they used to ignore `.env`). Check `docker compose config | grep TRUST_PROXY_HOPS` first.
```
# in deploy/.env
TRUST_PROXY_HOPS=2
GUEST_TRUST_PROXY_HOPS=2
docker compose up -d
```
Test with two different devices on two different networks: each does 6 wrong admin logins.
Expected: each device is blocked after its own 5th attempt (429 on the 6th), and the other device is NOT blocked by it.
If the second device is blocked too: the value is too low. If one device can try more than 5 times by sending its own `X-Forwarded-For`: too high.

## 5. Owner account and 2FA [OWNER]
Log in to admin with the seed owner account, change the password, turn on 2FA, save the recovery codes offline. Then remove/replace the seed password in `.env`.

## 6. Backup and restore drill on the real box
```
bash deploy/backup-verify.sh
bash deploy/restore-drill.sh --compare-live
```
Expected: "restore OK", row counts equal to live. [OWNER] Offsite copy: set the offsite variables from `docs/BACKUP.md`, then `bash deploy/check-offsite-backup.sh` -> OK.
Automatic runs:
```
sudo cp deploy/systemd/rive-* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rive-backup-verify.timer rive-restore-drill.timer
systemctl list-timers | grep rive
```

## 7. Monitoring files
```
sudo mkdir -p /etc/rive
sudo cp deploy/monitoring/host-watch.env.example /etc/rive/host-watch.env
sudo chmod 600 /etc/rive/host-watch.env      # [KEY] fill the alert target (Telegram) here
sudo bash deploy/monitoring/host-watch.sh    # by hand once
sudo cp deploy/monitoring/systemd/* /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now rive-host-watch.timer
```
Expected: the manual run prints OK lines and sends nothing; stop one container (`docker stop <name>`) and the next run alerts. Start it again.

## 8. Rollback and maintenance scripts
```
bash deploy/rollback.sh rive-api <previous-commit> --dry-run
bash deploy/maintenance.sh on  ; bash deploy/maintenance.sh status ; bash deploy/maintenance.sh off
```
Expected: dry run lists the steps and changes nothing; maintenance page shows while on, normal site after off.

## 9. Secret rotation helper
```
bash deploy/rotate-secret.sh --list
bash deploy/rotate-secret.sh <NAME>        # try on a non-critical one
```
Expected: prints what restarts, makes `.env.bak-<time>`. Delete the `.env.bak-*` files afterwards (they hold every secret).
[OWNER] Rotate any key that ever appeared in chat/screenshots (see `docs/OWNER_TODO.md`).

## 10. Paymob sandbox test plan [KEY] [OWNER]
Only with sandbox keys. Every item is UNCONFIRMED until done: the code was tested only against mocks.
1. Set sandbox keys; set `PAYMOB_CARD_PAYMENTS_ENABLED=true` on the sandbox/staging server only.
2. Pay a test order. Expected: order PAID once; in the payload `intention_order_id` equals `obj.order.id` (`docs/PAYMOB_ORDER_ASSOCIATION.md`). If not, stop and report.
3. `transaction_inquiry`: in admin or `POST /api/v1/payments/reconcile` with a stuck order. Expected: status taken from Paymob.
   Run reconcile twice at once: one call returns 409 `RECONCILE_ALREADY_RUNNING`.
4. Replay the same webhook (same body and valid HMAC). Expected: 200, nothing changes, one payment only.
5. Webhook with a wrong HMAC. Expected: rejected, nothing changes.
6. Partial refund from admin (`POST /admin/orders/:id/refund`). Expected: refund row PENDING then resolved; order total refunded correct; audit entry present. A failed refund can be closed with `/refunds/:id/resolve`.
7. Go through `docs/EXTERNAL_VERIFICATION_CHECKLIST.md` (14 items).
8. **NEW-5 and NEW-6 (both UNCONFIRMED against the real Paymob, both OFF).** Do this only on the sandbox/staging server, after item 6 worked:
   - Make a partial refund (an approved return of ONE item of a two-item card order) and look at the transaction in the Paymob dashboard: does it show `is_refunded` true AND a `refunded_amount_cents` equal to that amount? (`GET https://accept.paymob.com/api/acceptance/transactions/<id>` with the API key.) If the field has another name or is missing, stop: `src/payment/refund-reconcile.ts` must be adapted first.
   - Set `PAYMOB_PARTIAL_REFUND_RECONCILE=true`, run the reconciliation (`POST /api/v1/payments/reconcile`). Expected: that order is NOT reported as a mismatch. Then refund a small amount from the Paymob dashboard only (not from admin) and reconcile again. Expected: the order IS reported for review ("refunded outside the system"), and nothing is recorded by itself.
   - Set `RETURN_AUTO_CLOSE_ON_REFUND=true`. Refund an approved return from admin. Expected: the return shows CLOSED by itself, one audit entry `return.auto_closed`, the stock count unchanged by the refund. Repeat the refund request with the same Idempotency-Key: nothing changes.
   - If anything differs, set both back to `false` (nothing else to undo) and report the difference.
9. Set the gate back to `false` unless you decided to launch cards.

## 11. Penetration-test checklist against the real host
Run from a machine outside the server; stay inside your own domains.
- Route sweep without a token: only public routes answer 2xx, the rest 401/403/404.
- `/api/v1/internal/*` and `/api/v1/agent/*` through the public host, also with path tricks (double slash, `%2f`, trailing dot, upper case, `;x`): all 404.
- n8n paths through the public host: 403/404.
- Direct request to the server IP (not through Cloudflare) on 80/443: should be refused or not serve the site after step 3.4.
- Response headers on all three hosts: HSTS, `x-content-type-options`, CSP on the store, no `server` version.
- Throttles: admin login (5/15 min), `/orders/track` (4th call 429), registration (403 `REGISTRATION_CLOSED`), card payment (`PAYMOB_CARD_PAYMENTS_DISABLED`).
- Guest checkout works with no account; the same cart with a tampered guest cookie is refused.
- Upload a file with a fake image extension to the admin upload: refused.
- `https://<store>/.well-known/security.txt` shows your `SECURITY_CONTACT`.

## 12. Done when
`docker compose ps` all healthy, step 6 drill passed, step 4 test passed, timers listed, owner has 2FA, card gate still closed, and `docs/HANDOVER.md` section 6 updated with what was done.

## Database driver (Prisma 7) - read before the first deploy
- The app now talks to PostgreSQL through the `pg` driver. **It checks the TLS certificate.** The old engine could be told to ignore a bad certificate; this one cannot.
  If the database is on the same server/compose network (the default here) there is no TLS and nothing to do. If you ever point `DATABASE_URL` at a managed database with TLS,
  use a certificate from a real authority. A self-signed one fails with error `P1010` or "self-signed certificate".
- Pool settings (all optional, in `deploy/.env`): `DATABASE_POOL_MAX` (default 10, or `connection_limit` from the URL), `DATABASE_CONNECT_TIMEOUT_MS` (default 5000), `DATABASE_IDLE_TIMEOUT_MS` (default 30000).
  10 connections per process is enough for one API container; keep it below the database `max_connections` divided by the number of processes.
- `prisma migrate dev` and `prisma db push` no longer run `generate`, and `migrate dev` / `migrate reset` no longer run the seed. The image build runs `prisma generate`;
  run the seed yourself once: `docker compose exec api npx prisma db seed`.

## 13. After Phase 8: things to check on the real server
1. **Payment-confirmation permission rollout:** after the deploy, log in as a non-owner role and confirm a transfer: it must be refused with 403; then tick `confirm payment receipt` for that role and repeat. The owner needs no action.
2. **Visit counter:** keep `VISIT_COUNTER_ENABLED=false` until the migration `visit_counter` is applied and the privacy text is live. Then switch on, open the shop with cookies accepted, and see one visit on the dashboard the next minute. Rollback: set it to `false` (no data is read or written); the three small tables can stay.
3. **Low-stock push** (migration `low_stock_alert_state`): after the first deploy variants that are already low are recorded silently (no flood). Lower the stock of one test variant below its limit and expect exactly one push.
4. **Flags to switch on only after the real Paymob sandbox test:** `RETURN_AUTO_CLOSE_ON_REFUND`, `PAYMOB_PARTIAL_REFUND_RECONCILE` (see section 10).
5. **Docker image after Prisma 7 [needs Docker]:** build the backend image; check `docker run --rm <image> npx prisma migrate deploy` works inside the final image (schema engine, `prisma.config.ts`, `dotenv`, entrypoint). Record image size and idle memory next to the numbers from before Prisma 7.
6. **Speed numbers after Prisma 7 [needs production-sized data]:** Arabic product search p95, the SQL reports, and the dashboard breakdowns (D4 was only tested on small data). Compare with `docs/CAPACITY_BASELINE.md`. If something is slower, say which query.
7. **Concurrency test (R5):** run `bash scripts/run-db-tests-local.sh src/orders/b1b2.db-sorting-idempotency` 20 times on the server database host. It failed once after Prisma 7 in the full suite; locally it passed 20 of 20 isolated runs (HANDOVER section 7, R5). If it fails again, first try `DATABASE_CONNECT_TIMEOUT_MS=10000`; never loosen the assertion.
8. **Managed database:** needs a certificate from a real authority (self-signed gives `P1010`). See "Database driver (Prisma 7)" below.
9. **Scan the images:** `bash deploy/scan-images.sh` (preflight with `DRY_RUN=1`).
10. **After the CI window:** merge the three GitHub Actions update PRs (backend #51, admin #19, store #20) if their checks are green, then close the old Dependabot PRs.

## 13b. Script policy of the store (nonce switch, off by default)
The store's `Content-Security-Policy` allows inline scripts today. A nonce-based policy is built in and stays OFF until the owner switches it on after testing on the server. It is a build-time switch: `CSP_NONCE` in `deploy/.env` is passed to the store image build, and changing it needs a rebuild of the store image.

| `CSP_NONCE` | Effect |
|---|---|
| empty (default) | No change: same header, pages cached. |
| `report` | The nonce policy is sent as `Content-Security-Policy-Report-Only` next to the current policy. Nothing is blocked; the browser console lists what the nonce policy would block. |
| `true` | The nonce policy is enforced. |

Both non-empty values render every store page per request, so expect lower throughput than with cached pages. Measure it on this server before relying on it (`deploy/load-baseline.mjs`, local stack or staging host only).

**Switch on, step by step**
1. Put `CSP_NONCE=report` in `deploy/.env`, then `cd /opt/rive/rive-backend/deploy && docker compose -f docker-compose.lite.yml -f docker-compose.web.yml build store && docker compose -f docker-compose.lite.yml -f docker-compose.web.yml up -d store`.
2. In a fresh browser profile open home, a product, cart, checkout, an order page, track and an info page, with the cookie choice on agree and on refuse. The console must show no `Content-Security-Policy-Report-Only` messages. `curl -sI https://<store-domain>/shop` must list both `content-security-policy` and `content-security-policy-report-only`.
3. Measure throughput (see above). Decide whether it is acceptable.
4. Put `CSP_NONCE=true` and rebuild the same way. Repeat the page check: no console errors, and with a Pixel ID set and the cookie choice on agree, the pixel request to the Meta host is sent. `curl -sI https://<store-domain>/shop` must list a single `content-security-policy` whose `script-src` has a `nonce-` value and no `unsafe-inline`.
5. Keep watching the console and the order flow for a day.

**Roll back:** empty `CSP_NONCE` (or remove the line) in `deploy/.env`, rebuild and restart the store as in step 1. The previous policy and cached pages return. Nothing in the database or the API changes either way.

## 14. Final-audit additions: checks that need the real server, a browser or real keys
1. **Repository names at first deploy.** After `setup.sh`, run `git -C /opt/rive/rive-backend remote -v`, the same for `rive-admin` and `rive-store`. Expected: `.../rive-api.git`, `.../rive-dashboard.git`, `.../rive-storefront.git`, with no `-2` anywhere.
2. **The store starts closed.** A new database has maintenance mode ON, so every public API call answers 503 until it is switched off. After the smoke tests, open the dashboard, Settings, turn maintenance mode off, then load the home page and a product page.
3. **Search indexing is off on purpose.** `SEARCH_INDEXING_ENABLED` is false and the page `robots` meta says `noindex`. When the owner decides to open the site to search engines: set the flag, rebuild the store, check `/robots.txt`, `/sitemap.xml` (URLs on the real domain), one product page source (canonical, structured data, no `noindex`), then run Lighthouse (mobile) on home, category, product: the SEO score should be 90 or more. The dashboard, API and n8n hostnames must stay `noindex` (response header `X-Robots-Tag`).
4. **Cookie choice really gates tracking (real domain, fresh browser profile, DevTools Network tab + Application > Local Storage).** Before pressing the banner: no request to `facebook.com` or `connect.facebook.net`, no `POST /api/v1/visits`, no `rive_consent`, no `rive-utm-v1` key. Open a product URL with `?utm_source=test&utm_campaign=test` and confirm the key is still absent. Press agree: the pixel request, the visit request and `rive-utm-v1` appear. Open the cookie settings, choose refuse: `rive-utm-v1` disappears and no further tracking request is sent. Place a test order after refusing and check the order has no campaign tags.
5. **Rate-limit behaviour behind the real proxy** (needs `TRUST_PROXY_HOPS`, section 4): from two different networks, send 6 wrong staff logins and 11 order creations in a minute; each network is limited on its own and the other is not affected.
6. **Card payments stay closed.** On the server `PAYMOB_CARD_PAYMENTS_ENABLED` must be `false`; `POST /api/v1/orders` with `paymentMethod: ONLINE` must answer 400 with code `CARD_PAYMENT_UNAVAILABLE`.
7. **Bot check (only if `TURNSTILE_SECRET` is set).** The check lets a request through when Cloudflare cannot be reached, so shoppers are never blocked by an outage of the provider. Confirm a request without the token is refused with a 403 "Bot check required" answer, and look at the log for the warning line during any provider outage.
8. **Load figures on the real machine.** `DURATION=15 NODE_PATH=<dir with node_modules/autocannon> RIVE_LOCAL_DOMAIN=<local test domain> node deploy/load-baseline.mjs` (local stack only, never the live domain). Local reference on a 4-core shared machine (API, database and load generator together, 50 connections, 5,000 products): product list about 350 requests/s (p99 about 220 ms), product page about 630 requests/s (p99 about 135 ms), selective Arabic search about 480 requests/s (p99 about 210 ms); a search word that matches every product was slow in that measurement (about 60 requests/s, p50 about 0.8 s) because all matching ids were read before paging; the search match is now part of the paged list query, so measure it again here. API memory stayed near 570 MB. Public read routes are limited to `PUBLIC_READ_THROTTLE_LIMIT` (default 120 per minute per address); the figures above were taken with that limit raised.
9. **Concurrency suite on the server host.** Section 13, item 7 still applies; expected 20 of 20.
10. **Images and Docker build.** Nothing in this audit could build the Docker images (no Docker daemon in the audit environment). Build all three, run `bash deploy/scan-images.sh`, and compare image size and idle memory (section 13, items 5 and 9).

11. **Docker log rotation.** The API writes every 4xx answer to its log at error level, so a burst of bad requests produces many lines. Confirm rotation is in effect on the server: `docker inspect --format '{{.HostConfig.LogConfig}}' $(docker compose ps -q backend)` should show `json-file` with `max-size:10m` and `max-file:5` (set in `deploy/docker-compose.yml`). Check the same for the other services, and that `/var/lib/docker/containers` does not keep growing (`du -sh /var/lib/docker/containers` a week after launch).
12. **Sitemap.** `/sitemap.xml` is a sitemap index. It lists `/sitemap/pages.xml` (fixed pages, collections, published info pages) and one `/sitemap/products-N.xml` per 1,000 products, so there is no product cap. Each product URL has a `<lastmod>` from the product's update time. It is only advertised in `/robots.txt` after `SEARCH_INDEXING_ENABLED` is turned on (off by default). Check on the real domain: open `/sitemap.xml`, open the last `products-N.xml`, compare the total number of `<loc>` lines across the product files with the product count in the dashboard, and confirm `/sitemap/products-<last+1>.xml` answers 404. If the product API is down the sitemap routes answer 503 (never a partial file); they recover on their own once it is back.
