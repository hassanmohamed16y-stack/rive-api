# Deploying RIVÉ to a staging server (single file)

Everything here was run for real on one machine with Docker (`docs/RUNBOOK_LOCAL_STACK.md`) except the parts marked **NOT PROVEN**
(they need a real server, a real domain, or real third-party accounts). Nothing in this file contains a real key, address or number.

## 1. What you need

| Item | Notes |
| --- | --- |
| A Linux VPS | 2 vCPU / 4 GB RAM / 40 GB disk is the starting point the limits below were sized for |
| A domain | `DOMAIN`, with A records for `@`, `www`, `admin`, `api`, `n8n` pointing at the VPS |
| Docker + compose v2 | `docker compose version` must work |
| The three repos | cloned as siblings: `/opt/rive/rive-backend`, `rive-admin`, `rive-store` |

## 2. First install

1. Clone the three repos next to each other (see `deploy/README.md`, the curl one-liner for `setup.sh` does it for you).
2. `bash deploy/setup.sh` asks for the domain and writes `deploy/.env` (random secrets, never committed). It builds the first time with
   `STORE_BUILD_USE_STUB_API=1` because there is no API to prerender from yet.
3. Run the hardening script on the host first if you have not (`docs/SERVER_HARDENING.md`: dry run first, then real).
4. Open the editor allow-list only for your own address: `N8N_UI_ALLOWED_IPS="203.0.113.7"` in `deploy/.env` (documentation address shown).
   Empty means nobody, which is the safe default.
5. `docker compose ps`: every service must show `healthy` within about two minutes.

## 3. How the containers are fenced in (proven locally)

Three networks, defined in `deploy/docker-compose.yml`:

| Network | Who is on it | Why |
| --- | --- | --- |
| `data` (internal, no internet) | postgres, backend, n8n, backup | the database has no route out and nobody outside can reach it |
| `web` | caddy, backend, admin, store, cron, backup | what the public sites need |
| `automation` | caddy, backend, n8n | n8n reaches Caddy (webhooks) and the backend (agent API) only |

Measured on the running stack: n8n reaches `backend` and `postgres`; it **cannot** reach `admin` or `store`. Postgres cannot reach the
internet. Store and admin cannot reach postgres.

Per container: `cap_drop: [ALL]` and `no-new-privileges` (backend, admin, store, n8n), read-only root filesystem (backend; the store
needs a writable `.next` for ISR), non-root users (node, unprivileged nginx), `restart: unless-stopped`, JSON log rotation (10 MB x 5),
healthchecks for postgres, backend, admin, store, n8n and caddy, and `mem_limit`, `cpus`, `pids_limit` for every service.
`src/security/compose-files-valid.spec.ts` fails if any of this is removed.

Resource limits are in the compose file next to each service. On a bigger host raise them there; do not remove them.

## 4. Caddy

