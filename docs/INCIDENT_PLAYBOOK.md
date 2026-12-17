# Incident playbook

For the person on duty. Each section: **recognise, contain, fix, afterwards**. Commands assume the single-server install (`docs/DEPLOY_STAGING.md`) and are run
from `/opt/rive/rive-backend/deploy`. Nothing here has been run against a real server; the pieces that exist in code were run on the local stack (see
`docs/RUNBOOK_LOCAL_STACK.md`). Write down the time you started and every step you take: you will need it for the report and, for personal data, for the legal duty to notify.

## 0. First five minutes, always
1. Say out loud what is wrong in one sentence. Is money, customer data, or the whole site involved?
2. Look: `docker compose ps` (all `healthy`?), `curl -fsS https://api.<domain>/api/v1/health/live`, `docker compose logs --tail=100 backend caddy`.
3. If customers are being hurt right now, **close the shop first** (section 1), investigate second.
4. Keep the evidence: `docker compose logs --since 6h > /root/incident-$(date +%F-%H%M).log` before you restart anything.

## 1. Close the shop (maintenance mode)
Admin > Settings > maintenance mode ON. The public API answers 503 and the store shows the maintenance page; the admin keeps working.
No admin session? API: `PATCH /api/v1/settings/site` with `{"isMaintenanceMode": true}` using an admin session. Nothing else is switched off by this: webhooks and n8n keep running.

## 2. The site is down
| Symptom | Check | Action |
| --- | --- | --- |
| Nothing answers | `docker compose ps`; `systemctl status docker` | `docker compose up -d`; if the host is dead, restore from section 8 on a new server |
| Caddy up, API 502 | `docker compose logs backend` | usually a failed migration or database not ready: `docker compose restart backend` after fixing; do not delete volumes |
| Store 500s, API fine | `docker compose logs store` | `docker compose restart store`; the store caches pages, so it recovers by itself when the API is back |
| Disk full | `df -h`; `docker system df` | delete old logs and `deploy/backups` copies that are already off the server; never delete `pgdata` |
| Very slow | `docker stats --no-stream` | a container at its memory limit is restarted by Docker; raise the limit in `docker-compose.yml` only after you know why |

## 3. Suspected account takeover (admin or customer)
1. Contain: reset the password and end sessions: `npm run reset-admin -- <email>` (needs `ADMIN_INITIAL_PASSWORD` in the environment, never on the command line) and `npm run disable-2fa -- <email>` only if the owner lost the device.
2. Admin > Audit log: read everything that account did since the first suspicious login. Orders changed, prices changed, users created, settings changed.
3. Look for new admin users and new API tokens. Remove what you did not create.
4. Rotate: section 6. Turn on 2FA for every staff account (Admin > Settings > enforce 2FA).
5. Customers affected: tell them (section 9).

## 4. Customer data may have leaked
1. Contain: section 1, then stop the leak (rotate the key, close the hole, remove the exposed file).
2. Scope: which table, which fields, how many people, which period. The audit log, the Caddy access log and `docker compose logs` are your evidence.
3. Decide with the owner and a lawyer whether notification is required and how fast. Egypt's data protection law (151/2020) has notification duties: **the exact deadline and the authority to notify are for the lawyer to confirm, not this document.**
4. Prepare: what happened, what data, what you did, what customers should do (change the password, watch for phishing), a contact address.
5. Afterwards: section 10.

## 5. Payment problems (card gate stays closed until the owner opens it)
- Cash on delivery and bank transfer orders are unaffected by the card gate; do not open the card gate to "test" in production.
- Suspected fake payment confirmation: the signed callback is verified server-side; a callback that fails verification is logged and ignored. Check `AuditLog` and the order's payment status; refuse to ship until the money is visible in the provider's own dashboard.
- Double charge or refund request: handle in the provider's dashboard, then record it on the order.

## 6. A secret was exposed (key in a chat, a screenshot, a public repo)
Treat it as stolen. Rotate immediately, in this order, then restart: `JWT_SECRET` (logs everyone out), `INTERNAL_CRON_SECRET`, `AGENT_N8N_TOKEN` + `AGENT_SERVICE_TOKENS` (same value), `RIVE_AGENT_WEBHOOK_SECRET`, `N8N_ENCRYPTION_KEY` (**read the warning below**), `POSTGRES_PASSWORD` (also `N8N_DB_PASSWORD`), provider keys (Paymob, Cloudinary, Resend, Telegram, Meta, Bosta) in the provider's own console.
- `N8N_ENCRYPTION_KEY` encrypts the credentials stored in n8n. Changing it without re-entering them breaks every workflow credential: export, change, import.
- `TWO_FACTOR_ENCRYPTION_KEY` encrypts staff 2FA secrets: changing it locks every 2FA user out, so rotate only with a plan (recovery codes ready).
- If it was in git: the old value stays in history forever. Rotation is the fix; rewriting history is not.
- Run `gitleaks` on the repo afterwards (CI does it on every push).

## 7. Bad deploy
`docs/OPERATIONS_RUNBOOK.md` section 3 (rollback). Short form: check out the previous tag in the three repos, `bash deploy/update.sh`. Migrations only go forward: if one must be undone, restore the database (section 8) after closing the shop.

## 8. Restore the database
`docs/RUNBOOK_BACKUP_RESTORE.md` section 4. Always prove the file first with `bash deploy/restore-drill.sh <file>`.

## 9. Telling people
- Customers: short, calm, specific, in Arabic, from the shop's own address. What happened, what it means for them, what you did, what they should do.
- Never put the cause in public if it is still open (a vulnerability that is not fixed yet).
- Keep one person writing messages and one person fixing.

## 10. Afterwards (within a week)
- Timeline with times, what was seen, what was done, what worked.
- Root cause and the fix that removes the cause, not only the symptom. Add a test for it.
- What would have caught it earlier (a monitor, an alert, a limit).
- Update this playbook where it was wrong.

## Not proven
Every real-server step here. The timings. The legal duties in section 4 (lawyer).
