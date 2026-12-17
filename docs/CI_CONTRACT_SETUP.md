# F-11: making the cross-repository contract check mandatory in CI (owner action; nothing here was changed on GitHub)

## What CI does today
`rive-dashboard` and `rive-storefront` workflows check out `rive-api`'s `contracts/` folder **only if** the repository secret `RIVE_BACKEND_READ_TOKEN` exists.
* Token present: strict comparison (copy == Backend artifact, same version and sha256, semantics tests). A stale or mismatching copy FAILS the job.
* Token absent: the job still passes, prints a `::warning::` ("cross-repository contract NOT verified") and enforces only the local manifest hash. So today **F-11 is not enforced in CI**.
Locally the strict mode was proven (mutation runs): current Backend passes; a Backend ahead of the copy, a Backend folder without a manifest, and a wrong `RIVE_BACKEND_DIR` all FAIL; the escape hatch `ALLOW_MISSING_BACKEND_CONTRACT=1` is explicit.

## Why a token (and not a fixed artifact)
A copy stored in the consumer repo cannot reveal that the Backend moved on, and an artifact uploaded by the Backend's workflow needs a token to download from another repository as well. A read-only token is the smallest working mechanism. A pinned commit (`RIVE_BACKEND_CONTRACT_REF`) makes the comparison deterministic: it must point to a Backend branch/tag the owner trusts (e.g. `main` after the merge).

## What to create (owner)
1. GitHub > Settings > Developer settings > Fine-grained personal access token (or a GitHub App installation token), **resource owner = the account that owns the repos, repository access = only `rive-api`, permission = Contents: Read-only** (nothing else, no write, no Actions, no secrets). Short expiry with a calendar reminder.
2. Add it as an **Actions secret** named `RIVE_BACKEND_READ_TOKEN` in **`rive-dashboard` and `rive-storefront`** (not in `rive-api`).
3. Optional repository **variable** `RIVE_BACKEND_CONTRACT_REF` (branch or tag) in both repos; default = Backend default branch.
## How to check it without reading the value
* Settings > Secrets and variables > Actions lists the secret NAME (values are never shown).
* Run the CI once: the log must show "Cross-repository contract check: STRICT" and no `Cross-repository contract NOT verified` annotation.
* Prove it fails when it should: on a throwaway branch edit a byte of `e2e/contract.json` (Admin) or `contracts/product-list.contract.json` (Store), push, and see the job fail; then delete the branch. Remove the secret temporarily only if you want to see the warning path.
* To make "no token" a failure instead of a warning later, change the `else` branch of the "Contract check mode" step to `exit 1` (one line).

## Status of F-11 (stated plainly)
**F-11 is NOT closed.** The strict cross-repository comparison exists in code and was proven locally, but it is **not enforced in GitHub CI**:
* No `RIVE_BACKEND_READ_TOKEN` is configured (none was created; no GitHub setting or secret was touched), so every Admin/Store CI run takes the "no token" branch: it passes with a `::warning::` annotation ("cross-repository contract NOT verified") and enforces only the local hash of its own copy against its own manifest.
* A green CI run without the token must therefore be read as "local manifest ok, NOT compared with the Backend".
* No GitHub workflow has been executed by this work, so the CI behaviour itself is unverified until a first real run.
F-11 becomes closed only after: token created and stored (steps above), a CI run that logs "Cross-repository contract check: STRICT", and the deliberate-mismatch run described above failing as it should.

## Safe merge order
1. **Backend first.** It introduces `contracts/` (route, semantics and product-list contracts and `MANIFEST.json`). Until it is on the Backend default branch, a strict check in Admin/Store has nothing to compare with (sparse checkout of a missing folder, then "Backend contracts not found" = a failure, by design).
2. **Admin second** (its pinned copies equal the Backend's).
3. **Store third** (it pins only `product-list.contract.json`).
Do not add `RIVE_BACKEND_READ_TOKEN` to Admin/Store before step 1 is merged, unless `RIVE_BACKEND_CONTRACT_REF` points at the Backend branch that already has `contracts/` (below).

## `RIVE_BACKEND_CONTRACT_REF` (studied, NOT activated)
Optional repository *variable* (not a secret) in Admin and Store; it is the `ref` of the Backend checkout. Unset = the Backend default branch.
| Value | Effect | Use |
|---|---|---|
| unset (default branch) | compares with the latest merged Backend: any Backend contract change not yet adopted by a consumer makes consumer CI fail, which is the point of F-11 | **recommended once Backend is merged** |
| a branch (e.g. `remediation/full-backend`) | compares with that branch, even before merge | only to open the three PRs at the same time; remove after the Backend merge |
| a tag or commit SHA | deterministic, immune to later Backend changes; but nothing flags a newer contract until someone bumps the value | for a frozen release branch; do not use as the permanent setting |
Not set anywhere today. Setting it is a GitHub settings change and needs the owner.

## Where each check lives
Backend: `contracts/MANIFEST.json` + `src/common/openapi/published-contracts.spec.ts` (artifacts equal what the code generates). Admin: `src/test/contractFreshness.test.ts`, `src/test/apiContract.test.ts`. Store: `lib/__tests__/product-list-contract.test.ts`, `lib/__tests__/contract-check.test.ts`, `lib/__tests__/backend-routes-contract.test.ts` (routes the Store calls, against the Backend's published route contract).
