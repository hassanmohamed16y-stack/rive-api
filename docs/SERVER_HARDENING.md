# Server hardening (host level)

Script: `deploy/harden-server.sh` (Ubuntu/Debian). It is **idempotent** and a **dry run by default**.

```bash
bash deploy/harden-server.sh                  # prints what it would change; changes nothing
sudo bash deploy/harden-server.sh --apply     # does it
sudo SSH_PORT=22 ADMIN_SSH_ALLOW="203.0.113.7" bash deploy/harden-server.sh --apply   # SSH only from your own address (documentation address shown)
```

| Step | Result | Skipped when |
| --- | --- | --- |
| Packages | `ufw`, `fail2ban`, `unattended-upgrades` | already installed |
| Firewall | deny incoming; allow SSH (rate limited), 80/tcp, 443/tcp+udp | already active with 443 open |
| SSH | drop-in file: no root password login, key login only, 4 tries, no X11/agent forwarding | the drop-in already matches |
| fail2ban | 5 failed SSH logins in 10 minutes = 1 hour ban | already configured |
| Updates | automatic security updates | already on |
| Kernel | syncookies, no redirects, no source routing, rp_filter | the sysctl file exists |
| Docker | log rotation + live-restore in `daemon.json` | `daemon.json` already exists (left untouched, never overwritten) |

**Lock-out guard:** if no `authorized_keys` file exists for any user, the script warns and does NOT turn off SSH password login. Open a second SSH
session and test it before closing the first one.

**Docker and ufw:** Docker publishes ports around ufw. Only Caddy may publish ports in `docker-compose.yml` (80 and 443); the
test suite (`compose-files-valid.spec.ts`) keeps every other service off the host network.

## Proof

- Dry run on a clean Ubuntu 24.04 container: lists all 7 steps, changes nothing.
- Apply twice with the system commands stubbed (package installs are not reachable from the test sandbox): first run applies 6 steps, second run prints `[ok]` for all 7.
- A host with no key installed: the warning appears and `PasswordAuthentication` is not written.
- **NOT PROVEN:** a real server (real `ufw`, `sshd`, `fail2ban` behaviour). Run the dry run first on the real host and read it.
