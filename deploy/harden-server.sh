#!/usr/bin/env bash
# RIVÉ server hardening (Ubuntu/Debian). Safe to run again: every step checks the current state first.
#
#   bash deploy/harden-server.sh             # DRY RUN (default): prints what it WOULD change, changes nothing
#   bash deploy/harden-server.sh --apply     # does it
#   SSH_PORT=22 ADMIN_SSH_ALLOW="203.0.113.7" bash deploy/harden-server.sh --apply
#
# Steps: firewall (22/80/443 only), SSH (keys only, no root password login), fail2ban, automatic security updates,
# kernel network settings, Docker log limits. It never touches the database, the app or the .env file.
# Docker publishes ports around ufw, so only Caddy publishes ports in docker-compose.yml (80/443); nothing else may.
set -euo pipefail

MODE=dry
[ "${1:-}" = "--apply" ] && MODE=apply
SSH_PORT="${SSH_PORT:-22}"
ADMIN_SSH_ALLOW="${ADMIN_SSH_ALLOW:-}" # optional: space separated IPs/CIDRs allowed to reach SSH; empty = anyone (key only)

say() { printf '%s\n' "$*"; }
act() { # act "description" command...
  local d="$1"; shift
  if [ "$MODE" = dry ]; then say "[dry-run] would: $d"; else say "[apply] $d"; "$@"; fi
}
have() { command -v "$1" >/dev/null 2>&1; }

if [ "$MODE" = apply ] && [ "$(id -u)" -ne 0 ]; then say "Run with sudo for --apply."; exit 1; fi
say "Mode: $MODE (SSH port $SSH_PORT)"

# 0. Lock-out guard: refuse to turn off password login when no key is installed for any user.
keys=0
for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
  [ -s "$f" ] && keys=$((keys + 1))
done
if [ "$keys" -eq 0 ]; then
  say "WARNING: no authorized_keys file found. SSH password login will NOT be turned off (you would lock yourself out)."
fi

# 1. Packages
pkgs=""
for p in ufw fail2ban unattended-upgrades; do dpkg -s "$p" >/dev/null 2>&1 || pkgs="$pkgs $p"; done
if [ -n "$pkgs" ]; then act "install:$pkgs" sh -c "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq$pkgs"; else say "[ok] packages present"; fi

# 2. Firewall
fw() {
  ufw --force reset >/dev/null
  ufw default deny incoming
  ufw default allow outgoing
  if [ -n "$ADMIN_SSH_ALLOW" ]; then for ip in $ADMIN_SSH_ALLOW; do ufw allow from "$ip" to any port "$SSH_PORT" proto tcp; done; else ufw limit "$SSH_PORT"/tcp; fi
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw allow 443/udp
  ufw --force enable
}
if have ufw && grep -q "Status: active" <<<"$(ufw status 2>/dev/null)" && grep -q "443/tcp" <<<"$(ufw status)" && [ -z "$ADMIN_SSH_ALLOW" ]; then
  say "[ok] firewall already active with 443 open"
else
  act "firewall: deny incoming; allow ${SSH_PORT}/tcp (rate limited${ADMIN_SSH_ALLOW:+, only from $ADMIN_SSH_ALLOW}), 80/tcp, 443/tcp+udp" fw
fi

# 3. SSH (drop-in file, so the main config stays untouched)
SSHD_DROPIN=/etc/ssh/sshd_config.d/99-rive-hardening.conf
sshd_conf() {
  {
    echo "# Managed by deploy/harden-server.sh"
    echo "Port $SSH_PORT"
    echo "PermitRootLogin prohibit-password"
    [ "$keys" -gt 0 ] && echo "PasswordAuthentication no" && echo "KbdInteractiveAuthentication no"
    echo "MaxAuthTries 4"
    echo "LoginGraceTime 30"
    echo "X11Forwarding no"
    echo "AllowAgentForwarding no"
  } > "$SSHD_DROPIN"
  sshd -t && systemctl reload ssh 2>/dev/null || systemctl reload sshd
}
if [ -f "$SSHD_DROPIN" ] && grep -q "^Port $SSH_PORT\$" "$SSHD_DROPIN" && { [ "$keys" -eq 0 ] || grep -q '^PasswordAuthentication no' "$SSHD_DROPIN"; }; then
  say "[ok] ssh drop-in in place"
else
  act "ssh: key login only, no root password login, MaxAuthTries 4 ($SSHD_DROPIN)" sshd_conf
fi

# 4. fail2ban
F2B=/etc/fail2ban/jail.d/rive.local
f2b() {
  printf '[DEFAULT]\nbantime = 1h\nfindtime = 10m\nmaxretry = 5\n\n[sshd]\nenabled = true\nport = %s\n' "$SSH_PORT" > "$F2B"
  systemctl enable --now fail2ban && systemctl restart fail2ban
}
if [ -f "$F2B" ] && grep -q "port = $SSH_PORT" "$F2B"; then say "[ok] fail2ban configured"; else act "fail2ban: ban an address for 1h after 5 failed SSH logins" f2b; fi

# 5. Automatic security updates
AU=/etc/apt/apt.conf.d/20auto-upgrades
au() { printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > "$AU"; }
if [ -f "$AU" ] && grep -q 'Unattended-Upgrade "1"' "$AU"; then say "[ok] automatic security updates on"; else act "turn on unattended security updates" au; fi

# 6. Kernel network settings
SYSCTL=/etc/sysctl.d/99-rive.conf
sc() {
  printf 'net.ipv4.conf.all.rp_filter=1\nnet.ipv4.conf.default.rp_filter=1\nnet.ipv4.tcp_syncookies=1\nnet.ipv4.conf.all.accept_redirects=0\nnet.ipv4.conf.all.send_redirects=0\nnet.ipv4.conf.all.accept_source_route=0\nnet.ipv4.icmp_echo_ignore_broadcasts=1\n' > "$SYSCTL"
  sysctl --system >/dev/null
}
if [ -f "$SYSCTL" ]; then say "[ok] sysctl file present"; else act "kernel: syncookies, no redirects, no source routing, rp_filter" sc; fi

# 7. Docker daemon log limits (container logs are also limited per service in the compose file)
DJ=/etc/docker/daemon.json
dj() {
  mkdir -p /etc/docker
  [ -f "$DJ" ] && [ -s "$DJ" ] && { say "  $DJ exists: not overwritten. Add log-opts max-size/max-file by hand."; return 0; }
  printf '{\n  "log-driver": "json-file",\n  "log-opts": { "max-size": "10m", "max-file": "5" },\n  "live-restore": true\n}\n' > "$DJ"
  systemctl restart docker
}
if [ -s "$DJ" ]; then say "[ok] $DJ exists (left as is)"; else act "docker: default log rotation and live-restore" dj; fi

# 8. Report (read only, always)
say ""; say "Checks (read only):"
if have ss; then
  say "  public listeners (should be: ssh, 80, 443):"
  ss -H -tlnp 2>/dev/null | awk '{print "   ", $4}' | sort -u | grep -vE '^\s+(127\.|\[::1\])' || true
fi
say "Done ($MODE)."
