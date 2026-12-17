# n8n hardening (RIV-REV-004, RIV-REV-013)

## What the code now enforces
- `deploy/docker-compose.yml` and `docker-compose.lite.yml` no longer default to `n8nio/n8n:latest`. `N8N_VERSION` is **required**
  (`docker compose config` fails with a clear message when it is empty). `setup.sh` writes an empty `N8N_VERSION=` line.
- Nothing was changed on any server. The owner must pick the version.

## How to choose and upgrade the version (owner action, needs the network and a server)
1. Read the n8n release notes for the target version (breaking changes, Code-node and env-access changes).
2. Pull the exact tag on a throwaway machine, import the workflows from `deploy/n8n-workflows/` and run the workflow tests
   listed in `deploy/n8n-workflows/STATUS.md` against the local stack (`SEND_MODE` empty = sending blocked).
3. Record the image digest (`docker buildx imagetools inspect n8nio/n8n:<tag>`) and, when you want an immutable pin, use
   `N8N_VERSION=<tag>@sha256:<digest>`. A digest cannot be produced offline, so this repository does not invent one.
4. Put the value in `deploy/.env` on the server and run `deploy/update.sh`. Roll back by restoring the previous value.

## Environment exposure: closed (`N8N_BLOCK_ENV_ACCESS_IN_NODE=true`)
Before: every workflow read its configuration and 14 variable names (`AGENT_SERVICE_TOKEN`, `TELEGRAM_BOT_TOKEN`, `RIVE_AGENT_WEBHOOK_SECRET`,
`ANTHROPIC_API_KEY`, `BOSTA_API_KEY`, `BOSTA_WEBHOOK_SECRET`, and the settings `RIVE_API_URL`, `SITE_DOMAIN`, `N8N_HOST`, `SEND_MODE`,
`ALLOWED_TEST_RECIPIENTS`, `BOSTA_AUTO_CREATE`, `ANTHROPIC_MODEL`, `TELEGRAM_OWNER_CHAT_ID`) from `$env`, so anyone who could edit a workflow
could read the secrets.
Now: the n8n container receives none of them (see `docs/DEPLOY_STAGING.md` section 6 for the import steps and the credential table).
* Settings are written into the workflow text at import time (`deploy/n8n/prepare-workflows.mjs`, which also fails if any `$env`,
  `process.env` or `$vars` is left, or if a secret value ended up in a file).
* Secrets are credentials (`deploy/n8n/credentials.mjs`), each limited to the host it is for.
* Code nodes (which cannot use credentials) call the gateway workflow P0-01; signatures are verified by the backend.
* The PostgreSQL password the container receives is the limited `n8n` role (`n8n-db-role.sh`), not the application's role; it is still
  an environment variable of the container (n8n needs it before any workflow exists) but `$env` is closed to workflows.

Proof (local, real n8n `2.50.12` with mock backend/Telegram/Bosta/Anthropic, `deploy/n8n/proof/run-proof.mjs`): see the PR text. Run it again
after changing a workflow or the n8n version:
`npm i n8n@<N8N_VERSION>` in a scratch folder, then `N8N_BIN=<that>/node_modules/.bin/n8n node deploy/n8n/proof/run-proof.mjs`
(n8n 2.50 needs Node >= 24).

Remaining risk:
- A workflow editor can still *use* a credential (not read it). Only the owner may have an editor account; do not enable public sign-up.
- The agent token is a single bearer with scopes `read+orders:write+alerts:write` (see `docs/AGENT_API.md`).

## Demo / test mode is off unless you turn it on (A5, P2d-32 / P2d-25)

The workflows used to carry `TEST_MODE: true` inside their on/off node, which also let the demo owner id and the demo thresholds count in production. Now every switch node reads `ALLOW_TEST_MODE`, which the import script writes into the file as a literal (default `false`). With it off, the demo runs answer `REJECTED_NOT_CONFIGURED`, a message cannot switch test mode on by itself, and the clock is the server's (P2-04, P3-03, P3-04, P3-12; the others already used the server clock). Set `ALLOW_TEST_MODE=true` only on a throwaway n8n when you want the demo runs (the proof script does). Tests: `src/security/n8n-test-mode-gate.spec.ts` (TG-1..6); real-n8n proof 72/72 with the switch on. UNCONFIRMED against a wired production input (the real input nodes are still the disabled placeholders).
