#!/usr/bin/env bash
# F-07: runs prisma/preflight/migration-state.readonly.sql in a READ-ONLY session. Needs separate owner approval before it is pointed at a real database.
#
# Where the connection comes from (never from a file, never from an argument, never printed):
#   * the environment variable F07_REPORT_CONNECTION (a postgresql:// URL), or
#   * the standard libpq variables (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE, PGSSLMODE) / PGSERVICE already set in the approved shell.
# A URL is split HERE into libpq environment variables, so `psql` is started WITHOUT any connection argument: the host, user and password never
# appear in the process list (`ps`) of this machine, in a log, or in this script's output. The URL variable is removed from the environment
# before psql runs.
#
# Before the report it prints only: the database NAME, the server version, a short fingerprint of the host, and whether the session is read-only,
# so the owner can confirm "this is the right database" without the connection details ever appearing anywhere.
#
# WHICH database is the production one is NOT decided here (the repository documents Neon in one place and Vercel/Prisma Postgres in
# another: docs/MIGRATION_F07_DECISION.md, "Which database"). The owner must state it explicitly first.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PSQL="${PSQL:-psql}"
NODE="${NODE:-node}"

if [[ -n "${F07_REPORT_CONNECTION:-}" ]]; then
  # The URL goes to node through the environment (not argv); node answers NAME=value lines for libpq. Anything unknown is refused.
  if ! PAIRS="$("$NODE" -e '
    const u = new URL(process.env.F07_REPORT_CONNECTION);
    if (!/^postgres(ql)?:$/.test(u.protocol)) { console.error("F07_REPORT_CONNECTION must be a postgresql:// URL"); process.exit(2); }
    const out = {};
    if (u.hostname) out.PGHOST = decodeURIComponent(u.hostname);
    if (u.port) out.PGPORT = u.port;
    if (u.username) out.PGUSER = decodeURIComponent(u.username);
    if (u.password) out.PGPASSWORD = decodeURIComponent(u.password);
    const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
    if (db) out.PGDATABASE = db;
    const map = { host: "PGHOST", port: "PGPORT", user: "PGUSER", dbname: "PGDATABASE", sslmode: "PGSSLMODE", sslrootcert: "PGSSLROOTCERT", channel_binding: "PGCHANNELBINDING" };
    for (const [k, v] of u.searchParams) {
      if (!map[k]) { console.error("unsupported connection parameter: " + k + " (value not shown)"); process.exit(2); }
      out[map[k]] = v;
    }
    for (const [k, v] of Object.entries(out)) { if (/[\r\n\0]/.test(v)) { console.error("a connection value contains a line break (value not shown)"); process.exit(2); } }
    process.stdout.write(Object.entries(out).map(([k, v]) => k + "=" + v + "\n").join(""));
  ')"; then
    echo "F07_REPORT_CONNECTION could not be used (details hidden). Use the libpq PG* variables instead." >&2
    exit 2
  fi
  while IFS= read -r kv; do [[ -n "$kv" ]] && export "$kv"; done <<< "$PAIRS"
  unset PAIRS F07_REPORT_CONNECTION
fi
if [[ -z "${PGHOST:-}${PGSERVICE:-}${PGHOSTADDR:-}" && ! -d "${PGHOST:-/nonexistent}" ]]; then
  echo "no connection given: set F07_REPORT_CONNECTION (a URL for a READ-ONLY role) or the libpq PG* variables / PGSERVICE in the approved shell first" >&2
  exit 2
fi

# default_transaction_read_only makes every statement fail if it writes, even if the file were edited by mistake.
export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=30000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=30000 ${PGOPTIONS:-}"
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"
HOST_FP="$(printf '%s' "${PGHOST:-${PGSERVICE:-}}" | sha256sum | cut -c1-8)"
echo "== target check (no connection details are printed) =="
echo "host fingerprint (sha256 prefix of the host name): $HOST_FP   <- compare with: printf '%s' '<expected host>' | sha256sum | cut -c1-8"
# connection errors name the host: hide them, say only that it failed
if ! "$PSQL" -X -q -At -F ' | ' -c "SELECT 'database', current_database() UNION ALL SELECT 'server', split_part(version(), ' on ', 1) UNION ALL SELECT 'session read-only', current_setting('transaction_read_only') UNION ALL SELECT 'checked at (UTC)', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')" 2>/dev/null; then
  echo "could not connect or query (details hidden so no host or user is printed); check the connection in the approved shell" >&2
  exit 3
fi
echo "== report =="
exec "$PSQL" -X -v ON_ERROR_STOP=1 -f "$ROOT/prisma/preflight/migration-state.readonly.sql"
