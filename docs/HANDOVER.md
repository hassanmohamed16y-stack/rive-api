# Handover

Read this first. It is written for someone who joins in January and has not seen the project. Last updated: 2026-12-17 (final audit).

Three private repositories, base branch `main`: `rive-api` (this one), `rive-dashboard`, `rive-storefront`. Everything described below is merged into `main` of each and green locally. The owner reviews and merges every change. The old repositories without `-2` are archived: do not touch them.

## 1. What the system is
**Names.** GitHub repositories: `rive-api`, `rive-dashboard`, `rive-storefront`. On the server (`/opt/rive/`) the same three are checked out in folders called `rive-backend`, `rive-admin` and `rive-store`; `deploy/setup.sh` and `deploy/add-web.sh` map the names. The other repositories whose names end in `-2`, and the ones without the suffix, are retired: do not deploy from them.

Caddy (HTTPS, headers, rate limits; hides `/api/v1/internal/*` and `/api/v1/agent/*`) in front of three apps:
**store** (Next.js, port 3000), **admin** (Vite SPA behind unprivileged nginx, 8080) and **backend** (NestJS + Prisma, 3000) on **PostgreSQL 16**.
**n8n** (automation, own database role) talks to the backend over an internal network with a scoped agent token. A `cron` container calls internal backend endpoints; a `backup` container dumps the database daily.
Everything is `deploy/docker-compose.yml`. Contracts shared between repos live in `contracts/` (backend) with byte-identical copies in admin (`e2e/`) and store (`contracts/`); tests in every repo compare versions and hashes (current: api-routes v21, product-list v2, admin-semantics v1).

Launch posture (all enforced in code, not only in documents):
- Guest checkout only. `CUSTOMER_REGISTRATION_ENABLED` is off, so customer sign-up is refused.
- Card payments (Paymob) closed: `PAYMOB_CARD_PAYMENTS_ENABLED=false`. Cash on delivery is the only payment method. Nothing in the repositories contacts a real provider.
- The store needs `GUEST_SESSION_SECRET` in production (it answers 503 on guest routes without it). `deploy/setup.sh` and `deploy/update.sh` generate it.
- No demo data in any seed. The seed creates only the owner account (`SEED_ADMIN_EMAIL`, no default), roles and message templates, and is idempotent.

## 2. How to run and check things
| What | Command |
|---|---|
| Everything in one go, with a PASS/FAIL summary (F6) | `npm run verify:all` (add `-- --keep-going` to list every failure; same command in all three repos) |
| Unit + lint + types, per repo | `npm ci && npm run check` (backend skips database-gated suites) |
| Backend database-gated suites | `npm run test:db` (starts a throw-away PostgreSQL) |
| Env registry vs `.env.example` vs compose vs docs | `npm run check:env` (regenerate docs: `npm run docs:env`) |
| Doc links | `npm run check:docs` |
| Migrations from empty + rollbacks | `npm run test:migrations` |
| Whole stack in Docker | `docs/RUNBOOK_LOCAL_STACK.md` (`deploy/local-stack.sh up | fixture | smoke | down`) |
| Admin browser tests (mock API) | `npm run test:e2e` in admin |
| Store browser tests (mock API) | `npm run e2e:mock` in store, see the store repo document MOCK_E2E; against a real target: `e2e:readonly`, `e2e:orders` |
| SBOM and licence check | `docs/SUPPLY_CHAIN.md` |

## 3. Where things are documented
`docs/INDEX.md` is the map. **Day-one order of work: `docs/DAY_ONE_SERVER_CHECKLIST.md`; what only the owner can do: `docs/OWNER_TODO.md`.** The ones to know: `DEPLOY_STAGING.md` (single deployment document), `SERVER_HARDENING.md`, `RUNBOOK_BACKUP_RESTORE.md`, `RUNBOOK_LOCAL_STACK.md`, `INCIDENT_PLAYBOOK.md`, `LAUNCH_PLAN.md`, `OWNER_CHECKLIST.md` (owner, Egyptian Arabic), `CAPACITY_BASELINE.md`, `MONITORING.md`, `SECRETS_ROTATION.md`, `META_CAPI.md`, `ENV_VARIABLES.md` (generated). Admin and store have short handover copies that point back here.

