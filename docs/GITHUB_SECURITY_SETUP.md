# GitHub security setup (owner steps)

Some protections live in GitHub settings, not in code. Do these once per repository (`rive-api`, `rive-dashboard`, `rive-storefront`).
Settings paths are as GitHub names them today; if a name moved, search the settings page for the word in bold.

## 1. Secrets
1. **Settings > Code security > Secret scanning**: turn on **Secret scanning** and **Push protection**. A push that contains a key is then refused before it lands.
2. Developers install the local hook too: `pip install pre-commit && pre-commit install` (uses `.pre-commit-config.yaml`, gitleaks). It catches the key before the commit exists.
3. **Dependabot alerts** and **Dependabot security updates**: on. `.github/dependabot.yml` already groups the weekly version updates.
4. Rotate anything that was ever pasted into a chat, a ticket or a screenshot (Paymob keys, `JWT_SECRET`, Meta and Telegram tokens, `BACKUP_PASSPHRASE`). Steps are in `docs/OPERATIONS_RUNBOOK.md`.

## 2. Branch protection for `main` (Settings > Branches > Add rule)
- Require a pull request before merging; **Require review from Code Owners** (`.github/CODEOWNERS` names the owner).
- Require status checks to pass, and "Require branches to be up to date". Required checks (exact names):
  - rive-api: `test`
  - rive-dashboard: `build-and-test`
  - rive-storefront: `lint, types, tests, build`
- Block force pushes and deletions. Do not allow bypass, not even for admins (turn it off for one emergency only).

## 3. Actions
- **Settings > Actions > General > Workflow permissions**: "Read repository contents and packages permissions". The workflows also say `permissions: contents: read` themselves; a job that needs more asks for it by name.
- **Allow actions**: limit to GitHub-authored actions (every current workflow uses only `actions/*`).
- Production secrets (`PRODUCTION_DATABASE_URL`, `BACKUP_PASSPHRASE`, `INTERNAL_CRON_SECRET`) belong in a GitHub **Environment** called `production` with "Required reviewers" set to you, so a workflow cannot read them without your click. Move the secrets used by `migrate-production`, `wipe-database`, `setup-new-database` and `backup-database` there, and add `environment: production` to those jobs.
- **Pin actions by commit SHA.** Today they use tags (`actions/checkout@v4`), which can be moved. For each one:
  `gh api repos/actions/checkout/git/ref/tags/v4 --jq .object.sha` (follow it if it is a tag object), then write `uses: actions/checkout@<sha> # v4`.
  Dependabot's `github-actions` ecosystem then proposes SHA bumps. The review environment could not read other repositories, so this was not done in code.

## 4. Account
- Two-factor authentication on every GitHub account with access, and "Require two-factor authentication" in the organisation settings.
- Fine-grained personal access tokens only. The contract-check token `RIVE_BACKEND_READ_TOKEN` is read-only on `rive-api` contents: keep it that way, with a 90-day expiry.
