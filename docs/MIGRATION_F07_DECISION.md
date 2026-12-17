# F-07: what to do about `20261111000000_return_inspection_refund_link` (decision plan, nothing executed)

**Facts from the local repository only** (no database was contacted):

| | sha256 | where |
|---|---|---|
| ORIGINAL (commit `1cd4910`, 2026-11-14) | `fb91ddd80847e0eda23cc750cb4513b6b558b3090a0bbaee250b161c3cc76d6c` | `main`, `integration/unified-remediation`, `qa/phase-2`; kept byte for byte in `docs/migration-originals/` |
| AMENDED (commit `19015c3`, 2026-11-15) | `4954c13af6d26c7efcb75118a853b672ed9651be294b824f653a08af86676de9` | `remediation/full-backend` only |

The only difference: a comment block, and `NOT VALID` on `ReturnRequest_status_check` (`src/security/migration-integrity.spec.ts` proves it).
Prisma stores the sha256 of a migration file per database. `prisma migrate deploy` (what `entrypoint.sh` runs at every start) does **not**
re-run an applied migration whose file later changed; `migrate status` / `migrate dev` report it as modified. So an amended file must never
be treated as "applied" on a database that applied the original.

**Do not** edit this file again, add a replacement migration, run `migrate resolve`, or touch `_prisma_migrations` until the state of the
target database is known. To learn it (needs the owner's separate approval, read only):
`psql "<target>" -X -f prisma/preflight/migration-state.readonly.sql`, plus the SHA of the deployed backend build.

## Decision table

| What the report shows | Meaning | Action (each needs approval) |
|---|---|---|
| Row for the migration with `finished_at` set and `checksum` starting `fb91ddd8` | The ORIGINAL was applied successfully (so every existing row passed its CHECK: the data is clean). | **Restore the original file byte for byte** from `docs/migration-originals/` into the migration folder before deploying (`sha256sum` must print `fb91ddd8…`). Nothing else: no new migration is needed for this one; the constraint stays VALID. |
| Row with `finished_at` set and checksum `4954c13a…` | Impossible unless the amended file was deployed already. | Stop and ask. |
| Row with `finished_at` NULL and `rolled_back_at` NULL (failed) | The original failed midway, almost certainly on legacy data (`ReturnRequest_status_check`). The statements are not transactional in Prisma's runner, so some objects may exist. | Inspect section 6 of the report to see which objects exist. Options: (1) `prisma migrate resolve --rolled-back <name>` **after** running the matching part of `prisma/rollback/<name>.down.sql` so nothing half-applied remains, then deploy the AMENDED file (safe: `NOT VALID`); (2) fix the offending rows first (section 5 of the report) and re-run the original. Both change a persistent database: owner decision. |
| No row, and the objects in section 6 are absent | Never applied there. | The amended file may be used there. Keep the manifest line as is. |
| No row, but the objects exist | Applied by hand or by `db push`. | Stop and ask: the migration history and the schema disagree. |
| Different environments disagree | Some applied the original, some the amended. | Treat each database by its own row; make the repository match the **oldest** applied one (original), and use the amended text only through a new forward-only migration that adds `NOT VALID` semantics if any database must become tolerant. |

## When the amended file may be kept
Only when the target (and every staging / restore-drill database that is ever migrated from this repository and kept) has **no** row for this
migration. Evidence: the report's section 1 empty for that name on every such database, and the deploy history showing no build at or after
`1cd4910` reached them. Absence of evidence is not evidence: if unsure, restore the original.

## After the decision
* `prisma/migrations.sha256` pins the file that is in the repository; update that line only together with the decision above.
* Rollback source of truth: `prisma/rollback/*.down.sql` (the copy inside the migration folder is checked to say the same). Rollbacks lose data: see `prisma/rollback/README.md`.

## How to run the report later (needs the owner's separate, explicit approval; nothing here was run against a persistent database)

1. **Which database: NOT DECIDED, the owner must state it in writing first.** The repository contradicts itself about the production database, and this was not resolved by guessing:
   * `deploy/README.md`, `deploy/setup-lite.sh`, `deploy/docker-compose.lite.yml`, `.github/workflows/backup-database.yml` and `docs/frontend-integration.md` say the database is **Neon** (VPS backend, store/admin on Vercel).
   * `.github/workflows/migrate-production.yml` still says it applies migrations to "the current (Vercel) production database", with the secret `PRODUCTION_DATABASE_URL` described as "the direct Prisma Postgres URL"; `deploy/README.md` mentions importing data "from Prisma Postgres".
   * `backup-database.yml` describes the SAME secret name `PRODUCTION_DATABASE_URL` as "direct (non-pooled) Neon URL".
   So the secret `PRODUCTION_DATABASE_URL` may point to Prisma Postgres or to Neon, and the VPS `DATABASE_URL` may point to either. Before F-07 is run the owner confirms explicitly: provider, project/branch name, which URL the running production backend really uses, and whether the old Vercel/Prisma Postgres database is still live (it must not be mistaken for production, and it may hold a different migration state). Do not use a staging or a dev branch for this decision. Until then do not run `migrate-production.yml` either.
2. **Credentials:** use a read-only database role if one exists, otherwise the application role is acceptable because the runner forces a read-only session. In an approved, single-user shell set either `F07_REPORT_CONNECTION` (a `postgresql://` URL) or the standard libpq variables (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE`, or `PGSERVICE`). The runner splits a URL into libpq variables itself and starts `psql` with no connection argument, so nothing appears in the process list, in logs or in its output; the URL variable is removed before `psql` runs. Never paste the value into chat, a file or a commit. (Local proof: `scripts/test-migrations-local.sh`, section "F-07 runner".)
3. **Command:** `bash scripts/run-f07-report.sh > f07-report.txt` (forces `default_transaction_read_only=on`, a 30 s statement timeout, a 10 s connect timeout; a failed connection prints neither host nor user).
4. **Is it the right database?** the runner first prints the database name, the server version, whether the session is read-only, and `sha256(host)[:8]`. Compare that fingerprint with `printf '%s' '<the production host name>' | sha256sum | cut -c1-8` computed by the owner, and the name with the expected one.
5. **Also needed to interpret the result:** the commit SHA of the backend build that is deployed (deployment log), and whether any manual `prisma migrate resolve` / `db push` was ever run there (owner's knowledge).
6. **Expected result:** one of the rows of the decision table above. Section 1 gives the checksum (`fb91ddd8…` original), sections 5 and 6 tell whether the data and the objects are consistent. Do not decide from one section alone.
7. **What blocks what:** until the report is read, F-07 blocks any push to a branch that deploys, any deployment (the container entrypoint runs `prisma migrate deploy`), and production. It does not block opening a merge review.