## 4. What exists now (all merged)
- **Deployment package:** isolated networks, limits, healthchecks, body limits, Caddy limits; hardening script (dry-run by default); encrypted backups, restore drill and verify; monitoring files (not enabled); `rollback.sh`, `maintenance.sh`, `rotate-secret.sh`.
- **Checkout and orders:** price compare-and-swap in the Excel import; `usagePerCustomer` for guests binds to phone and hashed e-mail; signed guest session ids (HMAC) in the store; orphan payment-proof cleanup; admin upload audit entries; audit-trail coverage check (`scripts/audit-coverage.exempt.json` lists what is knowingly unaudited, with reasons); anti-fraud rules behind `FRAUD_RULES_MODE` (off by default, flag only, weights untuned); Meta CAPI server events (off by default); reviews are plain, bounded text.
- **Search and catalogue:** Arabic-aware search with a generated `searchText` column and trigram index; `hasDiscount` generated column and partial index; old product slugs redirect (`ProductSlugHistory`, store answers 308).
- **Privacy:** `GET /me/data-export` (API only; see section 6).
- **n8n:** secrets are credentials, `$env` is blocked, gateway workflow, permanent dedup table (`rive_events`), test mode only when `ALLOW_TEST_MODE` was set at import.
- **Store pages:** product page (size guide, unavailable sizes, discreet-packaging line), cart review, payment step with COD first and total on the button; axe accessibility checks; mobile performance baseline; consent tests; security.txt (needs `SECURITY_CONTACT`).
- **Owner tools:** default Arabic/English message templates plus a review page, default staff roles as code.

### Dashboard cards (D1)
`GET /admin/dashboard/kpis?period=today|7d|30d|90d|custom[&from=&to=]` (permission `stats.view`) returns per metric the current value, the previous period (same length, right before), `changePct` (one decimal; `null` when the previous value is 0, never NaN/Infinity) and a zero-filled daily series. Days are Africa/Cairo calendar days. Metrics: `revenue` (the ONE revenue definition, shared SQL fragments in `revenue-query.ts`), `orders` (active orders), `averageOrderValue` (revenue / paid active orders), `newCustomers` (first order of a user or shipping phone falls in the period), `cancelledRate` ((cancelled + refunded) / all but expired), `lowStock` (snapshot of now, no previous). Code: `src/dashboard/dashboard-kpis.ts`, `kpi-period.ts`. "today" compares with yesterday up to the SAME Cairo wall-clock time (R1: `previous.until`, "HH:MM:SS"); other periods compare whole days. Contract api-routes v17.
Time-zone note: `Order.createdAt` is `TIMESTAMP` WITHOUT time zone holding UTC. The correct Cairo day is `(ts AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Cairo'`; the old `getDailySales` used `ts AT TIME ZONE 'Africa/Cairo'` (shifted the wrong way) and is fixed in this PR. Any other raw SQL that groups by Cairo day must use the first form.

### Notifications and "needs attention" (D2)
The bell, the inbox, Web Push and per-device kind opt-outs already existed (`src/push`). D2 added: (1) `GET /admin/dashboard/attention` (stats.view): counts only, and each group is returned only to someone who may open its page (orders awaiting confirmation + oldest waiting time, transfer proofs to review, open returns, refunds needing review, low stock, failed customer messages from the outbox); (2) a new-order push now carries order number, amount and payment method ONLY (no name, phone, city, items, note, coupon or campaign; the Telegram text for the owner is unchanged); (3) admin polling pauses while the tab is hidden and backs off after failures. R2: `POST /admin/push/inbox/:id/read` marks ONE notification read (table `AdminNotificationRead`, migration `20261222000000_admin_notification_read`, rollback in `prisma/rollback`); only for notifications the admin may see (else 404); "mark all" is unchanged. Contract api-routes v19. R3 added the "low stock" push kind `stock.low`: `PushService.checkLowStock` runs with each dispatch, announces a variant once when its stock falls to `AlertSettings.lowStockThreshold`, remembers it in `LowStockAlertState` (migration `20261222000100_low_stock_alert_state`; it pre-fills the variants already low so the deploy does not flood the phone) and forgets it when the stock is above the threshold again. Text: product name and remaining quantity only. Honours `lowStockAlertsEnabled` (off = silent but remembered) and the per-device kind opt-out. Not added: an abandoned-cart-recovery push (no such event exists).

