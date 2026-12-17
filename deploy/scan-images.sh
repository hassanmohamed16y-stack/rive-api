#!/usr/bin/env bash
# Scan the three built images for known vulnerabilities with Trivy (run as a container, nothing to install except Docker).
#   bash deploy/scan-images.sh                      scans rive-backend, rive-store, rive-admin (HIGH and CRITICAL that have a fix)
#   IMAGES="rive-backend" bash deploy/scan-images.sh
#   TRIVY_DB_REPOSITORY=mirror.gcr.io/aquasec/trivy-db:2 bash deploy/scan-images.sh     only if the default database host is blocked
# Exit 1 when something is found, so it can gate a release. Review each finding: a package that is not used at run time (for example
# npm's own bundled libraries inside the Node base image) is documented in docs/SUPPLY_CHAIN.md, anything else is fixed or consciously accepted.
# DRY_RUN=1 only prints what would be scanned (checks Docker and that the images exist, scans nothing). TRIVY_IMAGE pins the scanner
# version for reproducible runs (default: latest). Needs network access to the Trivy vulnerability database host, so run it on the
# server or on a machine with Docker, not in a locked-down sandbox.
set -euo pipefail
IMAGES="${IMAGES:-rive-backend rive-store rive-admin}"
CACHE="${TRIVY_CACHE_DIR:-$HOME/.cache/trivy}"
TRIVY_IMAGE="${TRIVY_IMAGE:-aquasec/trivy:latest}"
mkdir -p "$CACHE"
command -v docker >/dev/null 2>&1 || { echo "docker is not installed on this machine" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "the Docker daemon is not running (or this user may not use it)" >&2; exit 2; }
for img in $IMAGES; do
  docker image inspect "$img" >/dev/null 2>&1 || { echo "image '$img' not found locally: build it first (deploy/update.sh or docker compose build)" >&2; exit 2; }
done
if [ "${DRY_RUN:-0}" = "1" ]; then
  echo "dry run: would scan with $TRIVY_IMAGE: $IMAGES"
  exit 0
fi
extra=()
[ -n "${TRIVY_DB_REPOSITORY:-}" ] && extra+=(--db-repository "$TRIVY_DB_REPOSITORY" --skip-java-db-update)
rc=0
for img in $IMAGES; do
  echo "== $img"
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$CACHE:/root/.cache" \
    "$TRIVY_IMAGE" image "${extra[@]}" --severity HIGH,CRITICAL --ignore-unfixed --scanners vuln --exit-code 1 "$img" || rc=1
done
exit $rc
