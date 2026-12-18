# Production readiness checklist (final pre-merge campaign)

Nothing in this file was done on a server, on GitHub or on a persistent database. "Local evidence" is what the repositories and their tests
prove; "Cannot be proven locally" is what still needs a person with access. Supersedes the summary in `EXTERNAL_VERIFICATION_CHECKLIST.md`
(which keeps the step-by-step checks).

| # | Item | Status | Local evidence | Cannot be proven locally | Who / what later | Blocks push | Blocks production |
|---|---|---|---|---|---|---|---|
| 1 | F-07 target migration status | BLOCKED on evidence | Both file versions pinned (`migrations.sha256`, `docs/migration-originals/`), read-only report ready (`prisma/preflight/migration-state.readonly.sql`), decision table (`MIGRATION_F07_DECISION.md`) | Whether the original `20261111000000` was ever applied or failed on the target | Owner approves running the read-only report; then the decision table | **Yes** (the branch carries an amended migration) | **Yes** |
| 2 | Paymob C-01 sandbox | EXTERNAL | Signed `obj.order.id` binding and gates covered by unit + temp-PostgreSQL tests | Real Paymob callbacks | Owner + Paymob sandbox on staging | No | **Yes** (for enabling card payments; the gate stays closed until then) |
| 3 | Database backup | EXTERNAL | `deploy/backup.sh` and `deploy/restore-drill.sh` exist | That recent backups exist off the server and open (`deploy/backup-verify.sh`, `deploy/check-offsite-backup.sh`) | Owner: the server | No | **Yes** |
| 4 | Neon restore drill | EXTERNAL | `restore-drill.yml` exists (restores into a throwaway Postgres in CI) | An actual restore | Owner: run it, record the result | No | **Yes** |
| 5 | Environment variable presence (names only) | EXTERNAL | Required names: `src/config/environment.validation.ts`; the built app starts with test values for exactly those names; optional new names: `WHATSAPP_TEMPLATE_PAYMENT_VERIFIED`, `WHATSAPP_TEMPLATE_LANGUAGE`, `GUEST_TRUST_PROXY_HOPS` (store) | That the host defines them | Owner compares names on the host | No | **Yes** |
| 6 | GitHub Actions recent runs | EXTERNAL | Workflows parse; none was triggered | Run history | Owner | No | No (informational) |
| 7 | GitHub Actions secrets presence | EXTERNAL | Names used: `API_BASE_URL`, `INTERNAL_CRON_SECRET`, `PRODUCTION_DATABASE_URL`, `BACKUP_PASSPHRASE`; optional new: `RIVE_BACKEND_READ_TOKEN` (admin + store repos, read-only Contents on rive-backend), variable `RIVE_BACKEND_CONTRACT_REF` | Presence | Owner (never the values) | No | No; without the token CI only warns that the cross-repo contract was not compared |
| 8 | VPS Caddy configuration | EXTERNAL | `deploy/Caddyfile*`: `/api/v1/*` to backend, everything else (incl. `/api/guest/*`) to the store, `/api/v1/internal/*` 404, no `trusted_proxies` | That the server runs this file; that Caddy overwrites client `X-Forwarded-*` (Caddy was not available locally) | Owner on the server | No | **Yes** |
| 9 | Guest rate limiting | DONE in the app / EXTERNAL at the proxy | Gateway limits per visitor (`rive-store lib/guest-rate-limit.ts`, tests R-01..R-06); backend throttling behind it | A proxy-level limit (needs a custom Caddy build with a rate-limit plugin; stock image has none) | Owner decision | No | No (recommended) |
| 10 | Guest cookie over HTTPS | EXTERNAL | Flags asserted in tests and against a real `next start`; `__Host-` prefix, no Domain | Real browsers (Chrome, Safari, iOS, Android) on HTTPS | Staging run | No | **Yes** |
| 11 | WhatsApp approved template | EXTERNAL | Without a configured template a late message is `FAILED: TEMPLATE_NOT_CONFIGURED` (never "sent") | Meta approval of a template; its exact name/language | Owner in WhatsApp Manager, then set the two env names | No | No (messages wait as FAILED and can be retried from the dashboard) |
| 12 | WhatsApp cron | PREPARED, not active | Cron line in `deploy/docker-compose.lite.yml`, manual workflow `dispatch-notifications.yml`; overlapping runs are safe (SKIP LOCKED + lease) | That the server runs the new compose file | Owner deploys the compose file | No | No (until then only reconciliation runs trigger a dispatch) |
| 13 | Outbox admin visibility | DONE | Admin page `/dashboard/notification-outbox` + tests; backend actions journaled | — | — | No | No |
| 14 | Mobile real-device testing | EXTERNAL | Component tests only | Real devices | Owner / QA | No | **Yes** |
| 15 | Domain riveeg.com | EXTERNAL | `SITE_URL` default, Caddy `{$DOMAIN}` | DNS / TLS on the server | Owner | No | **Yes** |
| 16 | noindex / indexing decision | DECISION | `SEARCH_INDEXING_ENABLED = false` + test, robots disallow, Caddy `X-Robots-Tag` | — | Owner decides when to open indexing (code + Caddy together) | No | No |
| 17 | Migration execution plan | PREPARED | Order: `20261106120000` → `…130000` → `20261111000000` (after item 1) → `20261115000000` → `20261116000000` → `20261117000000` → `20261118000000`; all additive; replayed + rolled back on a throwaway PostgreSQL (`npm run test:migrations`, 54 checks). Note: `entrypoint.sh` runs `prisma migrate deploy` at every container start, so deploying the image IS applying the migrations | The target's current state | Owner approval for the deploy that carries them, after item 1 and a backup | **Yes** (with item 1) | **Yes** |
| 18 | Rollback and recovery plan | PREPARED | `prisma/rollback/README.md` (newest first; what each loses; what is not reversible), tests pin the files | That a rollback is ever safe for real data: some lose data by design | Owner decision at the time; restore from backup is the last resort | No | No |