### Visit counter and conversion (D3)
Store (consented visitors only, `components/visit-counter.tsx`) -> `POST /api/v1/visits` (public, throttled 60/min/IP, always 204): body is `{pageType, referrer, viewId}` category words only. `VisitsService` keys = HMAC(day-key derived from `JWT_SECRET`, IP + browser string) so a visitor cannot be linked across days; keys kept 2 days (`VisitDedup`), counts kept 400 days (`VisitDaily`, `VisitDailyTotals`); cap 30 views/visitor/minute; bots ignored; the same `viewId` counts once. Admin card: `GET /admin/dashboard/visits` (stats.view): visitors, pageViews, conversionRate = active orders / consenting visitors (hidden under 100 visitors; "today" has no previous value). Because only consenting visitors are counted the rate reads higher than the truth: the card says so. Migration `20261222000200_visit_counter` (additive) + rollback. Plain-words privacy text: `docs/PRIVACY_AND_RETENTION.md` section 7. Contract api-routes v20. Switch off: store flag below, or revert; no new environment variable (the key material is derived from `JWT_SECRET`; without it nothing is counted).

### Breakdowns and today at a glance (D4)
`GET /admin/dashboard/breakdowns?period=...` (stats.view; `src/dashboard/dashboard-breakdowns.ts`): top 5 products by units sold (sold statuses), top 5 cities by net revenue (the ONE revenue definition), payment-method split of active orders with share, each with the previous-period value and change (for "today": same elapsed hours of yesterday), plus `today` = revenue, orders and time of the last order for the current Cairo day. Contract api-routes v21. Not measured at production size yet (see the server checklist).

### Payment-confirmation permission (E1)
`orders.confirm_payment` ("تأكيد استلام الدفع") is separate from `orders.update_status`. It is required for: `PATCH /admin/orders/:id/confirm-transfer`, `PATCH /admin/orders/:id/cod-collected`, setting an order to PAID through `PATCH /admin/orders/:id/status`, and creating a manual order with `paid: true`. Default roles: only `full_admin` (it takes the whole catalogue); `sales` and `support` do not, and `staff-policy.spec.ts` keeps it owner-only. **Upgrade path:** no migration. At backend start the catalogue sync creates the permission row and grants it to `full_admin`, so the owner keeps working. An existing custom role or a live `sales` role gets it only when the owner ticks it in Admin > Roles (audited). Rollback: revert the PR; the permission row is harmless. Audit-trail entries of the confirm actions are unchanged.

## 5. Rules that every change must keep
1. Never merge; one small PR per task; no real keys, IDs, phones, IPs, no real services.
2. Card gate closed; no demo data in committed seeds; no repo-settings changes; Dependabot PRs are the owner's.
3. A migration that was applied anywhere never changes: add a new one, append its hash to `prisma/migrations.sha256` (sorted), and add `prisma/rollback/<name>.down.sql`.
4. New environment variable: add it to `scripts/env-registry.json`, run `npm run docs:env`, and `npm run check:env` must pass.
5. New admin route: it must write an audit entry, or be listed in `scripts/audit-coverage.exempt.json` with a reason.
6. Contract changes: bump the version in `contracts/MANIFEST.json`, copy to admin (and store for product-list) in the same step.
7. Vulnerability details go to the owner privately, never into files, PR text or commit messages.

