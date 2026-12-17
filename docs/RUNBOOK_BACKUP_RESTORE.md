# Backup and restore runbook

Everything below was run against the local full stack (`docs/RUNBOOK_LOCAL_STACK.md`) with a fake database. Not run against a real
server or a real off-server bucket: those steps are marked **NOT PROVEN**.

## 1. What runs by itself

| What | When | Where | Script |
| --- | --- | --- | --- |
| Dump of the store and n8n databases, checked by `pg_restore --list` | daily 03:30 server time | `backup` container, files in `deploy/backups` | `backup.sh` |
| Retention | each run | local: 14 days; off-server: `rclone delete --min-age 14d` | `backup.sh` |
| Encrypted off-server copy (authenticated AES-256, format `RIVEBK2`, passphrase `BACKUP_PASSPHRASE` 16+ chars) | after each dump | `BACKUP_RCLONE_REMOTE` (any rclone remote) | `backup.sh`, `backup-crypto.sh` |
| Integrity check (age, readable, checksum unchanged, off-server age, optionally opens the newest remote copy) | daily 06:15 | host, systemd timer or cron | `backup-verify.sh` |
| Restore drill (real restore into a scratch database, counts and checksums, scratch dropped) | weekly, Sunday 04:30 | host | `restore-drill.sh` |

A run without an off-server copy ends with exit code 3 ("degraded") and is never reported as success. No passphrase means nothing is uploaded; a
plain dump never leaves the server.

## 2. Install the checks on the server

```bash
# systemd (recommended)
sudo cp /opt/rive/rive-backend/deploy/systemd/rive-*.service /opt/rive/rive-backend/deploy/systemd/rive-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rive-backup-verify.timer rive-restore-drill.timer
systemctl list-timers 'rive-*'
# or cron instead (use ONE): sudo cp deploy/systemd/rive-backup.cron /etc/cron.d/rive-backup
```

Optional off-server check inside `backup-verify.sh`: create `/etc/rive/backup-verify.env` (mode 600) with `RIVE_VERIFY_REMOTE=<rclone remote>` and
`BACKUP_PASSPHRASE=<the passphrase>`. Keep a copy of the passphrase in a password manager that is **not** on this server: without it the copies cannot be opened.

Alerting: a failed check makes the unit fail (`systemctl --failed`). Connect it to your monitoring (the monitoring files of task T10, when merged) or run
`journalctl -u rive-backup-verify -n 20` every morning until then.

## 3. Check by hand

```bash
cd /opt/rive/rive-backend/deploy
bash backup-verify.sh              # HEALTHY or a PROBLEM line
bash restore-drill.sh              # restores the newest dump into a scratch database
bash restore-drill.sh --compare-live    # right after a backup: structure and every row count must be identical to live
BACKUP_PASSPHRASE=... bash restore-drill.sh rive-2026-01-01_0330.dump.enc   # an off-server copy
```

The drill writes `backups/restore-drill-<time>.txt` with counts and checksums only. Example (fake data, local stack): 65 tables, 310 rows, 71 migrations
applied, live comparison `identical`, restore took under one second. Keep the real figure of your own data in the report: RTO is roughly "download + this".

## 4. Restore for real (disaster)

1. Stop writes: `docker compose stop backend store cron n8n` (Caddy can stay and show maintenance).
2. Get the newest good copy. Off-server: `rclone copy <remote>/rive-DATE.dump.enc .` then
   `. ./backup-crypto.sh && BACKUP_PASSPHRASE=... rive_decrypt_backup rive-DATE.dump.enc rive.dump`.
3. Prove it first: `bash restore-drill.sh rive.dump` must say `result=OK`.
4. Replace the data: `docker compose exec -T postgres pg_restore -U rive -d rive --clean --if-exists --exit-on-error --single-transaction < rive.dump`
   (take a safety dump of the broken database first with `pg_dump -Fc`).
5. `docker compose up -d`, then `bash restore-drill.sh --compare-live` is **not** needed; instead open the admin, check the newest order and the product count against the drill report.
6. Write down the time lost: RPO is the age of the dump you used (at most one day plus the retry window).

## 5. What failure looks like (all tested)

| Situation | Result |
| --- | --- |
| Dump file cut short | drill exits 1 with the `pg_restore` reason; verify says PROBLEM |
| Wrong passphrase, or one flipped bit in an encrypted copy | `BACKUP REJECTED: authentication failed`, nothing decrypted, exit 1 |
| A local dump changed after it was first recorded | `checksum mismatch` (`backups/SHA256SUMS`, trust on first use) |
| Last off-server copy older than 50 h | `PROBLEM: last off-server copy is N hours old` |
| Drill aborts halfway | the scratch database is dropped by the exit trap |

## 6. Not proven

- A real bucket and a real `rclone` remote (needs the owner's storage account).
- Timing with the real database size.
- The systemd timers firing on a real host (the units are plain `oneshot` services; syntax is checked by the test suite).
