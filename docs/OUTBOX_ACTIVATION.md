# WhatsApp outbox dispatch: how to switch it on later (NOT activated; nothing here was executed)

State today: the outbox table, worker, admin API and admin page exist. Rows are created when a verified-late payment is repaired; they are sent when something calls `POST /api/v1/internal/notifications/dispatch` (the reconciliation job also triggers a dispatch). No schedule is active.
Two scheduling options are prepared:
1. **VPS cron (recommended)**: the `*/15` line in `deploy/docker-compose.lite.yml` (cron service). Becomes active only when that compose file is deployed and the cron container recreated.
2. **GitHub Actions**: `.github/workflows/dispatch-notifications.yml`, manual (`workflow_dispatch`) only; to schedule add a `schedule:` trigger. It can only work if the backend's internal route is reachable from GitHub, which the current Caddy deliberately blocks (404), so it is for manual runs / another environment.

## Before the first run
* Names (values never in chat/logs): `INTERNAL_CRON_SECRET` (already used by the other internal jobs), `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and for messages outside the 24 h window `WHATSAPP_TEMPLATE_PAYMENT_VERIFIED` + `WHATSAPP_TEMPLATE_LANGUAGE`. **Without an approved template** a late message ends as `FAILED: TEMPLATE_NOT_CONFIGURED` (visible in the admin page, retryable); it is never sent as free text outside the window and never shown as sent.
* Authentication: header `x-internal-cron-secret`, constant-time compare; missing secret config answers 403, wrong secret 401.
* Overlap: safe. Rows are claimed with `FOR UPDATE SKIP LOCKED` and a 60 s lease; a second runner gets other rows or none; a crashed runner's row becomes UNKNOWN (not re-sent) for a person to resolve. The cron line has `--max-time 90`; the workflow has a concurrency group.
## First run
1. Deploy the compose file (owner), `docker compose up -d --force-recreate cron`.
2. Open the admin page `/dashboard/notification-outbox` (summary must show 0 UNKNOWN).
3. Trigger one dispatch by hand from the server: the `curl` in the cron line. The answer holds counts only (claimed/sent/retried/failed/unknown).
4. Watch FAILED/UNKNOWN in the admin page for a day.
## Stop it
Remove the cron line and recreate the cron container (or disable the workflow). Queued rows simply wait; nothing is lost.