## 6. Known gaps and deferred work
- **Customer accounts / "download my data" button:** the store has no customer sign-in (guest-only at launch); the API exists. Account-page UI behind the registration flag is optional work (T8).
- **Built but OFF until the real Paymob sandbox (F2):** NEW-5 `PAYMOB_PARTIAL_REFUND_RECONCILE` (`src/payment/refund-reconcile.ts`, decision table + reconciliation hook: a refunded transaction is judged by `refunded_amount_cents` against the confirmed refunds; differences are only reported, never recorded) and NEW-6 `RETURN_AUTO_CLOSE_ON_REFUND` (`closeReturnForConfirmedRefund` in `paymob.service.ts`: APPROVED -> CLOSED in the confirming transaction, both on the normal confirmation and on a person resolving an UNKNOWN refund as refunded; compare-and-set so replays do nothing; stock untouched because the goods were restocked at approval). Both UNCONFIRMED against the real provider. Rollback: set the flag to false. Refund state itself comes from the synchronous refund call plus reconciliation; Paymob refund-leg callbacks are classified "not a payment" and deliberately do not change state.
- **Not done, needs the real Paymob sandbox or an owner decision:** most of the A5 findings (they need tables, an authenticated channel, a backend endpoint or a product decision). **A5 status (17 Dec 2026):** P2d-28, 29, 32 and 25 are done and tested. **P2d-27, 30, 31, 33, 34, 36, 38, 39, 40: CLOSED by the owner on 17 Dec 2026 without implementation.** Reason: the text that defines these items was in an early audit session that no longer exists and is in no repository, so they cannot be built or tested without guessing. If the same ideas come up in a future review or an independent pentest they are treated as new findings.
- **Not done, needs a server:** hardening for real, TLS + Cloudflare, `TRUST_PROXY_HOPS` test, restore drill on the real machine, monitoring activation, rotation and rollback on a real box, container image scan, load numbers on real hardware, independent pentest.
- **Not done, needs the owner:** real keys, 2FA, legal text, commercial decisions, `SECURITY_CONTACT`, reading the Arabic message templates: see `docs/OWNER_CHECKLIST.md`.
- **Mobile performance leftovers:** Amiri is kept (owner decision). Only open item: image bytes on the real catalogue, needs staging (file `PERFORMANCE_MOBILE` in the docs folder of the store repo). Accessibility: axe on every public store page (19 routes) and every admin page (64 tests) is clean; modals, login pages and a screen-reader pass are not covered.
- **Group C upgrades, re-checked 17 Dec 2026 (U3):**
  - *TypeScript 7:* blocked. `ts-jest` 29.4.15 (latest) allows TypeScript `>=4.3 <7` and `typescript-eslint` 8.76 allows `<6.1`; the Nest CLI follows the same. Unblock: a `ts-jest` and `typescript-eslint` release that lists 7. 10-minute re-test: `npm view ts-jest peerDependencies.typescript; npm view typescript-eslint peerDependencies.typescript`.
  - *NestJS 12:* blocked. `@nestjs/common` 12 is `"type": "module"` (ES modules only) and this app is CommonJS (Prisma 7 CommonJS client, ts-jest, Jest). Earlier trial: 241 of 291 suites failed to start. `@nestjs/passport` 12 is ES-modules-only too: tried alone on Nest 11, 31 suites could not load it. Unblock: moving the whole backend (build, Jest, Prisma client) to ES modules, or Node 24.9+ with Jest `require(esm)`; that is a project of its own, not a patch. 10-minute re-test: `npm i @nestjs/passport@12` then `npx jest src/auth` (expect "Must use import to load ES Module").
  - *otplib 13 (2FA):* **DONE 17 Dec 2026.** All code handling is in one module, `src/auth/utils/totp.util.ts` (same rules as before: SHA-1, 6 digits, 30 s step, one step either side, replay protection and audit entries untouched in `auth.service.ts`). Two things a plain upgrade would have broken, both handled and tested: (1) otplib 13 refuses secrets under 16 bytes, and every secret made by otplib 12 is 10 bytes, so the minimum is lowered on purpose (without it every existing admin is locked out); (2) otplib 13 throws on a malformed code where 12 returned "no match", so the module returns null (fail closed). Existing stored secrets work with no migration: proven with a fixed 10-byte secret and codes made by otplib 12, RFC 6238 test vectors, and an independent HMAC implementation. The package `otplib` itself is not a dependency any more: its entry file always loads ES-module-only plugins that Jest 30 on Node 22 cannot load, so the app uses `@otplib/core`, `@otplib/totp` and `@otplib/uri` (all CommonJS, same release) with Node's own `crypto`. New secrets are 20 bytes (were 10); the setup link no longer repeats the default period/digits/algorithm (apps assume them). Rollback: revert the PR; no data change, old and new secrets are the same base32 format. Still worth one real login with a real authenticator app on the server (DAY_ONE checklist).
  - *Admin:* `i18next` 27 + `react-i18next` 18 and `jsdom` 31 are merged. `eslint` 10 **done 17 Dec 2026 (admin PR, see PR list):** `eslint` 10.17 plus `@eslint/js` 10 (eslint 10 no longer brings it); the 103 `preserve-caught-error` errors were fixed by adding `{ cause: err }` to every re-thrown error (messages unchanged) and the 8 `no-useless-assignment` errors by removing the dead initial value (rule still on). Lint 0 errors, tsc, vitest 162 files / 1128 tests, Playwright mock API 224 passed / 11 skipped / 0 failed, build all pass. All plugins used by the admin config already list ESLint 10. Rollback: revert the PR, no data change. *Store:* `eslint` stays on 9. **Re-checked 17 Dec 2026:** `eslint-config-next` 16.5.2 now lists `eslint >=9.0.0` as peer (so it no longer blocks 10 itself), but three of its own dependencies still stop at ESLint 9: `eslint-plugin-react` 7.37.5 (`^9.7`), `eslint-plugin-jsx-a11y` 6.10.2 (`^9`) and `eslint-plugin-import` 2.32.0 (`^9`). Unchanged: wait for those three to list 10. Re-test: `npm view eslint-plugin-react peerDependencies.eslint; npm view eslint-plugin-jsx-a11y peerDependencies.eslint; npm view eslint-plugin-import peerDependencies.eslint`.
