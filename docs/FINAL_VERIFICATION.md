# Final verification (run this after merging, before launch)

Exact commands, in order. Each one prints PASS/FAIL. Run them from a fresh clone of each repository (`npm ci` first). Needs Node 22+, Docker for step 6.

## 1. Backend (`rive-api`)
```
npm ci
npm run verify:all -- --keep-going     # format, types, lint, build, env drift, doc links, the whole unit suite
npm run test:db                        # the database suites against a throw-away PostgreSQL 16 (about 10 minutes)
npm run test:migrations                # every migration from an empty database + the rollbacks (expect "0 failed")
```
## 2. Admin (`rive-dashboard`)
```
npm ci
npm run verify:all -- --keep-going
npm run test:e2e                       # browser tests against the mock API (needs Chromium; includes axe on every page)
```
## 3. Store (`rive-storefront`)
```
npm ci
npm run verify:all -- --keep-going     # includes the production build and the bundle budget
npm run e2e:mock                       # browser tests against the mock API
```
## 4. Contracts between the three
The backend suite fails if `contracts/` is stale (`published-contracts.spec.ts`), the admin and store suites fail if their copy differs from the backend's manifest. If one fails: in the backend run `npm run export:contracts`, bump the version in `contracts/MANIFEST.json`, copy the files to admin and store in the same change.
## 5. Security checks that must stay green
Included in step 1: route protection (every route classified), admin permission coverage, public-route throttling, audit coverage, env registry drift.
## 6. Whole stack in Docker (needs a Docker server)
```
deploy/local-stack.sh up && deploy/local-stack.sh fixture && deploy/local-stack.sh smoke && deploy/local-stack.sh down
bash deploy/scan-images.sh
```
Then the guest journey by hand on the stack: open the shop, add to cart, check out as a guest with cash on delivery, track the order with its number, and see the order and the notification in the admin.

## Result recorded on 17 Dec 2026 (local, no Docker available in the build sandbox)
A throw-away merge of every open backend pull request was tested; see the "Integration check" section of `docs/HANDOVER.md` for counts. Step 6 was NOT run (no Docker daemon here).

## CI window runbook (written 17 Dec 2026)
GitHub Actions has never run on the phase 7 and 8 code. This is what to do in the short window when the owner opens the repositories. Plain steps, in order. Nothing here needs a secret.

### Before you start
1. Open the three repositories' Actions tab and note which workflows exist. The ones that matter are `Test` (backend), `CI` (admin) and `CI` (store). The scheduled ones (backup, dispatch, reconcile, restore drill, daily report) talk to real services and need secrets: do not run them in this window.
2. Green is not approval: merge nothing without the manager's review. The open Dependabot major PRs (`@nestjs/passport` 12, `@nestjs/common` 12, store `eslint` 10, store `typescript` 7) must stay unmerged whatever CI says.
3. Open the pull requests that are waiting (the 2FA, admin ESLint, CI-fix PRs and the Actions-bump PRs backend #51, admin #19, store #20). Pushing nothing new is fine: opening or re-running them starts the checks.

### What to run
| Repository | Workflow | What it does, in order |
|---|---|---|
| backend | `Test` | `npm ci`, production dependency audit, env drift check, doc links, `prisma generate`, Prettier, `tsc`, ESLint, `prisma migrate deploy` on a PostgreSQL 16 service, the whole Jest suite with database suites ON, SBOM |
| admin | `CI` | `npm ci`, audit, doc links, Prettier, ESLint, `tsc` + build, Vitest, installs Chromium, 235 browser tests against the mock API, SBOM |
| store | `CI` | `npm ci`, audit, Prettier, doc links, ESLint, `tsc`, Vitest, build against a stub API, JavaScript size budget, SBOM |

### What green looks like
- Backend: every step green; the test step ends with 0 failed. On `main` before the open PRs it measured 332 suites / 3,294 tests locally with the database on; with the 2FA PR it is 333 / 3,337 (numbers move with each merge). Database suites are not skipped: the log must not say "skipped" for them.
- Admin: Vitest 162 files / 1128 tests; browser tests 224 passed, 11 skipped (the known skips), 0 failed. One yellow warning "Cross-repository contract NOT verified" is expected until the owner adds the read-only token `RIVE_BACKEND_READ_TOKEN`; it is a warning, not a failure.
- Store: all steps green, the budget step prints its size line.
- Every run uploads an SBOM file; nothing else is written to the repository.

### If a step is red
| Red step | Likely cause | What to do |
|---|---|---|
| Dependency audit (production) | A new advisory on a production package. At the time of writing the backend has 3 "high" entries through Prisma's own `effect` dependency (see HANDOVER, section 6). | Read the advisory. If it is the Prisma `effect` one, use the pinned override in backend PR #67 (or wait for a Prisma release). Never switch the audit off and never add `--force`. |
| `check:env` or `check:docs` | A variable or a link was added without its doc line. | The message names the file and line. Fix the doc; do not edit the checker. |
| Prettier | A file changed without being formatted. | `npx prettier --write <file>`, commit. |
| `tsc` says `src/generated/prisma` is missing | `prisma generate` did not run first. | It is a workflow step before the type check; if it is missing, restore it. The generated client is never committed. |
| Lint | New rule hits. | Fix the code; do not disable a rule. |
| `prisma migrate deploy` | Database service not ready or a migration error. | Re-run once (service start-up). If it fails again the migration text is the cause: stop and report; never edit an old migration. |
| Jest: `openapi.contract` | Routes changed and `openapi.json` is stale. | `npm run export:openapi`, commit `openapi.json`. |
| Jest: published contracts or admin/store contract copy | `contracts/` is stale. | Backend: `npm run export:contracts`, bump the version in `contracts/MANIFEST.json`, copy the files to admin and store in the same change. |
| Jest: the test "ten concurrent identical requests create exactly one order" | Known rare flake after the Prisma 7 move (see HANDOVER, section 7). Not reproduced locally in 20 runs. | Re-run the job once and write down the result. Never loosen or skip the assertion. If it fails twice in a row, stop and report with the log. |
| Admin: one `ProductsPage` unit test | Known timing flake under load. | Re-run once; if it repeats, raise that test's wait, never skip it. |
| Admin browser tests cannot start Chromium | The runner image changed. | The workflow pins `ubuntu-24.04` for this reason; keep it. |
| Store build cannot reach the API | The stub API step failed to start. | Look at the "Start a stub API" step log; the build needs it on port 4599. |
| Any step: "action not found" or a version error | An Actions-bump PR was merged half way, or a pinned action tag does not exist. | Do not guess a version. Open the action's release page and use a tag that exists, or leave the old one. |

### After the window
Close the window (owner switches the repositories back). Record the three run results (pass or fail per step, test counts) in `docs/HANDOVER.md`, section 6, with the date. Then the manager decides on the Actions-bump PRs and old Dependabot PRs.
