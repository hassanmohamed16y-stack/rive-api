# Database wipe policy (RIV-REV-020)

The GitHub workflow `.github/workflows/wipe-database.yml` is **disabled and cannot wipe anything**: its job has `if: false`, the
`DROP SCHEMA` step was deleted from the file, and `src/security/wipe-workflow-disabled.spec.ts` fails if a destructive statement
or an enabled job is added back.

## Why it was not safe
- The only gate was a typed word (`WIPE-ALL`) in a manually started workflow, with production secrets in the job environment.
- The "verified backup" check was `pg_restore --list` plus `grep` for the `User` table: that proves a table of contents exists,
  not that the data restores.
- The dump was encrypted with `openssl enc -aes-256-cbc` (no authentication, see RIV-REV-019).
- Nothing limited which branch or who could run it.

## What must exist before a wipe step may be added again (all of it, reviewed as code)
1. A **protected GitHub Environment** (e.g. `production-destructive`) with **required reviewers** (human approval by the owner and one
   other person) and a wait timer. Production secrets are stored on that Environment only, never as repository secrets.
2. A restriction to the default branch / a signed release ref; the job refuses to run from any other ref
   (`if: github.ref == 'refs/heads/main'` in addition to the environment rule).
3. A **full restore drill of the same backup file**, in a temporary database created for the run, followed by data checks
   (row counts of the key tables against the live database; the newest order and user exist). `pg_restore --list` alone is not accepted.
4. The backup must use the authenticated format of RIV-REV-019 and its integrity must be verified before anything is dropped.
5. A **separate, explicit, written approval from the project owner** for each wipe (who, when, which database). Approval for another
   task never counts.
6. The wipe itself must not use `DROP SCHEMA ... CASCADE` against a connection string taken from a shared secret without printing
   the target host name (host only, never credentials) in the run log for the approvers.

## Not changed
`deploy/wipe-database.sh` (run by the owner on the VPS, interactive typed confirmation, takes a backup first) is untouched. It is a
local owner tool, not a workflow reachable from GitHub. It still relies on the weaker backup verification above and should adopt items
3 and 4 before its next use. No wipe was run and no database was contacted for this change.