- **Unconfirmed against real providers:** Bosta edge cases, orphan-proof cleanup against real storage, refund confirm text, Paymob flows. They were tested on contract-faithful mocks only.

## 7. Known flaky tests
- Store `orders` e2e suite is not re-runnable on one database: the backend refuses a second unconfirmed order from the same phone.
- Admin: one `ProductsPage` unit test failed once under heavy machine load and passed on every re-run (timing, not logic); if it shows again in CI, raise its wait, never skip it.
- Backend: the concurrency test "ten concurrent identical requests create exactly one order" failed once after the Prisma 7 move; **R5 result (17 Dec 2026):** not reproducible locally: the test passed 20 of 20 repeated isolated runs with the default settings, and 3 of 3 with `DATABASE_POOL_MAX=2`. The single failure happened inside the full sequential suite, so the likely cause is connection set-up taking longer than the 5 s default while the machine was busy. The test and its assertion are unchanged. Server check and fallback: `docs/DAY_ONE_SERVER_CHECKLIST.md` section 13, item 7.
- No other flaky test is known; the admin `creates a new user` flake was a real bug and is fixed.

## 8. History (merged PRs, for orientation)
Backend #7-#39 were developed as a stacked series and merged through the integration PR #40; store #6-#15 through #16; admin #7-#13 one by one. The topics are listed in section 4. The git history of `main` has every PR title.

## Prisma 5 → 6 (U2, step 1)

- `@prisma/client` and `prisma` are 6.19.x. **No schema or database change**: there are no implicit many-to-many tables in this schema, so the
  "primary key instead of unique index" change of Prisma 6 does not apply and no `upgrade-to-v6` migration is needed. Proof: all migrations
  applied from an empty database and `prisma migrate diff` against `schema.prisma` is empty (`bash scripts/check-schema-drift-local.sh`; add `WITH_SEED=1` to also run the seed twice).
- `$use` no longer exists in the Prisma 6 types, so the soft-delete rules (Product, Order, User) moved from a middleware to a client extension:
  `src/prisma/soft-delete.extension.ts`. Same behaviour: reads hide `deletedAt` rows unless `includeDeleted: true`; `delete`/`deleteMany` set `deletedAt`
  (also inside a transaction); nested includes are not filtered (as before). `findUnique` now stays `findUnique` with an extra `deletedAt: null` filter instead of turning into `findFirst`
  (same result). `PrismaService` returns the extended client from its constructor.
- Checked and not affected: `postgresqlExtensions` preview + `extensions = [pg_trgm]` still valid; no `Bytes` fields; no `NotFoundError`; no reserved model names.
- Rollback: revert the PR (no data change). `npm ci` then `npx prisma generate`.
- Note for local runs: `scripts/test-migrations-local.sh` needs a UTF-8 locale (`LC_ALL=C.UTF-8`) or migration 20261218000000 fails with "conversion between UTF8 and SQL_ASCII".

