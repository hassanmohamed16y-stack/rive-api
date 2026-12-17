# Monitoring and alerts (T10): files only, nothing is turned on

What exists: a host watchdog, `deploy/monitoring/host-watch.sh`, and example systemd files. **Nothing in this repository installs, enables or schedules them.** The shop-level watchers (site health, backups, security) are the n8n workflows P4-07, P4-08, P4-09; the watchdog covers what n8n cannot see from inside its container.

| Check | WARN | CRIT | Setting |
|---|---|---|---|
| Disk used | 80 % | 90 % | `WATCH_DISK_WARN`, `WATCH_DISK_CRIT`, `WATCH_DISK_PATH` |
| Memory used (cache excluded) | 85 % | 95 % | `WATCH_MEM_WARN`, `WATCH_MEM_CRIT` |
| Containers running | - | any listed name missing | `WATCH_CONTAINERS` |
| Newest backup file age | 30 h | 54 h or none | `WATCH_BACKUP_*` |
| TLS certificate days left | 14 | 5 | `WATCH_TLS_HOST`, `WATCH_TLS_*_DAYS` |
| Public health URL | - | not HTTP 200 | `WATCH_HEALTH_URL` |

Output is one line per check (`OK|WARN|CRIT name detail`); the exit code is 0, 1 or 2 for the worst one. With `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` set it sends a message **only when a check changes state** (and again when it recovers), never every run.

## Turning it on (owner, on the server)
1. Copy `deploy/monitoring/host-watch.env.example` to `/etc/rive/host-watch.env`, `chmod 600`, fill `WATCH_TLS_HOST`, `WATCH_HEALTH_URL`, and the Telegram pair if wanted (a second bot is better than the shop's bot).
2. Run once by hand: `set -a; . /etc/rive/host-watch.env; set +a; sh /opt/rive/rive-backend/deploy/monitoring/host-watch.sh`. Read every line.
3. Copy the two files in `deploy/monitoring/systemd/` to `/etc/systemd/system/`, then `systemctl daemon-reload && systemctl enable --now rive-host-watch.timer`.
4. To stop: `systemctl disable --now rive-host-watch.timer`.

Not covered here (needs a real server or a provider account): an external uptime monitor that checks the site from outside, error tracking dashboards (Sentry is wired in the backend through `SENTRY_DSN`), and log shipping.

Tests: `src/security/host-watch.spec.ts` (HW-1..8) run the script against stub `df`, `free`, `docker`, `curl`, `openssl`; nothing real is touched and nothing is sent.