* Headers on every site: HSTS, `nosniff`, `X-Frame-Options`, referrer policy, permissions policy, COOP; stricter set for the admin site.
* HTTPS: automatic certificates (Let's Encrypt) once DNS points at the server. **NOT PROVEN** here (locally Caddy uses its own CA).
* Request body limits: store 2 MB, admin 1 MB, n8n 5 MB, API 20 MB (image uploads). Measured: a 3 MB post to the store and admin
  sites is answered `413`.
* `/api/v1/internal/*` and `/api/v1/agent/*` answer 404 from the internet. The n8n editor answers 403 unless your address is on the list.
* **Search rate limit:** the stock Caddy image has no rate-limit module, so there is none at the edge. The API limits per visitor
  itself (measured: `429` after about 50 searches a minute from one address). For a flood protection layer in front of the shop pages,
  add a Cloudflare rate-limiting rule for the search URL (**NOT PROVEN**, needs the Cloudflare account).

## 5. Client address: `TRUST_PROXY_HOPS` and `GUEST_TRUST_PROXY_HOPS`

The per-visitor limits count the address the proxies report. Set the number of proxies between the internet and the app:

| Setup | `TRUST_PROXY_HOPS` (backend) | `GUEST_TRUST_PROXY_HOPS` (store) |
| --- | --- | --- |
| Caddy only (this compose file, no Cloudflare) | `1` (the default in the compose file) | `1` |
| Cloudflare in front of Caddy | `2` | `2` |

Caddy trusts Cloudflare's published ranges only (`trusted_proxies` in the Caddyfile). If you put another proxy in front, change both
numbers, otherwise every visitor looks like one address or a visitor can pick their own address. After changing them, check with two
different devices that each gets its own limit.

## 6. n8n isolation and credentials

Done and proven: own network (section 3), editor allow-list (403 outside it), own limited database role (`deploy/n8n-db-role.sh`),
settings-file permission enforcement, no capabilities, no new privileges, healthcheck, pinned version (`N8N_VERSION`, never `latest`),
and **no secret in the n8n container's environment: `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`**. A workflow Code node or expression cannot read
`$env` / `process.env`; the secrets are n8n *credentials* (encrypted with `N8N_ENCRYPTION_KEY`).

**Importing the workflows (replaces the old `docker compose cp` / `n8n import:workflow` steps):**
```bash
cd /opt/rive/rive-backend/deploy
bash n8n/import.sh                                     # lite setup: COMPOSE_FILES="-f docker-compose.lite.yml" bash n8n/import.sh
```
It reads `deploy/.env`, writes the non-secret settings (`SEND_MODE`, `TELEGRAM_OWNER_CHAT_ID`, ...) into the workflow files inside the
container, creates the credentials from the secrets (handed to that one command only), imports both, and leaves **every workflow inactive**.
Changing a setting later = edit `deploy/.env`, run the script again, publish again.
**Publish by hand** (n8n UI > Publish, or `docker compose exec n8n n8n publish:workflow --id=<id>`), in this order:
`wfp001` (P0-01 gateway), `wfp105` (P1-05), `wfp108` (P1-08), then the others you use (P1-01 ... P1-04, P1-07, ...). Then create the n8n
Data tables listed in `deploy/n8n-workflows/README.md`.

| Credential (n8n name) | Type | Made from `.env` | Limited to host |
| --- | --- | --- | --- |
| Rive agent token | Header Auth (`Authorization: Bearer ...`) | `AGENT_N8N_TOKEN` | the backend (`RIVE_API_URL` host) |
| Rive Telegram bot | Telegram API | `TELEGRAM_BOT_TOKEN` | Telegram |
| Bosta API key | Header Auth (`Authorization`) | `BOSTA_API_KEY` | `BOSTA_API_BASE` host (default app.bosta.co) |
| Anthropic API key | Header Auth (`x-api-key`) | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_URL` host (default api.anthropic.com) |
| Bosta webhook secret | Header Auth (`Authorization`), used by the P2-02 Webhook node only | `BOSTA_WEBHOOK_SECRET` | none (no HTTP node may use it) |

`RIVE_AGENT_WEBHOOK_SECRET` is **not** in n8n at all any more: P1-01 and P4-08 ask the backend (`POST /api/v1/agent/webhook-signature/verify`,
scope `read`) whether a signature is genuine. Credentials are skipped when the value in `.env` is empty (that feature stays off).
The "Allowed HTTP Request Domains" limit stops an editor from pointing a credential at a server of their own.
Code nodes cannot use credentials in n8n 2.x, so they call the internal gateway workflow **P0-01** (`/webhook/rive-gw`) on the same
machine; it refuses anything not coming from 127.0.0.1, anything with a proxy header, and paths outside `/api/v1/agent` (backend) or
`/cities` `/deliveries` (Bosta). Caddy also answers 404 for that path from the internet.

**What this does NOT do:** a person with the "edit workflows" role can still *use* the credentials (for example make the backend call
with the agent token) but can no longer read their values, and cannot send them elsewhere. Keep editor accounts to the owner only.
**Not proven here:** the Caddy 404 for `/webhook/rive-gw` (no Caddy/Docker in the build sandbox: `docker compose config` and the
workflow side were proven, see `docs/N8N_HARDENING.md`), and everything against the real Telegram, Bosta and Anthropic services
(the mocks follow their documented request shapes; marked UNCONFIRMED against the real provider).

## 7. Updating and rolling back

`bash deploy/update.sh` pulls, rebuilds and restarts, and runs migrations. Roll back by checking out the previous tag in each repo and
running the same script (database migrations are forward-only: restore a backup if a migration must be undone, see
`docs/RUNBOOK_BACKUP_RESTORE.md`; `deploy/rollback.sh` does the code part).

## 8. Checklist before you call staging ready

- [ ] `docker compose ps` all healthy
- [ ] `https://api.<domain>/api/v1/health/live` answers 200
- [ ] `https://api.<domain>/api/v1/internal/x` and `/api/v1/agent/x` answer 404
- [ ] `https://n8n.<domain>/` answers 403 from a phone on mobile data
- [ ] the owner logs in, changes the password, and 2FA is on
- [ ] a backup ran and a restore drill passed (T4)
- [ ] card payments are still closed (`docs/PRODUCTION_READINESS_CHECKLIST.md`)