## Prisma 6 → 7 (U2, step 2) - depends on the Prisma 6 PR

- **CommonJS works**: the new `prisma-client` generator has `moduleFormat = "cjs"`, so the backend stays CommonJS (no ESM conversion). Checked by generating and by the full suite.
- The generated client is in `src/generated/prisma` (git-ignored, built by `prisma generate`; `build`, `test`, `lint`, `typecheck` and `test:db` generate first). All imports of `@prisma/client` point there; `Decimal` comes from `@prisma/client/runtime/client`.
- ONE factory builds every client: `src/prisma/client-factory.ts` (`createPrismaClient`, `createPrismaAdapter`). `PrismaService`, seed, scripts and the tests all use it.
- Connection settings for the CLI moved to `prisma.config.ts` (it uses `DIRECT_DATABASE_URL` first, then `DATABASE_URL`; the seed command is there too). The app connects through the adapter and reads `DATABASE_URL`.
  Old URL parameters `connection_limit` and `schema` are still honoured by the factory.
- Behaviour change found by the tests and fixed: with the driver adapter a unique-violation (P2002) no longer carries `meta.target`; the WhatsApp duplicate check now reads both shapes (`uniqueViolationTargets`).
- `Prisma.dmmf` is gone; the site-settings test lists the columns from `SiteSettingsScalarFieldEnum`.
- Dockerfile: no engine checksum variable, no `.prisma` copy, `prisma.config.ts` copied. **No Docker here: the image build, image size and idle memory were NOT measured.** Build it once on the server and compare with the previous image.
- No `PRISMA_*` engine variables existed in compose or the registry (checked), nothing to remove. `binaryTargets` removed (no native engine).
- Rollback: revert this PR and run `npm ci && npx prisma generate`. No database change.


## Integration check (F9, 17 Dec 2026)
A throw-away local merge (never pushed, never on `main`) of every open pull request, tested together:
- **Backend** (R1, R2, R3, D3, D4, F2, F5, F6, F7, F8 merged): `npm run verify:all` 7/7 steps pass; full suite with the database suites switched on: **332 suites, 3294 tests, 0 skipped, all pass**; migrations from empty plus rollbacks: **103 passed, 0 failed**; Prisma schema valid.
- **Admin** (R1, R2, D3, D4, F4, F6, U3 i18n, U3 jsdom merged): vitest 162 files / 1128 tests pass; Playwright against the mock API **224 passed, 0 failed, 11 skipped** (the skips are the known ones); tsc, eslint (0 errors), build pass.
- **Store** (D3, F4, F6 merged): vitest 785 pass; build and bundle budget pass; mock-API browser tests 9/9 pass.
- Not run (no Docker in the build sandbox): the whole stack in Docker and the guest journey on it (`docs/FINAL_VERIFICATION.md` step 6). The guest journey is covered by the mock-API browser tests of the store, not by a real stack.
- Conflicts found between my own pull requests and fixed in the pull requests: `openapi.json` was not regenerated in R2, D3 and D4 (the O-01 guard test caught it in the merge; now fixed in those three PRs); two documents pointed at a document that lives in the other repository (fixed). Left for merge time, text only: `docs/HANDOVER.md` and `prisma/migrations.sha256` are appended to by several PRs, so GitHub may show a conflict on the second and later ones; keeping both sides is always right (ask for a rebase of that PR).
- All the PRs listed above were merged by the owner on 17 Dec 2026 (backend #55-#64, admin #20-#27, store #22-#24) before this note was written, so the merge order and the HANDOVER/`migrations.sha256` text conflicts no longer matter; the numbers above were measured on the combined result before the merge.
- Still open on GitHub: the three Actions bump PRs (backend #51, admin #19, store #20), the Dependabot minor/patch PR (backend #52) and the Dependabot major PRs for `@nestjs/passport` 12, `otplib` 13, `@nestjs/common` 12 and `eslint` 10: do not merge `@nestjs/passport`, `@nestjs/common` and the store `eslint`; the `otplib` 13 Dependabot PR is replaced by the 2FA PR and should be closed by the manager after that merges (section 6, U3).
