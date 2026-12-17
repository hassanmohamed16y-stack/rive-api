# Launch plan

Stages, with the condition to enter each one. A stage is not skipped because the calendar says so. Items marked **OWNER** need a decision or account only the owner has;
**SERVER** needs a real server; everything else the engineering side can show with evidence (PRs, test output).

## Stage 0: now (private repos, local proof)
Done by the assistant, with evidence in each PR: the full stack runs from zero (`docs/RUNBOOK_LOCAL_STACK.md`), deployment package hardened (`docs/DEPLOY_STAGING.md`),
backup + restore drill (`docs/RUNBOOK_BACKUP_RESTORE.md`), load baseline (`docs/CAPACITY_BASELINE.md`), incident playbook (`docs/INCIDENT_PLAYBOOK.md`).
**Exit:** every Phase 6A PR reviewed; the owner decides which to merge. GitHub CI is waiting on the billing problem (or a short public window): re-run CI on the PRs listed in the final report.

## Stage 1: staging server
**Enter:** a VPS (2 vCPU / 4 GB), a staging domain, a Cloudflare account **(OWNER, SERVER)**.
1. `docs/SERVER_HARDENING.md` dry run, read it, apply.
2. `docs/DEPLOY_STAGING.md` install; every checklist line ticked.
3. Real third-party **sandbox** keys only (Paymob sandbox, Cloudinary, Resend, Telegram test bot) **(OWNER)**: new keys, never the old ones.
4. Run `deploy/restore-drill.sh --compare-live` and `deploy/backup-verify.sh` on the server; keep the reports.
5. Re-run the load baseline on the real hardware and replace the numbers in `docs/CAPACITY_BASELINE.md`.
6. Run the end-to-end tests against staging (`docs/RUNBOOK_LOCAL_STACK.md`, the E2E_TARGET_ENV line) and the black-box checks from the final report.
**Exit:** all of the above green, staging stable for 7 days, no open high finding.

## Stage 2: business content (**OWNER**)
Categories, products with real photos and prices, shipping zones and fees, return period and who pays return shipping, the legal pages approved by a lawyer (privacy, terms, returns),
payment methods offered, customer-service hours. The shop starts in maintenance mode: it stays closed until this stage is done. No demo data is ever loaded into production.

## Stage 3: soft launch
**Enter:** stages 1 and 2 done; monitoring alerts reach a person; the incident playbook has a named owner and a phone number.
- Open to friends and family or a small paid test (cash on delivery and bank transfer first). Place real orders end to end: order, confirmation message, shipping, delivery, a return.
- Card payments stay **closed** until the owner opens the gate after the provider's live-mode checks and the 13 deferred payment findings are settled against the real provider (`docs/PAYMOB_ORDER_ASSOCIATION.md`). Never test live cards on production.
- Launch as **guest-only**: customer sign-up stays closed (`CUSTOMER_REGISTRATION_ENABLED` unset: `POST /auth/register` answers 403 `REGISTRATION_CLOSED`); the store has no account screens yet. Open it only together with a customer account page **(OWNER decision)**.
- Set `GUEST_SESSION_SECRET` (32+ random characters, server side only, `deploy/.env`) before opening to people, so the guest session id is signed (documented in the store repo, GUEST_ACCESS doc). Rotating it ends current guest sessions (carts), so do it in a quiet hour.
- Watch the 429 rate, 5xx rate, order failures, backup status daily.
**Exit:** 14 days, no sev-1/2 incidents, restore drill passed in that window, owner sign-off.

## Stage 4: public launch
- Turn off maintenance mode on the chosen morning, not at night, not on a Friday.
- A person on duty for the first 72 hours; the playbook open; backups verified the day before.
- Marketing consent behaviour checked in the browser (`docs/PRIVACY_AND_RETENTION.md` section 3) before any ad is turned on.

## Rollback of the launch
Close the shop (maintenance mode). That is one switch and loses nothing. Everything else is in `docs/INCIDENT_PLAYBOOK.md`.

## Never merged before launch
Major upgrades (Prisma, NestJS, TypeScript majors) live in their own "UPGRADE-CANDIDATE" PRs and are not merged before launch; they are re-evaluated after stage 4 stabilises.

## Blocked on the owner (cannot be done by engineering alone)
Server and domain; real sandbox then live keys; legal text; commercial decisions (return period, shipping payer, payment methods); who is on duty; the Cloudflare account.

## Anti-fraud flag (T11, off by default)
`FRAUD_RULES_MODE=flag` (default `off`) adds an internal note to a new order when its score reaches `FRAUD_MIN_SCORE` (default 50): blocked phone +100, 4+ other orders from the phone in 24 h +40, 2+ cancelled/expired in 30 days +30, cash-on-delivery total at or above `FRAUD_HIGH_COD_EGP` (default 5000) from a phone with no delivered order +30, a name with no letters or one character repeated 5+ times +20. It never blocks, cancels or delays an order and it adds no database column. Turning it on is the owner's decision; read the notes for a week before trusting the weights. Code: `src/orders/fraud-rules.ts`, tests `fraud-rules.spec.ts` (FR-1..10).