## Classification after the final completion campaign
Categories: VERIFIED LOCALLY / EXTERNAL VERIFICATION / OWNER ACTION REQUIRED / BLOCKER / NOT REQUIRED YET. "Local" never means GitHub CI, VPS or production.

| # | Item | Class | Note |
|---|---|---|---|
| 1 | F-07 target migration state | **BLOCKER** (owner action: approve running `scripts/run-f07-report.sh`) | Not inspected. Runner forces a read-only session; tested on a throwaway DB only. |
| 2 | Paymob sandbox | EXTERNAL VERIFICATION | Card gate closed and verified closed locally (`cardPaymentAvailable:false` on the built app). |
| 3 | Neon backup | EXTERNAL VERIFICATION | |
| 4 | Neon restore drill | EXTERNAL VERIFICATION | |
| 5 | Environment variable names on the host | EXTERNAL VERIFICATION | Built app starts with only the already-required names; new optional names listed in item 5 above. |
| 6 | GitHub Actions run history | EXTERNAL VERIFICATION | No workflow was run. |
| 7 | GitHub secrets | OWNER ACTION REQUIRED | `RIVE_BACKEND_READ_TOKEN` in rive-dashboard and rive-storefront: steps in `CI_CONTRACT_SETUP.md`. Without it F-11 is not enforced in CI. |
| 8 | Caddy on the VPS | EXTERNAL VERIFICATION | Static audit only; Caddy was never run here. |
| 9 | Guest rate limiting | VERIFIED LOCALLY (app) / EXTERNAL VERIFICATION (VPS topology) | Real `next start`: 10 allowed then 429 + Retry-After, per visitor, forged first XFF entry does not help. |
| 10 | Guest cookie over HTTPS in browsers | EXTERNAL VERIFICATION | Flags verified with curl on `next start`; real browsers not run. |
| 11 | WhatsApp approved template | OWNER ACTION REQUIRED | Not assumed approved; messages outside 24 h end FAILED/TEMPLATE_NOT_CONFIGURED. |
| 12 | WhatsApp scheduling | OWNER ACTION REQUIRED | Prepared, inactive: `OUTBOX_ACTIVATION.md`. |
| 13 | Outbox admin visibility | VERIFIED LOCALLY | Admin unit + Playwright (mock API) + backend permission tests on a throwaway PostgreSQL. |
| 14 | Real mobile devices | EXTERNAL VERIFICATION | Only emulated viewports. |
| 15 | DNS / TLS riveeg.com | EXTERNAL VERIFICATION | |
| 16 | noindex decision | NOT REQUIRED YET | Stays closed until the owner opens indexing. |
| 17 | Migration execution plan | BLOCKER (with 1) | Order and rollbacks verified on a throwaway DB; deploying the image runs `migrate deploy`. |
| 18 | Rollback / recovery plan | OWNER ACTION REQUIRED | Documented; data-losing rollbacks need a decision at the time. |
