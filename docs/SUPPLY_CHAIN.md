# SBOM, licences and container scan

## SBOM and licences (run here, offline-capable)

```
node scripts/sbom-licenses.cjs        # writes sbom.cdx.json (CycloneDX, production dependencies only) and prints the licence summary
```

Result on this repo (410 production components, 17 Dec 2026): MIT 315, Apache-2.0 42, ISC 29, BSD-family 7, MPL-2.0 1 (`web-push`), others are single packages.
`jszip` is "MIT OR GPL-3.0-or-later": we use it under MIT. The script exits 1 for copyleft with no permissive option, or for a package with no licence data that nobody has reviewed.

Three packages carry no licence field: `pause`, `png-js`, `thirty-two`. `png-js` and `thirty-two` ship a permissive LICENSE file; `pause` ships none (its upstream is MIT, **not verified from inside the package**). They are listed in `REVIEWED` in the script with that note. If the owner wants certainty about `pause`, replace it (it is a tiny helper).

The SBOM file is not committed: it is rebuilt from `package-lock.json`. Attach it to a release if a customer or marketplace asks for one.

## One report for the three repositories (generated)
```
node scripts/supply-chain-report.cjs ../rive-api ../rive-dashboard ../rive-storefront   # from the backend checkout, `npm ci` done in all three
```
It rewrites `docs/supply-chain/REPORT.md` (licences, `npm audit` for production and for all dependencies) and the three SBOM files `docs/supply-chain/sbom-*.cdx.json`. Regenerate before a release. State on 2026-12-16: 280 / 103 / 44 production components, no denied or unknown licence, **0 high or critical in any production dependency tree** (one moderate in `semver` in backend and store; the single critical entry is `cross-spawn` in dev tooling only).
The store ships two LGPL-3.0 packages (the `sharp` image library's native binaries): they are used as separate shared libraries, which the licence allows for a served site; keep them unmodified.

## Container scan (run once locally on 2026-12-16; run again on the server)
```
bash deploy/scan-images.sh        # Trivy as a container; fails on HIGH/CRITICAL that have a fix
DRY_RUN=1 bash deploy/scan-images.sh   # only checks Docker and that the three images exist (exit 2 with a plain message if not)
TRIVY_IMAGE=aquasec/trivy:<version> bash deploy/scan-images.sh   # pin the scanner for a reproducible run
```
Ready for the server (F5): the script checks that Docker runs and that the images exist before scanning, so a missing prerequisite gives a clear message instead of a half scan. What could not run in the build sandbox (no Docker daemon, vulnerability database host not reachable): the scan itself. What ran there instead on 2026-12-17: `npm audit --omit=dev` in all three repos and the SBOM/licence report (see above).
Local result (images built with `local-stack.sh`, which skips the `apk upgrade` lines, so Alpine findings are overstated for backend and store):
- **backend and store:** 0 operating-system findings. 35 and 38 HIGH/CRITICAL findings, all inside the Node base image's own bundled `npm` (packages `tar`, `cross-spawn`, `pacote`, `sigstore`, `picomatch`, `brace-expansion`, `ip-address`; Trivy target `Node.js`), not in the application. They matter only if someone runs `npm` inside the container. The runtime still uses `npx prisma migrate deploy` in `entrypoint.sh`, so npm cannot simply be removed; a later change can call Prisma directly and delete npm from the runtime stage.
- **admin:** the nginx base image had many Alpine package findings (78 HIGH/CRITICAL, the newest tag still 27). The admin Dockerfile now runs `apk upgrade` like the other two; re-scan on the real build, where the Alpine mirror is reachable.
- Trivy's default vulnerability database host may be blocked on a locked-down network; `TRIVY_DB_REPOSITORY=mirror.gcr.io/aquasec/trivy-db:2` works as a mirror.

## Dependency note: `effect` pinned for the production audit (17 Dec 2026)
`npm audit --omit=dev --audit-level=high` is a blocking CI step. Prisma 7.10.1 ships `@prisma/config`, which pins `effect` to 3.20.0, and `effect` up to 3.22.0 has a published high advisory (see `npm audit`). `overrides.effect` in `package.json` pins 3.22.6 (same major, patch/minor fixes). Checked: `prisma generate`, `prisma validate`, `prisma migrate deploy` on an empty database and the type check all work with it; `npm audit --omit=dev` reports 0. Remove the override as soon as a Prisma release depends on `effect` 3.22.1 or newer (`npm view @prisma/config dependencies.effect`). Rollback: revert the PR (the audit step is red again until Prisma updates).
## Dependency note: two-factor codes (updated 17 Dec 2026)
The backend uses the CommonJS packages `@otplib/core`, `@otplib/totp` and `@otplib/uri` (version 13, kept on the same release number) and not the umbrella package `otplib`: the umbrella always loads ES-module-only plugins (`@scure/base`, `@noble/hashes`) that this CommonJS app and Jest 30 on Node 22 cannot load. HMAC and random bytes come from Node's `crypto`. All of it sits behind `src/auth/utils/totp.util.ts`; its spec holds RFC 6238 vectors and codes made by the old version. When Dependabot proposes a new 13.x of these three, update them together and run `npx jest src/auth/utils/totp.util.spec.ts`. Rollback of the move: revert the PR, no data change.
